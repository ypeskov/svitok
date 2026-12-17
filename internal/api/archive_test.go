package api

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The note is on disk with a new version, but the version it replaced could
// not be moved to the safety store. The client must get the new version:
// told that the save was refused, the editor keeps a stale base and the
// user saves again.
func TestSaveWhoseArchiveStepFailsStillReturnsTheNewVersion(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes into a read-only directory")
	}
	var store string
	e := setup(t, func(_ *env, _ *Options, dir string) { store = filepath.Join(dir, "safety") })
	if err := os.Chmod(store, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(store, 0o700) })

	_, body := e.get("/api/file?path=note.md", bearer)
	var cur struct {
		Version struct{ Hash string }
	}
	json.Unmarshal([]byte(body), &cur)
	req, _ := json.Marshal(map[string]string{"path": "note.md", "content": "changed\n", "base": cur.Version.Hash})
	res, body := e.do("PUT", "/api/file", string(req), bearer)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("save answered %d %s", res.StatusCode, body)
	}
	var saved struct {
		Version struct{ Hash string }
	}
	json.Unmarshal([]byte(body), &saved)
	if saved.Version.Hash == "" || saved.Version.Hash == cur.Version.Hash {
		t.Fatalf("no new version in the answer: %s", body)
	}
	if b, _ := os.ReadFile(filepath.Join(e.root, "note.md")); string(b) != "changed\n" {
		t.Fatalf("disk=%q", b)
	}
	// The next save is based on that version and goes through as well.
	req, _ = json.Marshal(map[string]string{"path": "note.md", "content": "changed twice\n", "base": saved.Version.Hash})
	if res, body := e.do("PUT", "/api/file", string(req), bearer); res.StatusCode != http.StatusOK {
		t.Fatalf("second save answered %d %s", res.StatusCode, body)
	}
	// Nothing is lost: both replaced versions wait next to the note.
	ents, _ := os.ReadDir(e.root)
	var kept []string
	for _, en := range ents {
		if strings.HasPrefix(en.Name(), ".svitok-") {
			b, _ := os.ReadFile(filepath.Join(e.root, en.Name()))
			kept = append(kept, string(b))
		}
	}
	if all := strings.Join(kept, "|"); len(kept) != 2 || !strings.Contains(all, "hello\n") || !strings.Contains(all, "changed\n") {
		t.Fatalf("replaced versions: %q", kept)
	}
	// And they are not shown.
	if _, tree := e.get("/api/tree", bearer); strings.Contains(tree, ".svitok-") {
		t.Fatalf("temp files in the tree: %s", tree)
	}
}
