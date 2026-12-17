package vault

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/text/unicode/norm"
)

func dirVault(t *testing.T, files map[string]string, opt Options) (*Vault, string, string) {
	t.Helper()
	base := t.TempDir()
	root, safety := filepath.Join(base, "vault"), filepath.Join(base, "safety")
	os.MkdirAll(root, 0o755)
	for p, c := range files {
		full := filepath.Join(root, p)
		os.MkdirAll(filepath.Dir(full), 0o755)
		if strings.HasSuffix(p, "/") {
			os.MkdirAll(full, 0o755)
			continue
		}
		if err := os.WriteFile(full, []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	opt.Root, opt.SafetyDir = root, safety
	if opt.Excluded == nil {
		opt.Excluded = testExcluded
	}
	v, err := Open(opt)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	return v, root, safety
}

func mustRead(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestRenameDir(t *testing.T) {
	v, root, _ := dirVault(t, map[string]string{
		"Projects/House/plan.md":    "plan",
		"Projects/House/img/a.jpg":  "jpg",
		"Projects/House/.hidden":    "h",
		"Projects/Car/notes.md":     "car",
		"Archive/":                  "",
		"Assistant/pages/x.md":      "x",
		"Assistant/logs/chat.jsonl": "SECRET",
		"file.md":                   "f",
	}, Options{})

	got, err := v.RenameDir("Projects/House", "Archive/Дом")
	if err != nil || got != "Archive/Дом" {
		t.Fatalf("move: %q %v", got, err)
	}
	if mustRead(t, filepath.Join(root, "Archive/Дом/plan.md")) != "plan" || mustRead(t, filepath.Join(root, "Archive/Дом/img/a.jpg")) != "jpg" ||
		mustRead(t, filepath.Join(root, "Archive/Дом/.hidden")) != "h" {
		t.Fatal("contents did not move intact")
	}
	if _, err := os.Stat(filepath.Join(root, "Projects/House")); !os.IsNotExist(err) {
		t.Fatal("source still exists")
	}

	// A new name is stored in NFC, whatever form the client sent.
	if got, err := v.RenameDir("Archive", norm.NFD.String("Архив й")); err != nil || got != norm.NFC.String("Архив й") {
		t.Fatalf("NFC: %q %v", got, err)
	}
	// Case-only rename of the same folder is allowed.
	if got, err := v.RenameDir("Projects/Car", "Projects/CAR"); err != nil || got != "Projects/CAR" {
		t.Fatalf("case-only: %q %v", got, err)
	}

	for name, c := range map[string]struct {
		from, to string
		want     error
	}{
		"onto an existing folder":            {"Projects/CAR", "Assistant", ErrExists},
		"onto a name differing only by case": {"Projects/CAR", "assistant", ErrExists},
		"onto a file":                        {"Projects/CAR", "file.md", ErrExists},
		"into itself":                        {"Projects", "Projects/CAR/inside", ErrInvalidPath},
		"missing source":                     {"Nope", "X", ErrNotFound},
		"missing destination parent":         {"Projects/CAR", "No/Such/Place", ErrNotFound},
		"a file, not a folder":               {"file.md", "X", ErrNotRegular},
		"folder with excluded paths inside":  {"Assistant", "Wiki", ErrProtected},
		"an excluded folder itself":          {"Assistant/logs", "Logs", ErrExcluded},
		"to a hidden name":                   {"Projects/CAR", ".secret", ErrExcluded},
		"to an excluded path":                {"Projects/CAR", "Assistant/mbox", ErrExcluded},
		"out of the vault":                   {"Projects/CAR", "../outside", ErrInvalidPath},
		"to an other tool's temp name":       {"Projects/CAR", "x.tmp", ErrExcluded},
	} {
		if _, err := v.RenameDir(c.from, c.to); !errors.Is(err, c.want) {
			t.Errorf("%s: got %v, want %v", name, err, c.want)
		}
	}
	if mustRead(t, filepath.Join(root, "Assistant/logs/chat.jsonl")) != "SECRET" || mustRead(t, filepath.Join(root, "Projects/CAR/notes.md")) != "car" {
		t.Fatal("a refused rename changed something")
	}
}

func TestRemoveDir(t *testing.T) {
	v, root, safety := dirVault(t, map[string]string{
		"Old/a.md":                  "a",
		"Old/sub/b.md":              "b",
		"Old/sub/pic.jpg":           "jpg",
		"Empty/":                    "",
		"WithHidden/a.md":           "a",
		"WithHidden/.state.abc":     "bot state",
		"WithTemp/a.md":             "a",
		"WithTemp/list.md.tmp":      "half-written by a script",
		"Assistant/pages/x.md":      "x",
		"Assistant/logs/chat.jsonl": "SECRET",
		"file.md":                   "f",
	}, Options{Retention: time.Hour})

	// Something appeared (or vanished) since the user confirmed: refuse.
	var ce *ConflictError
	for _, n := range []int{0, 3, 5} {
		if err := v.RemoveDir("Old", n); !errors.As(err, &ce) {
			t.Fatalf("entries=%d: got %v, want a conflict", n, err)
		}
	}
	if mustRead(t, filepath.Join(root, "Old/sub/b.md")) != "b" {
		t.Fatal("refused delete removed something")
	}

	for name, c := range map[string]struct {
		path string
		n    int
		want error
	}{
		"dot-file inside":       {"WithHidden", 1, ErrProtected},
		"temp file inside":      {"WithTemp", 1, ErrProtected},
		"excluded paths inside": {"Assistant", 2, ErrProtected},
		"excluded folder":       {"Assistant/logs", 1, ErrExcluded},
		"a file":                {"file.md", 0, ErrNotRegular},
		"missing":               {"Nope", 0, ErrNotFound},
		"the vault itself":      {"", 0, ErrInvalidPath},
		"outside":               {"../x", 0, ErrInvalidPath},
	} {
		if err := v.RemoveDir(c.path, c.n); !errors.Is(err, c.want) {
			t.Errorf("%s: got %v, want %v", name, err, c.want)
		}
	}
	for _, p := range []string{"WithHidden/.state.abc", "WithTemp/list.md.tmp", "Assistant/logs/chat.jsonl", "file.md"} {
		if _, err := os.Stat(filepath.Join(root, p)); err != nil {
			t.Errorf("%s is gone after a refused delete", p)
		}
	}

	// Old holds: a.md, sub, sub/b.md, sub/pic.jpg.
	if err := v.RemoveDir("Old", 4); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "Old")); !os.IsNotExist(err) {
		t.Fatal("folder still in the vault")
	}
	// The whole folder is in the safety store, intact.
	kept, _ := filepath.Glob(filepath.Join(safety, "*-folder"))
	if len(kept) != 1 || mustRead(t, filepath.Join(kept[0], "sub/b.md")) != "b" || mustRead(t, filepath.Join(kept[0], "a.md")) != "a" {
		t.Fatalf("deleted folder not preserved: %v", kept)
	}
	if !strings.Contains(mustRead(t, filepath.Join(safety, "journal.jsonl")), `"path":"Old"`) {
		t.Error("journal does not record the folder")
	}

	if err := v.RemoveDir("Empty", 0); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "Empty")); !os.IsNotExist(err) {
		t.Fatal("empty folder not removed")
	}
}

func TestDeletedFolderIsPurgedAfterRetention(t *testing.T) {
	v, _, safety := dirVault(t, map[string]string{"Old/a.md": "a", "Old/sub/b.md": "b"}, Options{Retention: 300 * time.Millisecond, DeleteGrace: 200 * time.Millisecond})
	if err := v.RemoveDir("Old", 3); err != nil {
		t.Fatal(err)
	}
	if kept, _ := filepath.Glob(filepath.Join(safety, "*-folder")); len(kept) != 1 {
		t.Fatal("not in the safety store")
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if kept, _ := filepath.Glob(filepath.Join(safety, "*-folder")); len(kept) == 0 {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("deleted folder was never purged")
}
