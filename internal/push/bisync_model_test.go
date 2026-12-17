package push

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// bisyncModel is a MODEL of `rclone bisync`, written from its documentation:
// it is not rclone and proves nothing about rclone or Google Drive. It
// exists to show, end to end, the two situations the push rules are there
// for, and what happens without them. Whether the real bisync follows these
// rules is checked with the real rclone (DEPLOY.md, step 7, "Things to
// verify" 1).
//
// Rules, per path, comparing each side with the listing of the previous run:
//
//	changed on one side only            -> copied to the other
//	deleted on one side, unchanged      -> deleted on the other
//	deleted on one side, changed there  -> the change wins and is copied back
//	changed on both, identical          -> nothing
//	changed on both, different          -> both kept as conflict copies
type bisyncModel struct {
	local, remote string
	listing       map[string]string // path -> MD5 at the end of the previous run
	conflicts     []string
}

func scan(dir string) map[string]string {
	out := map[string]string{}
	filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		if d.IsDir() {
			if strings.HasPrefix(d.Name(), ".") && rel != "." {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(d.Name(), ".") {
			return nil
		}
		if b, err := os.ReadFile(p); err == nil {
			out[filepath.ToSlash(rel)] = md5Of(b)
		}
		return nil
	})
	return out
}

func newBisyncModel(local, remote string) *bisyncModel {
	m := &bisyncModel{local: local, remote: remote}
	m.listing = scan(local) // the test starts from two sides in sync
	return m
}

func copyFile(t *testing.T, from, to string) {
	t.Helper()
	b, err := os.ReadFile(from)
	if err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(filepath.Dir(to), 0o755)
	if err := os.WriteFile(to, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func (m *bisyncModel) run(t *testing.T) {
	t.Helper()
	l, r := scan(m.local), scan(m.remote)
	paths := map[string]bool{}
	for _, set := range []map[string]string{m.listing, l, r} {
		for p := range set {
			paths[p] = true
		}
	}
	for p := range paths {
		was, had := m.listing[p]
		lh, lok := l[p]
		rh, rok := r[p]
		lChanged, rChanged := lok && (!had || lh != was), rok && (!had || rh != was)
		lDeleted, rDeleted := had && !lok, had && !rok
		lf, rf := filepath.Join(m.local, p), filepath.Join(m.remote, p)
		switch {
		case lChanged && rChanged && lh == rh:
		case lChanged && rChanged:
			m.conflicts = append(m.conflicts, p)
			os.Rename(lf, lf+".conflict1")
			os.Rename(rf, rf+".conflict2")
			copyFile(t, lf+".conflict1", rf+".conflict1")
			copyFile(t, rf+".conflict2", lf+".conflict2")
		case lChanged:
			copyFile(t, lf, rf)
		case rChanged:
			copyFile(t, rf, lf)
		case lDeleted && rok:
			os.Remove(rf)
		case rDeleted && lok:
			os.Remove(lf)
		}
	}
	m.listing = scan(m.local)
}

func exists(path string) bool { _, err := os.Stat(path); return err == nil }

// A note saved, pushed, and then deleted before the periodic sync ran.
func TestModelDeletedNoteDoesNotComeBack(t *testing.T) {
	t.Run("with the rule", func(t *testing.T) {
		c := newChain(t)
		m := newBisyncModel(c.root, c.remote)
		if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("v1\n")); err != nil {
			t.Fatal(err)
		}
		c.wait("note.md", Done)
		if err := c.store.Delete("note.md", c.hash("note.md")); err != nil {
			t.Fatal(err)
		}
		c.settle()
		m.run(t)
		if exists(filepath.Join(c.root, "note.md")) || exists(filepath.Join(c.remote, "note.md")) {
			t.Fatal("the deleted note came back")
		}
	})
	// The control: the same sequence with the delete going straight to the
	// vault, as if the rule did not exist. If this stops failing the way it
	// does, the model no longer shows what the rule is for.
	t.Run("without the rule the note returns", func(t *testing.T) {
		c := newChain(t)
		m := newBisyncModel(c.root, c.remote)
		if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("v1\n")); err != nil {
			t.Fatal(err)
		}
		c.wait("note.md", Done)
		if err := c.v.Delete("note.md", c.hash("note.md")); err != nil {
			t.Fatal(err)
		}
		c.settle()
		m.run(t)
		if !exists(filepath.Join(c.root, "note.md")) {
			t.Fatal("control failed: the note did not come back, so the model does not reproduce the problem")
		}
	})
}

// The same note edited on the Mac (already in the cloud, not yet here) and
// in the web UI.
func TestModelConcurrentEditStaysAVisibleConflict(t *testing.T) {
	t.Run("conditional push", func(t *testing.T) {
		c := newChain(t)
		m := newBisyncModel(c.root, c.remote)
		c.put("note.md", "edited on the Mac\n")
		if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("edited in the web UI\n")); err != nil {
			t.Fatal(err)
		}
		c.wait("note.md", Deferred)
		m.run(t)
		if len(m.conflicts) != 1 {
			t.Fatalf("conflicts = %v, want the note reported", m.conflicts)
		}
		for _, side := range []string{c.root, c.remote} {
			a, _ := os.ReadFile(filepath.Join(side, "note.md.conflict1"))
			b, _ := os.ReadFile(filepath.Join(side, "note.md.conflict2"))
			if string(a) != "edited in the web UI\n" || string(b) != "edited on the Mac\n" {
				t.Fatalf("%s: both versions must survive, got %q and %q", side, a, b)
			}
		}
	})
	t.Run("an unconditional upload loses the other edit silently", func(t *testing.T) {
		c := newChain(t)
		m := newBisyncModel(c.root, c.remote)
		c.put("note.md", "edited on the Mac\n")
		if _, err := c.v.Save("note.md", c.hash("note.md"), []byte("edited in the web UI\n")); err != nil {
			t.Fatal(err)
		}
		if err := c.rc.Put(context.Background(), "note.md", []byte("edited in the web UI\n")); err != nil {
			t.Fatal(err)
		}
		m.run(t)
		if len(m.conflicts) != 0 || exists(filepath.Join(c.remote, "note.md.conflict2")) {
			t.Fatal("control failed: the model reported the conflict, so it does not reproduce the problem")
		}
	})
}
