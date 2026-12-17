package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/ypeskov/svitok/internal/watch"
)

func sha(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

type treeEntry struct {
	Path    string  `json:"path"`
	Dir     bool    `json:"dir"`
	Size    int64   `json:"size"`
	MtimeNs int64   `json:"mtimeNs"`
	Hash    *string `json:"hash"`
}

func treeOf(t *testing.T, body string) map[string]treeEntry {
	t.Helper()
	var out struct {
		Entries []treeEntry `json:"entries"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("%v in %s", err, body)
	}
	m := map[string]treeEntry{}
	for _, e := range out.Entries {
		m[e.Path] = e
	}
	return m
}

// knownFrom plays the watcher: it reports what is on disk for the given
// paths, with the given overrides applied.
func knownFrom(root string, hashes map[string]string, tweak func(p string, k *watch.Known)) func() map[string]watch.Known {
	return func() map[string]watch.Known {
		out := map[string]watch.Known{}
		for p, h := range hashes {
			st, err := os.Stat(filepath.Join(root, p))
			if err != nil {
				continue
			}
			k := watch.Known{Size: st.Size(), MtimeNs: st.ModTime().UnixNano(), Hash: h}
			if tweak != nil {
				tweak(p, &k)
			}
			out[p] = k
		}
		return out
	}
}

func TestTreeWithHashes(t *testing.T) {
	// The watcher's record deliberately also names paths the tree must not
	// show: the listing has to come from the vault's walk, not from here.
	hashes := map[string]string{
		"note.md":                sha("hello\n"),
		"dir/pic.svg":            "pic-hash",
		"dir/data.bin":           "bin-hash",
		"Assistant/logs/chat.md": "secret-hash",
		".obsidian/app.json":     "dot-hash",
	}
	e := setup(t, func(e *env, opt *Options, dir string) {
		opt.Known = knownFrom(filepath.Join(dir, "vault"), hashes, func(p string, k *watch.Known) {
			switch p {
			case "dir/pic.svg":
				k.Size++ // the file changed since the watcher looked
			case "dir/data.bin":
				k.MtimeNs++
			}
		})
	})

	res, body := e.get("/api/tree?hashes=1", bearer)
	if res.StatusCode != 200 {
		t.Fatalf("status %d: %s", res.StatusCode, body)
	}
	if strings.Contains(body, "SECRET") || strings.Contains(body, "secret-hash") || strings.Contains(body, "dot-hash") ||
		strings.Contains(body, "Assistant/logs") || strings.Contains(body, ".obsidian") {
		t.Fatalf("hidden path or its hash in the tree: %s", body)
	}
	tree := treeOf(t, body)
	if n := tree["note.md"]; n.Hash == nil || *n.Hash != sha("hello\n") {
		t.Errorf("note.md: hash %v, want the SHA-256 of its content", n.Hash)
	}
	for _, p := range []string{"dir/pic.svg", "dir/data.bin"} {
		if n, ok := tree[p]; !ok || n.Hash != nil {
			t.Errorf("%s: present=%v hash=%v; a record that does not match the file must give no hash", p, ok, n.Hash)
		}
	}
	if d, ok := tree["dir"]; !ok || !d.Dir || d.Hash != nil {
		t.Errorf("folder entry: %+v present=%v", d, ok)
	}

	// Without the parameter the answer is what it always was.
	_, plain := e.get("/api/tree", bearer)
	if strings.Contains(plain, `"hash"`) {
		t.Errorf("plain tree carries hashes: %s", plain)
	}
	if got, want := len(treeOf(t, plain)), len(tree); got != want {
		t.Errorf("plain tree has %d entries, hashed tree %d", got, want)
	}

	// It is a private endpoint like the tree itself.
	if res, _ := e.get("/api/tree?hashes=1"); res.StatusCode != 401 {
		t.Errorf("without a session: status %d, want 401", res.StatusCode)
	}
}

// A server without a watcher (tests, or one that has not started it yet)
// still lists the tree, with no hashes.
func TestTreeWithHashesWithoutWatcher(t *testing.T) {
	e := setup(t)
	res, body := e.get("/api/tree?hashes=1", bearer)
	if res.StatusCode != 200 || strings.Contains(body, `"hash"`) {
		t.Fatalf("status %d: %s", res.StatusCode, body)
	}
	if _, ok := treeOf(t, body)["note.md"]; !ok {
		t.Fatalf("note.md missing: %s", body)
	}
}

// The service worker and the web app manifest are part of the frontend:
// served without a session like the rest of it, never cached by the
// browser (a worker that could be cached would keep an old build alive),
// and with types a browser accepts for them.
func TestServiceWorkerAndManifestAreServed(t *testing.T) {
	e := setup(t, func(e *env, opt *Options, dir string) {
		opt.Static = fstest.MapFS{
			"index.html":    {Data: []byte("<!doctype html><title>app</title>")},
			"sw.js":         {Data: []byte("self.addEventListener('fetch', () => {})")},
			"manifest.json": {Data: []byte(`{"name":"Svitok"}`)},
			"icon-192.png":  {Data: []byte("\x89PNG\r\n\x1a\n")},
		}
	})
	for p, ctype := range map[string]string{"/sw.js": "text/javascript", "/manifest.json": "application/json", "/icon-192.png": "image/png"} {
		res, body := e.get(p)
		if res.StatusCode != 200 || body == "" {
			t.Fatalf("%s: status %d", p, res.StatusCode)
		}
		if got := res.Header.Get("Content-Type"); !strings.HasPrefix(got, ctype) {
			t.Errorf("%s: Content-Type %q, want %s", p, got, ctype)
		}
		if got := res.Header.Get("Cache-Control"); got != "no-cache" {
			t.Errorf("%s: Cache-Control %q, want no-cache", p, got)
		}
		if res.Header.Get("Content-Security-Policy") == "" {
			t.Errorf("%s: no Content-Security-Policy", p)
		}
	}
	// The worker may be registered for the whole site only from the root.
	if res, _ := e.get("/sw.js"); res.Header.Get("Service-Worker-Allowed") != "" {
		t.Error("Service-Worker-Allowed is set; the worker lives at the root and needs no wider scope")
	}
}
