package watch

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func sum(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

// Known is what a client's copy of the vault is compared with: it has to
// hold every visible file with the hash of its content, follow writes and
// deletions, and never name a hidden path.
func TestKnownFollowsTheVault(t *testing.T) {
	root, v, _ := setup(t, time.Hour)
	w, err := New(v, time.Hour, func(Event) {})
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()

	k := w.Known()
	for p, c := range map[string]string{"a.md": "a\n", "d/b.md": "b\n", "d/sub/c.md": "c\n"} {
		got, ok := k[p]
		if !ok {
			t.Fatalf("%q missing from Known: %v", p, k)
		}
		st, _ := os.Stat(filepath.Join(root, p))
		if got.Hash != sum(c) || got.Size != st.Size() || got.MtimeNs != st.ModTime().UnixNano() {
			t.Errorf("%q: got %+v, want hash %s size %d mtime %d", p, got, sum(c), st.Size(), st.ModTime().UnixNano())
		}
	}
	if len(k) != 3 {
		t.Errorf("Known holds %d entries, want 3 (nothing hidden, no folders): %v", len(k), k)
	}

	// The result is a copy.
	delete(k, "a.md")
	if _, ok := w.Known()["a.md"]; !ok {
		t.Fatal("deleting from the returned map changed the watcher")
	}

	os.WriteFile(filepath.Join(root, "a.md"), []byte("changed\n"), 0o644)
	os.Remove(filepath.Join(root, "d/b.md"))
	os.WriteFile(filepath.Join(root, ".obsidian/y.json"), []byte("{}"), 0o644)
	os.WriteFile(filepath.Join(root, "junk.tmp"), []byte("t"), 0o644)
	deadline := time.Now().Add(3 * time.Second)
	for {
		k = w.Known()
		_, gone := k["d/b.md"]
		if k["a.md"].Hash == sum("changed\n") && !gone {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("Known did not follow the changes: %v", k)
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(250 * time.Millisecond)
	for p := range w.Known() {
		if p == ".obsidian/y.json" || p == ".obsidian/x.json" || p == "junk.tmp" {
			t.Errorf("hidden path %q in Known", p)
		}
	}
}
