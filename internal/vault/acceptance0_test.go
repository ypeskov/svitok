package vault_test

// Acceptance test 0 (brief, section 3): several independent writers hammer
// the same notes and afterwards the fate of every single edit is accounted
// for.
//
// Writers:
//   - web clients: goroutines talking to the real HTTP API (GET, then PUT
//     with the version token, sometimes resolving a conflict by hand);
//   - external writers: separate OS processes (tools/ext_writer.py) writing
//     straight to disk, one with write-temp-then-rename, one overwriting in
//     place. They know nothing about the web UI.
//
// Every write appends (or, in the delete phase, writes) one unique token, so
// the content of a file is the set of edits it contains. After the run:
//
//   1. Evidence. For every accepted web save or delete, the safety store
//      must hold the exact version the client based it on. That file is the
//      inode the kernel swapped out, so it is what was on disk at the instant
//      of the write; if it equals the client's base, the save destroyed
//      nothing the client had not seen. (The base hashes come from the
//      clients' logs, not from the server.)
//   2. Window rule. No web save or delete may be accepted if another write
//      to that file was committed strictly between the moment the client
//      received its base version and the moment it sent the request. The
//      comparison is between non-overlapping wall-clock intervals, so it
//      cannot misfire.
//   3. Accounting. Every committed token missing from the final file must be
//      in the safety store, flagged and reported as a late conflict, or must
//      have been overwritten by an external writer that read the file before
//      the token was committed and wrote after (a stale write the web UI
//      cannot prevent). Anything else fails the test.
//   4. Every file is byte-identical to the complete payload of some write
//      (nothing truncated or half-written), and no temp files remain.
//
// The last sub-test runs the same load against a check-then-rename
// implementation and requires the rules above to report violations.
//
// Run with ACCEPT_DIR pointing at a directory on the target filesystem
// (the default temp dir is tmpfs on the dev VM) and ACCEPT_OPS to scale.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ypeskov/svitok/internal/api"
	"github.com/ypeskov/svitok/internal/auth"
	"github.com/ypeskov/svitok/internal/vault"
	"github.com/ypeskov/svitok/internal/watch"
)

var (
	wellFormed = regexp.MustCompile(`^(?:[a-z]+[0-9]+-[0-9]+\n)*$`)
	tokenLine  = regexp.MustCompile(`^[a-z]+[0-9]+-[0-9]+$`)
)

func sha(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

func tokensOf(content string) map[string]bool {
	out := map[string]bool{}
	for _, l := range strings.Split(content, "\n") {
		if tokenLine.MatchString(l) {
			out[l] = true
		}
	}
	return out
}

func envInt(key string, def int) int {
	if n, err := strconv.Atoi(os.Getenv(key)); err == nil && n > 0 {
		return n
	}
	return def
}

// --- operations as logged by the writers ------------------------------------

type webOp struct {
	kind     string // "save" or "delete"
	file     string
	tok      string
	base     string // hash the operation was based on
	payload  string // hash of the content sent (saves)
	content  string // kept only when the base was not well-formed
	g0, g1   int64  // wall-clock interval in which the base version was read
	a, b     int64  // wall-clock interval of the write request
	accepted bool
}

type extOp struct {
	Writer         string  `json:"writer"`
	File           string  `json:"file"`
	How            string  `json:"how"`
	Tok            string  `json:"tok"`
	ReadHash       *string `json:"read_hash"`
	ReadWellformed bool    `json:"read_wellformed"`
	WriteHash      string  `json:"write_hash"`
	TRead0         int64   `json:"t_read0"` // before reading
	TRead          int64   `json:"t_read"`  // after reading
	TW0            int64   `json:"t_w0"`
	TC0            int64   `json:"t_c0"` // [TC0, TC1]: the complete content became the file
	TC1            int64   `json:"t_c1"`
	TW1            int64   `json:"t_w1"`
}

// --- harness ----------------------------------------------------------------

type harness struct {
	t       *testing.T
	dir     string
	root    string
	safety  string
	lockdir string
	files   []string
	initial map[string]string
	v       *vault.Vault
	srv     *httptest.Server
	watcher *watch.Watcher
	token   string

	mu       sync.Mutex
	late     []vault.LateConflict
	sseLate  atomic.Int64
	sseOther atomic.Int64
	stopSSE  context.CancelFunc
	sseDone  chan struct{}
}

func newHarness(t *testing.T, nFiles int, broken string, hot time.Duration) *harness {
	t.Helper()
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not available")
	}
	base := os.Getenv("ACCEPT_DIR")
	if base == "" {
		base = t.TempDir()
	} else {
		var err error
		if err = os.MkdirAll(base, 0o755); err == nil {
			base, err = os.MkdirTemp(base, "run-")
		}
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if !t.Failed() {
				os.RemoveAll(base)
			}
		})
	}
	h := &harness{
		t: t, dir: base, root: filepath.Join(base, "vault"), safety: filepath.Join(base, "safety"),
		lockdir: filepath.Join(base, "locks"), initial: map[string]string{}, token: "acceptance-test-token-0123456789",
	}
	for _, d := range []string{filepath.Join(h.root, "Заметки"), h.lockdir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < nFiles; i++ {
		f := fmt.Sprintf("Заметки/Заметка %d.md", i)
		h.files = append(h.files, f)
		h.initial[f] = fmt.Sprintf("init%d-0\n", i)
		if err := os.WriteFile(filepath.Join(h.root, f), []byte(h.initial[f]), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var srv *api.Server
	v, err := vault.Open(vault.Options{
		Root: h.root, SafetyDir: h.safety,
		Retention: 24 * time.Hour, DeleteGrace: 24 * time.Hour, HotWindow: hot,
		RecheckDelays: []time.Duration{200 * time.Millisecond, time.Second},
		OnLateConflict: func(c vault.LateConflict) {
			h.mu.Lock()
			h.late = append(h.late, c)
			h.mu.Unlock()
			srv.PublishLateConflict(c)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	switch broken {
	case "naive":
		vault.SetNaiveWrites(v)
	case "blind":
		vault.SetBlindWrites(v)
	}
	h.v = v
	srv = api.New(v, api.Options{Auth: auth.NewDev(h.token), Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	h.srv = httptest.NewServer(srv.Handler())
	if h.watcher, err = watch.New(v, 2*time.Second, srv.PublishChange); err != nil {
		t.Fatal(err)
	}
	h.listenSSE()
	t.Cleanup(func() {
		h.stopSSE()
		<-h.sseDone
		h.srv.Close()
		h.watcher.Close()
		v.Close()
	})
	return h
}

// listenSSE subscribes to the event stream like a browser would.
func (h *harness) listenSSE() {
	ctx, cancel := context.WithCancel(context.Background())
	h.stopSSE, h.sseDone = cancel, make(chan struct{})
	req, _ := http.NewRequestWithContext(ctx, "GET", h.srv.URL+"/api/events", nil)
	req.Header.Set("Authorization", "Bearer "+h.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		h.t.Fatalf("event stream: %v", err)
	}
	go func() {
		defer close(h.sseDone)
		defer resp.Body.Close()
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		for sc.Scan() {
			switch sc.Text() {
			case "event: late-conflict":
				h.sseLate.Add(1)
			case "event: change":
				h.sseOther.Add(1)
			}
		}
	}()
}

type fileResp struct {
	Path    string `json:"path"`
	Content string `json:"content"`
	Version struct {
		Hash string `json:"hash"`
	} `json:"version"`
}

type errResp struct {
	Error   string    `json:"error"`
	Current *fileResp `json:"current"`
	Deleted bool      `json:"deleted"`
}

func (h *harness) call(c *http.Client, method, path string, body any) (int, []byte) {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, h.srv.URL+path, rd)
	req.Header.Set("Authorization", "Bearer "+h.token)
	resp, err := c.Do(req)
	if err != nil {
		h.t.Errorf("%s %s: %v", method, path, err)
		return 0, nil
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b
}

type webStats struct {
	gets, partialReads, notFound, accepted, conflicts, retries, retryAccepted, other int
}

// webSaver is one browser tab: open a note, append an edit, save with the
// version token; on a conflict, sometimes merge by hand and save again.
func (h *harness) webSaver(id, ops int, seed int64) ([]webOp, webStats) {
	rnd := rand.New(rand.NewSource(seed))
	c := &http.Client{}
	var out []webOp
	var st webStats
	put := func(file, tok, baseContent, baseHash string, g0, g1 int64) (bool, *errResp) {
		content := baseContent + tok + "\n"
		op := webOp{kind: "save", file: file, tok: tok, base: baseHash, payload: sha(content), g0: g0, g1: g1, a: time.Now().UnixNano()}
		if !wellFormed.MatchString(baseContent) {
			op.content = content
		}
		code, body := h.call(c, "PUT", "/api/file", map[string]string{"path": file, "content": content, "base": baseHash})
		op.b = time.Now().UnixNano()
		op.accepted = code == 200
		out = append(out, op)
		if code == 409 {
			var e errResp
			json.Unmarshal(body, &e)
			return false, &e
		}
		if code != 200 {
			st.other++
			h.t.Errorf("PUT %s: %d %s", file, code, body)
		}
		return code == 200, nil
	}
	for seq := 0; seq < ops; seq++ {
		file := h.files[rnd.Intn(len(h.files))]
		tok := fmt.Sprintf("web%d-%d", id, seq)
		g0 := time.Now().UnixNano()
		code, body := h.call(c, "GET", "/api/file?path="+url.QueryEscape(file), nil)
		g1 := time.Now().UnixNano()
		st.gets++
		if code == 404 {
			st.notFound++
			continue
		}
		var f fileResp
		if code != 200 || json.Unmarshal(body, &f) != nil {
			st.other++
			h.t.Errorf("GET %s: %d %s", file, code, body)
			continue
		}
		if !wellFormed.MatchString(f.Content) {
			st.partialReads++
		}
		// The user edits for a moment before saving.
		time.Sleep(time.Duration(rnd.Intn(3000)) * time.Microsecond)
		ok, conflict := put(file, tok, f.Content, f.Version.Hash, g0, g1)
		switch {
		case ok:
			st.accepted++
		case conflict != nil:
			st.conflicts++
			// Half of the time the user merges by hand: takes the disk
			// version shown in the conflict view, re-applies the edit and
			// saves against that version.
			if conflict.Current != nil && rnd.Intn(2) == 0 {
				st.retries++
				// The base of the retry was read by the server while it
				// handled the rejected save.
				prev := out[len(out)-1]
				time.Sleep(time.Duration(rnd.Intn(2000)) * time.Microsecond)
				if ok, _ := put(file, tok, conflict.Current.Content, conflict.Current.Version.Hash, prev.a, prev.b); ok {
					st.retryAccepted++
				}
			}
		}
		time.Sleep(time.Duration(rnd.Intn(1000)) * time.Microsecond)
	}
	return out, st
}

// webDeleter opens a note and deletes it with the version token.
func (h *harness) webDeleter(id, ops int, seed int64) ([]webOp, webStats) {
	rnd := rand.New(rand.NewSource(seed))
	c := &http.Client{}
	var out []webOp
	var st webStats
	for seq := 0; seq < ops; seq++ {
		file := h.files[rnd.Intn(len(h.files))]
		g0 := time.Now().UnixNano()
		code, body := h.call(c, "GET", "/api/file?path="+url.QueryEscape(file), nil)
		g1 := time.Now().UnixNano()
		st.gets++
		var f fileResp
		if code != 200 || json.Unmarshal(body, &f) != nil {
			st.notFound++
			time.Sleep(time.Duration(2000+rnd.Intn(8000)) * time.Microsecond)
			continue
		}
		if !wellFormed.MatchString(f.Content) {
			st.partialReads++
		}
		time.Sleep(time.Duration(rnd.Intn(3000)) * time.Microsecond) // the user confirms
		op := webOp{kind: "delete", file: file, base: f.Version.Hash, g0: g0, g1: g1, a: time.Now().UnixNano()}
		code, body = h.call(c, "DELETE", "/api/file", map[string]string{"path": file, "base": f.Version.Hash})
		op.b = time.Now().UnixNano()
		switch code {
		case 204:
			op.accepted = true
			st.accepted++
		case 409:
			st.conflicts++
		case 404:
			st.notFound++
		default:
			st.other++
			h.t.Errorf("DELETE %s: %d %s", file, code, body)
		}
		out = append(out, op)
		time.Sleep(time.Duration(2000+rnd.Intn(8000)) * time.Microsecond)
	}
	return out, st
}

// startExternal launches one external writer process.
func (h *harness) startExternal(id, how, payload string, ops int, seed int) (*exec.Cmd, string) {
	logPath := filepath.Join(h.dir, id+".jsonl")
	cmd := exec.Command("python3", "-I", filepath.Join("..", "..", "tools", "ext_writer.py"),
		"--vault", h.root, "--files", strings.Join(h.files, ","), "--lockdir", h.lockdir, "--log", logPath,
		"--id", id, "--ops", strconv.Itoa(ops), "--how", how, "--payload", payload, "--seed", strconv.Itoa(seed))
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		h.t.Fatal(err)
	}
	return cmd, logPath
}

func (h *harness) readExtLog(path string) []extOp {
	b, err := os.ReadFile(path)
	if err != nil {
		h.t.Fatal(err)
	}
	var out []extOp
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		var op extOp
		if err := json.Unmarshal([]byte(l), &op); err != nil {
			h.t.Fatalf("bad log line %q: %v", l, err)
		}
		out = append(out, op)
	}
	return out
}

// sampler reads the files straight from disk as fast as it can and records
// the hash of everything it sees.
func (h *harness) sampler(stop <-chan struct{}) (seen map[string]string, missing *int64) {
	seen, missing = map[string]string{}, new(int64)
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, f := range h.files {
		wg.Add(1)
		go func(f string) {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				b, err := os.ReadFile(filepath.Join(h.root, f))
				if err != nil {
					atomic.AddInt64(missing, 1)
					continue
				}
				mu.Lock()
				seen[sha(string(b))] = f
				mu.Unlock()
			}
		}(f)
	}
	go func() { wg.Wait() }()
	return seen, missing
}

// --- evidence left on disk --------------------------------------------------

type safetyFile struct {
	id, reason, path, hash, content string
	late                            bool
}

func (h *harness) safetyFiles() []safetyFile {
	paths := map[string]string{}
	if b, err := os.ReadFile(filepath.Join(h.safety, "journal.jsonl")); err == nil {
		for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
			var e struct{ ID, Path string }
			if json.Unmarshal([]byte(l), &e) == nil {
				paths[e.ID] = e.Path
			}
		}
	}
	var out []safetyFile
	ents, _ := os.ReadDir(h.safety)
	for _, en := range ents {
		n := en.Name()
		if n == "journal.jsonl" {
			continue
		}
		b, _ := os.ReadFile(filepath.Join(h.safety, n))
		parts := strings.Split(n, "-")
		sf := safetyFile{id: n, content: string(b), hash: sha(string(b)), path: paths[n], late: strings.HasSuffix(n, "-late")}
		if len(parts) >= 3 {
			sf.reason = parts[2]
		}
		out = append(out, sf)
	}
	return out
}

func (h *harness) strays() []string {
	var out []string
	filepath.Walk(h.root, func(p string, info os.FileInfo, err error) error {
		if err == nil && p != h.root && (strings.HasPrefix(info.Name(), ".") || strings.Contains(info.Name(), ".tmp")) {
			out = append(out, p)
		}
		return nil
	})
	return out
}

func (h *harness) lateReports() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.late)
}

// settle waits for the re-checks of displaced inodes and for the event stream.
func (h *harness) settle() {
	time.Sleep(1500 * time.Millisecond)
	deadline := time.Now().Add(3 * time.Second)
	for int(h.sseLate.Load()) < h.lateReports() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
}

// --- the accounting ---------------------------------------------------------

// commit is one write that reached the disk, with the wall-clock interval
// [lo, hi] that brackets the instant it did.
type commit struct {
	tok, file, payload, desc string
	web                      bool
	read0                    int64 // the writer started reading its base no earlier than this
	lo, hi                   int64
}

type node struct {
	parent   string
	tok      string          // the token this write added
	explicit map[string]bool // tokens of a payload whose ancestry is unknown
	root     bool
}

type report struct {
	committed, missing              int
	lateReported, byExternal        int
	unexplained                     []string
	torn                            []string
	noEvidence                      []string
	windowAccepted                  []string // rule 2 violations
	windowRejected, windowTotal     int
	windowPartial                   int
	acceptedSaves, replacedInSafety int
	rolledBack, superseded          int
	lateFlagged, lateReplaced       int
}

// windowRule applies rule 2 to one web operation: was any other write to
// the same file committed strictly inside (base received, request sent)?
func windowRule(op *webOp, commits []commit) *commit {
	for i := range commits {
		c := &commits[i]
		if c.file == op.file && c.tok != op.tok && c.lo > op.g1 && c.hi < op.a {
			return c
		}
	}
	return nil
}

// accountSaves checks the save phase. See the header comment for the rules.
func (h *harness) accountSaves(web []webOp, ext []extOp, checkEvidence bool) report {
	var r report
	nodes := map[string]*node{}
	committedPayload := map[string]bool{}
	var commits []commit
	for _, c := range h.initial {
		nodes[sha(c)] = &node{root: true, explicit: tokensOf(c)}
		committedPayload[sha(c)] = true
	}
	for i := range web {
		op := &web[i]
		n := &node{parent: op.base, tok: op.tok}
		if op.content != "" {
			// Based on a partial read: its ancestry is not a known payload.
			n.root, n.explicit = true, tokensOf(op.content)
		}
		nodes[op.payload] = n
		if op.accepted {
			r.acceptedSaves++
			committedPayload[op.payload] = true
			commits = append(commits, commit{tok: op.tok, file: op.file, payload: op.payload, web: true,
				desc: "web save " + op.tok, read0: op.g0, lo: op.a, hi: op.b})
		}
	}
	for i := range ext {
		op := &ext[i]
		parent := "MISSING"
		if op.ReadHash != nil {
			parent = *op.ReadHash
		}
		nodes[op.WriteHash] = &node{parent: parent, tok: op.Tok}
		committedPayload[op.WriteHash] = true
		commits = append(commits, commit{tok: op.Tok, file: op.File, payload: op.WriteHash,
			desc: fmt.Sprintf("external %s (%s)", op.Tok, op.How), read0: op.TRead0, lo: op.TC0, hi: op.TC1})
	}
	r.committed = len(commits)

	// Rule 2: the window rule.
	for i := range web {
		op := &web[i]
		c := windowRule(op, commits)
		if c == nil {
			continue
		}
		r.windowTotal++
		if op.accepted && op.content != "" {
			// The base was a half-written state. Such states repeat, so
			// the rule's premise (every state is unique) does not hold;
			// rule 3 accounts for what happened to the content.
			r.windowPartial++
		} else if op.accepted {
			r.windowAccepted = append(r.windowAccepted, fmt.Sprintf("save %s in %s was accepted although %s was committed after its base was read and before it was sent", op.tok, op.file, c.desc))
		} else {
			r.windowRejected++
		}
	}

	// Evidence in the safety store.
	lateTokens := map[string]map[string]bool{}
	replaced := map[string]int{}
	for _, sf := range h.safetyFiles() {
		switch {
		case sf.late:
			r.lateFlagged++
			if sf.reason == "replaced" {
				r.lateReplaced++
			}
			if lateTokens[sf.path] == nil {
				lateTokens[sf.path] = map[string]bool{}
			}
			for t := range tokensOf(sf.content) {
				lateTokens[sf.path][t] = true
			}
		case sf.reason == "replaced":
			replaced[sf.hash]++
			r.replacedInSafety++
		case sf.reason == "rolledback":
			r.rolledBack++
		case sf.reason == "superseded":
			r.superseded++
		}
	}

	// Rule 4: final content is a complete payload.
	final := map[string]map[string]bool{}
	for _, f := range h.files {
		b, err := os.ReadFile(filepath.Join(h.root, f))
		if err != nil {
			r.torn = append(r.torn, fmt.Sprintf("%s: %v", f, err))
			continue
		}
		if !committedPayload[sha(string(b))] {
			r.torn = append(r.torn, fmt.Sprintf("%s: final content is not the complete payload of any write (%d bytes, well-formed=%v)", f, len(b), wellFormed.Match(b)))
		}
		final[f] = tokensOf(string(b))
	}

	// Rule 3: account for every committed token that is not on disk.
	byFile := map[string][]*commit{}
	for i := range commits {
		byFile[commits[i].file] = append(byFile[commits[i].file], &commits[i])
	}
	for i := range commits {
		t := &commits[i]
		if final[t.file][t.tok] {
			continue
		}
		r.missing++
		if lateTokens[t.file][t.tok] {
			r.lateReported++
			continue
		}
		// The first write that removed the token from disk was made by a
		// writer whose base did not contain it, i.e. one that read before
		// the token was committed and wrote after. Find such writers.
		holds := map[string]bool{}
		var contains func(hsh string, depth int) bool
		contains = func(hsh string, depth int) bool {
			if v, ok := holds[hsh]; ok {
				return v
			}
			n := nodes[hsh]
			v := false
			switch {
			case n == nil || depth > 1_000_000:
			case n.tok == t.tok || n.explicit[t.tok]:
				v = true
			case !n.root:
				v = contains(n.parent, depth+1)
			}
			holds[hsh] = v
			return v
		}
		external, webKiller := false, ""
		for _, k := range byFile[t.file] {
			if k == t || k.read0 >= t.hi || k.hi <= t.lo || contains(k.payload, 0) {
				continue
			}
			if k.web {
				webKiller = k.desc
			} else {
				external = true
			}
		}
		switch {
		case external:
			r.byExternal++
		case webKiller != "":
			r.unexplained = append(r.unexplained, fmt.Sprintf("%s in %s: overwritten by %s, which had not seen it", t.tok, t.file, webKiller))
		default:
			r.unexplained = append(r.unexplained, fmt.Sprintf("%s in %s: gone, and no write accounts for it", t.tok, t.file))
		}
	}

	// Rule 1: physical evidence for every accepted save.
	if checkEvidence {
		lateBudget := r.lateReplaced
		for i := range web {
			op := &web[i]
			if !op.accepted {
				continue
			}
			if replaced[op.base] > 0 {
				replaced[op.base]--
				continue
			}
			// The replaced inode was written to afterwards and is now
			// flagged late; each such report can cover one save.
			if lateBudget > 0 {
				lateBudget--
				continue
			}
			r.noEvidence = append(r.noEvidence, fmt.Sprintf("accepted save %s in %s: the safety store does not hold the version it replaced", op.tok, op.file))
		}
	}
	return r
}

func (h *harness) verdict(name string, r report, wantClean bool) {
	h.t.Helper()
	h.t.Logf("%s: rule 1 (evidence): %d accepted saves, %d replaced versions held in the safety store, %d without evidence",
		name, r.acceptedSaves, r.replacedInSafety, len(r.noEvidence))
	h.t.Logf("%s: rule 2 (window): %d saves had a foreign write committed between reading the base and sending; %d rejected, %d ACCEPTED (%d more were based on a half-written read)",
		name, r.windowTotal, r.windowRejected, len(r.windowAccepted), r.windowPartial)
	h.t.Logf("%s: rule 3 (accounting): %d committed edits, %d no longer on disk: %d overwritten by an external writer from a stale read, %d preserved and reported as late conflicts, %d UNEXPLAINED",
		name, r.committed, r.missing, r.byExternal, r.lateReported, len(r.unexplained))
	h.t.Logf("%s: rule 4: torn files=%d, stray temp files=%d; saves rolled back after the exchange=%d; late conflicts: detected=%d, delivered on the event stream=%d; change events delivered=%d",
		name, len(r.torn), len(h.strays()), r.rolledBack, h.lateReports(), h.sseLate.Load(), h.sseOther.Load())
	if !wantClean {
		return
	}
	show := func(kind string, items []string) {
		for i, s := range items {
			if i == 10 {
				h.t.Errorf("... and %d more", len(items)-10)
				break
			}
			h.t.Errorf("%s: %s", kind, s)
		}
	}
	show("NO EVIDENCE", r.noEvidence)
	show("STALE SAVE ACCEPTED", r.windowAccepted)
	show("LOST EDIT", r.unexplained)
	show("TORN FILE", r.torn)
	if s := h.strays(); len(s) != 0 {
		h.t.Errorf("stray temp files left in the vault: %v", s)
	}
	if int(h.sseLate.Load()) != h.lateReports() {
		h.t.Errorf("late conflicts: %d detected but %d delivered on the event stream", h.lateReports(), h.sseLate.Load())
	}
}

func sumStats(all []webStats) webStats {
	var s webStats
	for _, x := range all {
		s.gets += x.gets
		s.partialReads += x.partialReads
		s.notFound += x.notFound
		s.accepted += x.accepted
		s.conflicts += x.conflicts
		s.retries += x.retries
		s.retryAccepted += x.retryAccepted
		s.other += x.other
	}
	return s
}

// runSaves runs the save phase and returns everything the writers logged.
func (h *harness) runSaves(webClients, webOps, extOps int, hows []string, sample bool) ([]webOp, []extOp, webStats, map[string]string, int64, time.Duration) {
	start := time.Now()
	stop := make(chan struct{})
	var seen map[string]string
	missing := new(int64)
	if sample {
		seen, missing = h.sampler(stop)
	}
	type extProc struct {
		cmd *exec.Cmd
		log string
	}
	var procs []extProc
	for i, how := range hows {
		cmd, log := h.startExternal(fmt.Sprintf("ext%d", i), how, "append", extOps, 100+i)
		procs = append(procs, extProc{cmd, log})
	}
	var wg sync.WaitGroup
	webLogs := make([][]webOp, webClients)
	stats := make([]webStats, webClients)
	for i := 0; i < webClients; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			webLogs[i], stats[i] = h.webSaver(i, webOps, int64(1000+i))
		}(i)
	}
	wg.Wait()
	var ext []extOp
	for _, p := range procs {
		if err := p.cmd.Wait(); err != nil {
			h.t.Fatalf("external writer failed: %v", err)
		}
		ext = append(ext, h.readExtLog(p.log)...)
	}
	close(stop)
	elapsed := time.Since(start)
	h.settle()
	var web []webOp
	for _, l := range webLogs {
		web = append(web, l...)
	}
	return web, ext, sumStats(stats), seen, atomic.LoadInt64(missing), elapsed
}

func logRun(t *testing.T, name string, web []webOp, ext []extOp, st webStats, elapsed time.Duration) {
	how := map[string]int{}
	badReads := 0
	for _, e := range ext {
		how[e.How]++
		if !e.ReadWellformed {
			badReads++
		}
	}
	t.Logf("%s: %d operations in %.1fs — web: %d opens, %d save attempts (%d accepted, %d rejected with a conflict, of which %d re-saved after a manual merge, %d of those accepted), %d partial reads served; external: %d writes (rename=%d, in-place=%d), %d malformed reads seen by external writers",
		name, st.gets+len(web)+len(ext), elapsed.Seconds(), st.gets, len(web), st.accepted+st.retryAccepted, st.conflicts, st.retries, st.retryAccepted, st.partialReads,
		len(ext), how["rename"], how["inplace"], badReads)
}

// TestAcceptance0 is the proof required before anything else is built.
func TestAcceptance0(t *testing.T) {
	if testing.Short() {
		t.Skip("stress test")
	}
	ops := envInt("ACCEPT_OPS", 400)

	// Web clients against one atomic-rename writer and one in-place writer.
	t.Run("saves_vs_rename_and_inplace_writers", func(t *testing.T) {
		h := newHarness(t, 6, "", 0)
		web, ext, st, _, _, elapsed := h.runSaves(4, ops, ops, []string{"rename", "inplace"}, false)
		logRun(t, "mixed", web, ext, st, elapsed)
		r := h.accountSaves(web, ext, true)
		h.verdict("mixed", r, true)
		if st.conflicts == 0 || r.windowTotal == 0 {
			t.Errorf("the writers never collided; the run proves nothing")
		}
	})

	// Only atomic writers, plus a reader sampling the files continuously:
	// nothing it ever sees may be a half-written file.
	t.Run("saves_vs_rename_writers_with_sampler", func(t *testing.T) {
		h := newHarness(t, 6, "", 0)
		web, ext, st, seen, missing, elapsed := h.runSaves(4, ops, ops, []string{"rename", "rename"}, true)
		logRun(t, "atomic", web, ext, st, elapsed)
		r := h.accountSaves(web, ext, true)
		h.verdict("atomic", r, true)
		known := map[string]string{}
		for _, c := range h.initial {
			known[sha(c)] = "initial"
		}
		for _, op := range web {
			if op.accepted {
				known[op.payload] = "accepted"
			} else if known[op.payload] == "" {
				known[op.payload] = "rejected"
			}
		}
		for _, op := range ext {
			known[op.WriteHash] = "external"
		}
		torn, rejectedSeen := 0, 0
		for hsh := range seen {
			switch known[hsh] {
			case "":
				torn++
			case "rejected":
				rejectedSeen++
			}
		}
		t.Logf("atomic: sampler saw %d distinct file states; not a complete write: %d; file missing: %d; states that were a rejected save's content (visible until rolled back): %d; partial reads served by the API: %d",
			len(seen), torn, missing, rejectedSeen, st.partialReads)
		if torn != 0 || missing != 0 || st.partialReads != 0 {
			t.Errorf("a reader observed a half-written or missing file although every writer was atomic")
		}
	})

	// Deletes with a version token against external writers that keep
	// rewriting (and re-creating) the same files.
	t.Run("deletes_vs_external_writers", func(t *testing.T) {
		// The external writers touch each file every few milliseconds, so
		// with the default 30 ms "being written right now" window no
		// delete would ever be allowed. 4 ms still covers one in-place
		// write of this test (at most 2 ms).
		h := newHarness(t, 4, "", 4*time.Millisecond)
		start := time.Now()
		var procs []*exec.Cmd
		var logs []string
		for i, how := range []string{"rename", "inplace"} {
			cmd, log := h.startExternal(fmt.Sprintf("ext%d", i), how, "fresh", 2*ops, 200+i)
			procs, logs = append(procs, cmd), append(logs, log)
		}
		var wg sync.WaitGroup
		webLogs := make([][]webOp, 3)
		stats := make([]webStats, 3)
		for i := range webLogs {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				webLogs[i], stats[i] = h.webDeleter(i, ops, int64(2000+i))
			}(i)
		}
		wg.Wait()
		var ext []extOp
		for i, p := range procs {
			if err := p.Wait(); err != nil {
				t.Fatalf("external writer failed: %v", err)
			}
			ext = append(ext, h.readExtLog(logs[i])...)
		}
		elapsed := time.Since(start)
		h.settle()
		var web []webOp
		for _, l := range webLogs {
			web = append(web, l...)
		}
		st := sumStats(stats)

		// Evidence.
		lateHashTok := map[string]bool{}
		deletedInSafety := map[string]int{}
		var lateN, lateDeleted, supersededN int
		for _, sf := range h.safetyFiles() {
			switch {
			case sf.late:
				lateN++
				if sf.reason == "deleted" {
					lateDeleted++
				}
				for tk := range tokensOf(sf.content) {
					lateHashTok[tk] = true
				}
			case sf.reason == "deleted":
				deletedInSafety[sf.hash]++
			case sf.reason == "superseded":
				supersededN++
			}
		}
		// A complete state is the initial content or the full payload of
		// an external write; each is unique. An in-place writer also
		// exposes incomplete states (empty, or a prefix) for a moment, and
		// those repeat. Deleting such a state is allowed only as a
		// reported late conflict: the writer's content ends up in the
		// safety store, flagged.
		complete := map[string]bool{}
		for _, c := range h.initial {
			complete[sha(c)] = true
		}
		for _, e := range ext {
			complete[e.WriteHash] = true
		}
		acceptedDelete := map[string]int{}
		partialDeletes := 0
		for _, op := range web {
			if op.accepted && complete[op.base] {
				acceptedDelete[op.base]++
			} else if op.accepted {
				partialDeletes++
			}
		}
		var problems []string
		var extCommits []commit
		for _, e := range ext {
			// For a delete any state change counts, so the interval is
			// the whole write (an in-place writer truncates at its start).
			extCommits = append(extCommits, commit{tok: e.Tok, file: e.File, desc: "external " + e.Tok, lo: e.TW0, hi: e.TW1})
		}
		windowTotal, windowRejected := 0, 0
		for i := range web {
			if !complete[web[i].base] {
				continue // half-written states repeat; counted separately above
			}
			c := windowRule(&web[i], extCommits)
			if c == nil {
				continue
			}
			windowTotal++
			if web[i].accepted {
				problems = append(problems, fmt.Sprintf("delete of %s was accepted although %s was written after its version was read and before the delete was sent", web[i].file, c.desc))
			} else {
				windowRejected++
			}
		}
		if partialDeletes > 0 {
			problems = append(problems, fmt.Sprintf("%d deletes of a half-written file were accepted (%d late conflicts reported)", partialDeletes, lateN))
		}
		for base, n := range acceptedDelete {
			if n > 1 {
				problems = append(problems, fmt.Sprintf("version %s deleted %d times", base[:12], n))
			}
			if deletedInSafety[base] < 1 {
				// The deleted inode was written to afterwards and is now
				// flagged late; each such report can cover one delete.
				if lateDeleted > 0 {
					lateDeleted--
					continue
				}
				problems = append(problems, fmt.Sprintf("accepted delete of version %s: the safety store does not hold that version", base[:12]))
			}
		}
		// External writers are serialised, so per file their log is the
		// exact sequence of states they produced. Whenever one of them
		// found the file missing, the state before it must have been
		// removed by an accepted delete of exactly that state.
		byFile := map[string][]extOp{}
		for _, e := range ext {
			byFile[e.File] = append(byFile[e.File], e)
		}
		overwritten, deleted, lateOK := 0, 0, 0
		for _, f := range h.files {
			seq := byFile[f]
			sort.Slice(seq, func(i, j int) bool { return seq[i].TRead0 < seq[j].TRead0 })
			prevHash, prevTok := sha(h.initial[f]), strings.TrimSpace(h.initial[f])
			check := func(what string, found *string) {
				switch {
				case found != nil && *found == prevHash:
					overwritten++
				case found == nil && acceptedDelete[prevHash] > 0:
					deleted++
				case lateHashTok[prevTok]:
					lateOK++
				case found == nil:
					problems = append(problems, fmt.Sprintf("%s: %s found the file missing, but no accepted delete removed %s", f, what, prevTok))
				default:
					problems = append(problems, fmt.Sprintf("%s: %s found unexpected content after %s", f, what, prevTok))
				}
			}
			for _, e := range seq {
				check("external "+e.Tok, e.ReadHash)
				prevHash, prevTok = e.WriteHash, e.Tok
			}
			var final *string
			if b, err := os.ReadFile(filepath.Join(h.root, f)); err == nil {
				s := sha(string(b))
				final = &s
			}
			if final != nil && *final == prevHash {
				continue // the last write is still there
			}
			check("the final check", final)
		}
		t.Logf("deletes: %d operations in %.1fs — web: %d opens, %d delete attempts (%d accepted, %d rejected with a conflict, %d file already gone); external: %d writes",
			st.gets+len(web)+len(ext), elapsed.Seconds(), st.gets, len(web), st.accepted, st.conflicts, st.notFound, len(ext))
		t.Logf("deletes: external states overwritten by the next external write=%d, removed by an accepted delete of exactly that state=%d, preserved+reported late=%d, UNEXPLAINED=%d; deletes accepted on a half-written file=%d; safety: late=%d superseded=%d; late reports: callback=%d, event stream=%d",
			overwritten, deleted, lateOK, len(problems), partialDeletes, lateN, supersededN, h.lateReports(), h.sseLate.Load())
		t.Logf("deletes: window rule: %d deletes had an external write between reading the version and sending; %d rejected, %d ACCEPTED", windowTotal, windowRejected, windowTotal-windowRejected)
		for i, p := range problems {
			if i == 10 {
				break
			}
			t.Errorf("DELETE PROBLEM: %s", p)
		}
		if s := h.strays(); len(s) != 0 {
			t.Errorf("stray temp files left in the vault: %v", s)
		}
		if st.accepted == 0 || st.conflicts == 0 {
			t.Errorf("deletes never raced with writers; the run proves nothing")
		}
	})

	// The same load against two deliberately broken implementations. The
	// rules above must report violations here; if they did not, they could
	// not be trusted when they report none.
	t.Run("checker_catches_check_then_rename", func(t *testing.T) {
		// Checks the version, then writes a temp file and renames it over
		// the target: correct except for the window between the check and
		// the rename.
		h := newHarness(t, 6, "naive", 0)
		web, ext, st, _, _, elapsed := h.runSaves(4, ops, ops, []string{"rename", "inplace"}, false)
		logRun(t, "check-then-rename", web, ext, st, elapsed)
		r := h.accountSaves(web, ext, false)
		h.verdict("check-then-rename", r, false)
		if len(r.unexplained) == 0 {
			t.Errorf("rule 3 did not catch a check-then-rename implementation")
		} else {
			t.Logf("check-then-rename: rule 3 caught %d silently lost edits, e.g. %s", len(r.unexplained), r.unexplained[0])
		}
	})
	t.Run("checker_catches_last_writer_wins", func(t *testing.T) {
		// Ignores the version token altogether.
		h := newHarness(t, 6, "blind", 0)
		web, ext, st, _, _, elapsed := h.runSaves(4, ops, ops, []string{"rename", "inplace"}, false)
		logRun(t, "last-writer-wins", web, ext, st, elapsed)
		r := h.accountSaves(web, ext, false)
		h.verdict("last-writer-wins", r, false)
		if len(r.windowAccepted) == 0 || len(r.unexplained) == 0 {
			t.Errorf("the rules did not catch a last-writer-wins implementation (rule 2: %d, rule 3: %d)", len(r.windowAccepted), len(r.unexplained))
		} else {
			t.Logf("last-writer-wins: rule 2 caught %d stale saves accepted, rule 3 caught %d silently lost edits", len(r.windowAccepted), len(r.unexplained))
		}
	})
}
