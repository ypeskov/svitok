package watch

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/ypeskov/svitok/internal/vault"
)

type rec struct {
	mu sync.Mutex
	ev []Event
}

func (r *rec) add(e Event) { r.mu.Lock(); r.ev = append(r.ev, e); r.mu.Unlock() }

func (r *rec) wait(t *testing.T, typ, path string) Event {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		for _, e := range r.ev {
			if e.Type == typ && e.Path == path {
				r.mu.Unlock()
				return e
			}
		}
		r.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	t.Fatalf("no %s event for %q; got %v", typ, path, r.ev)
	return Event{}
}

func (r *rec) has(path string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, e := range r.ev {
		if e.Path == path {
			return true
		}
	}
	return false
}

func setup(t *testing.T, interval time.Duration) (string, *vault.Vault, *rec) {
	base := t.TempDir()
	root := filepath.Join(base, "v")
	for p, c := range map[string]string{"a.md": "a\n", "d/b.md": "b\n", "d/sub/c.md": "c\n", ".obsidian/x.json": "{}"} {
		os.MkdirAll(filepath.Dir(filepath.Join(root, p)), 0o755)
		os.WriteFile(filepath.Join(root, p), []byte(c), 0o644)
	}
	v, err := vault.Open(vault.Options{Root: root, SafetyDir: filepath.Join(base, "s")})
	if err != nil {
		t.Fatal(err)
	}
	r := &rec{}
	w, err := New(v, interval, r.add)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { w.Close(); v.Close() })
	return root, v, r
}

func TestWatcherSeesEveryKindOfWrite(t *testing.T) {
	root, v, r := setup(t, time.Hour) // inotify only

	// in-place overwrite
	os.WriteFile(filepath.Join(root, "a.md"), []byte("a2\n"), 0o644)
	if e := r.wait(t, Changed, "a.md"); e.Hash == "" {
		t.Fatal("no hash")
	}
	// atomic rename by another tool
	os.WriteFile(filepath.Join(root, "d/b.md.tmp"), []byte("b2\n"), 0o644)
	os.Rename(filepath.Join(root, "d/b.md.tmp"), filepath.Join(root, "d/b.md"))
	r.wait(t, Changed, "d/b.md")
	// our own save
	f, _ := v.Read("d/sub/c.md")
	if _, err := v.Save("d/sub/c.md", f.Version.Hash, []byte("c2\n")); err != nil {
		t.Fatal(err)
	}
	r.wait(t, Changed, "d/sub/c.md")
	// create and delete
	os.WriteFile(filepath.Join(root, "new.md"), []byte("n\n"), 0o644)
	r.wait(t, Created, "new.md")
	os.Remove(filepath.Join(root, "new.md"))
	r.wait(t, Deleted, "new.md")
	// a new folder with a file written right after it
	os.MkdirAll(filepath.Join(root, "fresh/deep"), 0o755)
	os.WriteFile(filepath.Join(root, "fresh/deep/x.md"), []byte("x\n"), 0o644)
	r.wait(t, Created, "fresh/deep/x.md")
	// folder rename: old paths deleted, new paths created
	os.Rename(filepath.Join(root, "d"), filepath.Join(root, "moved"))
	r.wait(t, Deleted, "d/b.md")
	r.wait(t, Created, "moved/b.md")
	r.wait(t, Created, "moved/sub/c.md")
	// and the moved folder is still watched
	os.WriteFile(filepath.Join(root, "moved/sub/c.md"), []byte("c3\n"), 0o644)
	r.wait(t, Changed, "moved/sub/c.md")

	// hidden and temp names never surface
	os.WriteFile(filepath.Join(root, ".obsidian/x.json"), []byte("{1}"), 0o644)
	os.WriteFile(filepath.Join(root, "junk.tmp"), []byte("t"), 0o644)
	time.Sleep(300 * time.Millisecond)
	for _, p := range []string{".obsidian/x.json", "junk.tmp", "d/b.md.tmp"} {
		if r.has(p) {
			t.Errorf("event for hidden path %q", p)
		}
	}
}

func TestSameContentRewriteIsNotAChange(t *testing.T) {
	root, _, r := setup(t, time.Hour)
	os.WriteFile(filepath.Join(root, "a.md"), []byte("a\n"), 0o644)
	time.Sleep(400 * time.Millisecond)
	if r.has("a.md") {
		t.Fatal("rewrite with identical content reported as a change")
	}
}

// With inotify effectively absent (watch removed), the periodic rescan alone
// must still find the change.
func TestRescanFindsWhatInotifyMissed(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "v")
	os.MkdirAll(root, 0o755)
	os.WriteFile(filepath.Join(root, "a.md"), []byte("a\n"), 0o644)
	v, err := vault.Open(vault.Options{Root: root, SafetyDir: filepath.Join(base, "s")})
	if err != nil {
		t.Fatal(err)
	}
	r := &rec{}
	w, err := New(v, 150*time.Millisecond, r.add)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { w.Close(); v.Close() }()
	w.fs.Remove(root) // lose inotify
	os.WriteFile(filepath.Join(root, "a.md"), []byte("changed\n"), 0o644)
	os.WriteFile(filepath.Join(root, "b.md"), []byte("b\n"), 0o644)
	r.wait(t, Changed, "a.md")
	r.wait(t, Created, "b.md")
}
