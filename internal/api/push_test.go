package api

import (
	"bufio"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ypeskov/svitok/internal/auth"
	"github.com/ypeskov/svitok/internal/push"
	"github.com/ypeskov/svitok/internal/vault"
)

// memRemote is the cloud in memory.
type memRemote struct {
	mu    sync.Mutex
	files map[string][]byte
}

func (m *memRemote) Check(context.Context) error { return nil }

func (m *memRemote) Stat(_ context.Context, rel string) (push.RemoteState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.files[rel]
	if !ok {
		return push.RemoteState{}, nil
	}
	s := md5.Sum(b)
	return push.RemoteState{Exists: true, MD5: hex.EncodeToString(s[:])}, nil
}

func (m *memRemote) Put(_ context.Context, rel string, content []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.files[rel] = append([]byte{}, content...)
	return nil
}

func (m *memRemote) Delete(_ context.Context, rel string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.files, rel)
	return nil
}

func (m *memRemote) get(rel string) (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.files[rel]
	return string(b), ok
}

// pushServer is the API over a real vault with push on write enabled.
func pushServer(t *testing.T) (*env, *memRemote) {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "vault")
	os.MkdirAll(root, 0o755)
	if err := os.WriteFile(filepath.Join(root, "note.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	v, err := vault.Open(vault.Options{Root: root, SafetyDir: filepath.Join(base, "safety")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	remote := &memRemote{files: map[string][]byte{"note.md": []byte("hello\n")}}
	var srv *Server
	p := push.New(push.Options{
		Remote: remote,
		Read: func(rel string) (string, []byte, error) {
			f, err := v.Read(rel)
			if err != nil {
				return "", nil, err
			}
			return f.Path, f.Content, nil
		},
		OnState: func(st push.State) { srv.PublishPushState(st) },
		Log:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		Quiet:   150 * time.Millisecond,
	})
	t.Cleanup(p.Close)
	srv = New(push.Wrap(v, p), Options{Auth: auth.NewDev(testToken), Push: p, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return &env{t: t, ts: ts, root: root}, remote
}

func TestPushStateOverTheAPI(t *testing.T) {
	e, remote := pushServer(t)

	if _, body := e.get("/api/session", bearer); !strings.Contains(body, `"push":true`) {
		t.Fatalf("session does not announce push: %s", body)
	}
	if res, _ := e.get("/api/push-state?path=note.md"); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("push state without a session: %d", res.StatusCode)
	}
	if _, body := e.get("/api/push-state?path=note.md", bearer); strings.Contains(body, "pending") || strings.Contains(body, "done") {
		t.Fatalf("a note nobody saved has a push state: %s", body)
	}

	// Listen to the event stream, then save.
	req, _ := http.NewRequest("GET", e.ts.URL+"/api/events", nil)
	bearer(req)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	stream, err := http.DefaultClient.Do(req.WithContext(ctx))
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	events := make(chan push.State, 8)
	go func() {
		defer close(events)
		sc := bufio.NewScanner(stream.Body)
		isPush := false
		for sc.Scan() {
			line := sc.Text()
			switch {
			case strings.HasPrefix(line, "event: "):
				isPush = line == "event: push-state"
			case strings.HasPrefix(line, "data: ") && isPush:
				var st push.State
				if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &st) == nil {
					events <- st
				}
			}
		}
	}()

	_, body := e.get("/api/file?path=note.md", bearer)
	var cur struct{ Version struct{ Hash string } }
	json.Unmarshal([]byte(body), &cur)
	saveBody, _ := json.Marshal(map[string]string{"path": "note.md", "content": "edited\n", "base": cur.Version.Hash})
	t0 := time.Now()
	res, body := e.do("PUT", "/api/file", string(saveBody), bearer)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("save: %d %s", res.StatusCode, body)
	}
	if d := time.Since(t0); d > 100*time.Millisecond {
		t.Errorf("the save took %v: it must not wait for the upload", d)
	}
	var saved struct{ Version struct{ Hash string } }
	json.Unmarshal([]byte(body), &saved)

	var got []string
	for st := range events {
		if st.Path != "note.md" || st.Version != saved.Version.Hash {
			t.Fatalf("event about %q version %q, saved %q", st.Path, st.Version, saved.Version.Hash)
		}
		got = append(got, st.State)
		if st.State == push.Done {
			break
		}
	}
	if strings.Join(got, ",") != "pending,done" {
		t.Fatalf("events = %v, want pending then done", got)
	}
	if c, _ := remote.get("note.md"); c != "edited\n" {
		t.Fatalf("remote holds %q", c)
	}
	_, body = e.get("/api/push-state?path=note.md", bearer)
	if !strings.Contains(body, `"state":"done"`) || !strings.Contains(body, saved.Version.Hash) {
		t.Fatalf("push state: %s", body)
	}
}

func TestPushOffByDefault(t *testing.T) {
	e := setup(t)
	if _, body := e.get("/api/session", bearer); !strings.Contains(body, `"push":false`) {
		t.Fatalf("session: %s", body)
	}
	res, body := e.get("/api/push-state?path=note.md", bearer)
	if res.StatusCode != http.StatusOK || strings.Contains(body, "pending") || strings.Contains(body, "done") {
		t.Fatalf("push state with the feature off: %d %s", res.StatusCode, body)
	}
}
