package vault

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/text/unicode/norm"
)

type env struct {
	t      *testing.T
	v      *Vault
	root   string
	safety string
	mu     sync.Mutex
	late   []LateConflict
}

// testExcluded is the exclusion list of the test vaults: the default list
// and two folders named the way an installation names its own.
var testExcluded = []string{"Assistant/logs", "Assistant/mbox", ".obsidian", ".trash"}

func newEnv(t *testing.T, files map[string]string) *env {
	t.Helper()
	base := t.TempDir()
	e := &env{t: t, root: filepath.Join(base, "vault"), safety: filepath.Join(base, "safety")}
	for rel, content := range files {
		e.put(rel, content)
	}
	os.MkdirAll(e.root, 0o755)
	v, err := Open(Options{
		Root: e.root, SafetyDir: e.safety, Excluded: testExcluded,
		RecheckDelays: []time.Duration{20 * time.Millisecond, 60 * time.Millisecond},
		OnLateConflict: func(lc LateConflict) {
			e.mu.Lock()
			e.late = append(e.late, lc)
			e.mu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	e.v = v
	t.Cleanup(v.Close)
	return e
}

func (e *env) put(rel, content string) {
	e.t.Helper()
	p := filepath.Join(e.root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) disk(rel string) string {
	e.t.Helper()
	b, err := os.ReadFile(filepath.Join(e.root, rel))
	if err != nil {
		e.t.Fatal(err)
	}
	return string(b)
}

func (e *env) read(rel string) *File {
	e.t.Helper()
	f, err := e.v.Read(rel)
	if err != nil {
		e.t.Fatalf("Read(%q): %v", rel, err)
	}
	return f
}

func (e *env) lateCount() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.late)
}

// strays lists dot-files left anywhere in the vault.
func (e *env) strays() []string {
	var out []string
	filepath.Walk(e.root, func(p string, info os.FileInfo, err error) error {
		if err == nil && strings.HasPrefix(info.Name(), ".") && p != e.root {
			out = append(out, p)
		}
		return nil
	})
	return out
}

// safetyContents returns the content of every file in the safety store.
func (e *env) safetyContents() []string {
	var out []string
	ents, _ := os.ReadDir(e.safety)
	for _, en := range ents {
		if en.Name() == "journal.jsonl" {
			continue
		}
		b, _ := os.ReadFile(filepath.Join(e.safety, en.Name()))
		out = append(out, string(b))
	}
	return out
}

func wantConflict(t *testing.T, err error) *ConflictError {
	t.Helper()
	var ce *ConflictError
	if !errors.As(err, &ce) {
		t.Fatalf("want conflict, got %v", err)
	}
	return ce
}

func TestSaveAcceptsCurrentVersionAndRejectsStale(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "one\n"})
	f := e.read("a.md")
	saved, err := e.v.Save("a.md", f.Version.Hash, []byte("two\n"))
	if err != nil {
		t.Fatal(err)
	}
	if e.disk("a.md") != "two\n" || saved.Version.Hash != hashOf([]byte("two\n")) {
		t.Fatalf("disk=%q", e.disk("a.md"))
	}
	// A second save against the old version must be rejected and change nothing.
	_, err = e.v.Save("a.md", f.Version.Hash, []byte("three\n"))
	ce := wantConflict(t, err)
	if string(ce.Current.Content) != "two\n" || e.disk("a.md") != "two\n" {
		t.Fatalf("conflict current=%q disk=%q", ce.Current.Content, e.disk("a.md"))
	}
	// "Keep mine" is a save against the version shown in the conflict.
	if _, err := e.v.Save("a.md", ce.Current.Version.Hash, []byte("three\n")); err != nil {
		t.Fatal(err)
	}
	if got := e.strays(); len(got) != 0 {
		t.Fatalf("stray files: %v", got)
	}
}

func TestSaveRejectsWhenDiskChangedExternally(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "one\n"})
	f := e.read("a.md")
	e.put("a.md", "external\n")
	_, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
	ce := wantConflict(t, err)
	if string(ce.Current.Content) != "external\n" || e.disk("a.md") != "external\n" {
		t.Fatal("external version was not preserved")
	}
}

func TestSaveRejectsWhenFileDeleted(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "one\n"})
	f := e.read("a.md")
	os.Remove(filepath.Join(e.root, "a.md"))
	ce := wantConflict(t, func() error { _, err := e.v.Save("a.md", f.Version.Hash, []byte("x")); return err }())
	if ce.Current != nil {
		t.Fatal("want nil Current for a deleted file")
	}
	if _, err := os.Stat(filepath.Join(e.root, "a.md")); !os.IsNotExist(err) {
		t.Fatal("a deleted file must not be resurrected by a stale save")
	}
}

func TestCreate(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "one\n"})
	if _, err := e.v.Save("new.md", "", []byte("hi\n")); err != nil {
		t.Fatal(err)
	}
	if e.disk("new.md") != "hi\n" {
		t.Fatal("not created")
	}
	st, _ := os.Stat(filepath.Join(e.root, "new.md"))
	if st.Mode().Perm() != 0o644 {
		t.Fatalf("mode %o", st.Mode().Perm())
	}
	wantConflict(t, func() error { _, err := e.v.Save("a.md", "", []byte("x")); return err }())
	if e.disk("a.md") != "one\n" {
		t.Fatal("create overwrote an existing file")
	}
}

func TestSavePreservesModeAndBytes(t *testing.T) {
	e := newEnv(t, nil)
	crlf := "# t\r\n\r\nline\ttab\r\nno newline at end"
	e.put("w.md", crlf)
	for _, mode := range []os.FileMode{0o600, 0o664, 0o644} {
		os.Chmod(filepath.Join(e.root, "w.md"), mode)
		f := e.read("w.md")
		next := string(f.Content) + "!"
		if _, err := e.v.Save("w.md", f.Version.Hash, []byte(next)); err != nil {
			t.Fatal(err)
		}
		st, _ := os.Stat(filepath.Join(e.root, "w.md"))
		if st.Mode().Perm() != mode {
			t.Fatalf("mode changed: want %o got %o", mode, st.Mode().Perm())
		}
		if e.disk("w.md") != next {
			t.Fatalf("bytes changed: %q", e.disk("w.md"))
		}
	}
}

func TestSaveSameContentDoesNotTouchFile(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "one\n"})
	before, _ := os.Stat(filepath.Join(e.root, "a.md"))
	f := e.read("a.md")
	if _, err := e.v.Save("a.md", f.Version.Hash, []byte("one\n")); err != nil {
		t.Fatal(err)
	}
	after, _ := os.Stat(filepath.Join(e.root, "a.md"))
	if !os.SameFile(before, after) || !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("file was rewritten although nothing changed")
	}
}

// --- the race gaps -------------------------------------------------------

// An external write that lands while we are writing our temp file is caught
// by the re-check: the save is rejected and nothing of ours ever becomes
// visible, so there is nothing to roll back or to report.
func TestExternalWriteDuringTempWriteIsCaughtWithoutExposure(t *testing.T) {
	for name, write := range map[string]func(e *env){
		"rename": func(e *env) {
			tmp := filepath.Join(e.root, "a.md.tmp")
			os.WriteFile(tmp, []byte("external\n"), 0o644)
			os.Rename(tmp, filepath.Join(e.root, "a.md"))
		},
		"inplace": func(e *env) { e.put("a.md", "external\n") },
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t, map[string]string{"a.md": "base\n"})
			f := e.read("a.md")
			e.v.hookBeforeRecheck = func() { write(e) }
			exchanged := false
			e.v.hookAfterExchange = func() { exchanged = true }
			_, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
			ce := wantConflict(t, err)
			if string(ce.Current.Content) != "external\n" || e.disk("a.md") != "external\n" {
				t.Fatalf("disk=%q", e.disk("a.md"))
			}
			if exchanged || e.lateCount() != 0 || len(e.safetyContents()) != 0 || len(e.strays()) != 0 {
				t.Fatalf("rejected content was exposed: exchanged=%v late=%d safety=%q strays=%v", exchanged, e.lateCount(), e.safetyContents(), e.strays())
			}
		})
	}
}

// An external atomic-rename writer lands after our final check but before
// the exchange: its version must survive and the save must be rejected.
func TestRaceExternalRenameBeforeExchange(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "base\n"})
	f := e.read("a.md")
	e.v.hookBeforeExchange = func() {
		tmp := filepath.Join(e.root, "a.md.tmp")
		os.WriteFile(tmp, []byte("external\n"), 0o644)
		os.Rename(tmp, filepath.Join(e.root, "a.md"))
	}
	_, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
	ce := wantConflict(t, err)
	if e.disk("a.md") != "external\n" || string(ce.Current.Content) != "external\n" {
		t.Fatalf("external write lost: disk=%q", e.disk("a.md"))
	}
	if got := e.strays(); len(got) != 0 {
		t.Fatalf("stray files: %v", got)
	}
	// Our rejected content was the file for a moment: that is reported,
	// and the version it displaced is kept in case another tool overwrote
	// it on the strength of ours.
	kept := false
	for _, c := range e.safetyContents() {
		kept = kept || c == "external\n"
	}
	if e.lateCount() != 1 || !kept {
		t.Fatalf("rollback not reported/preserved: late=%d safety=%q", e.lateCount(), e.safetyContents())
	}
	// The preserved copy is a second link, not a move: deleting the note
	// later must not take the copy with it.
	os.Remove(filepath.Join(e.root, "a.md"))
	kept = false
	for _, c := range e.safetyContents() {
		kept = kept || c == "external\n"
	}
	if !kept {
		t.Fatal("preserved copy vanished with the note")
	}
}

// An external in-place writer truncates the file right before the exchange
// and finishes writing after it: it must end up complete at the target.
func TestRaceExternalInPlaceAcrossExchange(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "base\n"})
	f := e.read("a.md")
	var w *os.File
	e.v.hookBeforeExchange = func() {
		w, _ = os.OpenFile(filepath.Join(e.root, "a.md"), os.O_WRONLY|os.O_TRUNC, 0)
		w.WriteString("exter")
	}
	_, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
	wantConflict(t, err)
	w.WriteString("nal\n")
	w.Close()
	if e.disk("a.md") != "external\n" {
		t.Fatalf("in-place writer's file was detached: disk=%q", e.disk("a.md"))
	}
}

// A writer that opened the file before the exchange without truncating and
// writes after the save was accepted: the save stands, the late write is
// reported and preserved.
func TestLateWriteIntoDisplacedInodeIsReported(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "base\n"})
	f := e.read("a.md")
	w, _ := os.OpenFile(filepath.Join(e.root, "a.md"), os.O_WRONLY|os.O_APPEND, 0)
	if _, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n")); err != nil {
		t.Fatal(err)
	}
	w.WriteString("late\n")
	w.Close()
	deadline := time.Now().Add(2 * time.Second)
	for e.lateCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if e.lateCount() != 1 {
		t.Fatalf("late write not reported (%d reports)", e.lateCount())
	}
	found := false
	for _, c := range e.safetyContents() {
		found = found || c == "base\nlate\n"
	}
	if !found || e.disk("a.md") != "mine\n" {
		t.Fatalf("late content not preserved; safety=%q", e.safetyContents())
	}
}

// While our content is swapped in (between the exchange and the rollback) a
// third writer replaces it by rename. The newest version must stay at the
// target and the middle one must be preserved and reported.
func TestRaceThirdWriterDuringRollback(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "base\n"})
	f := e.read("a.md")
	e.v.hookBeforeExchange = func() { e.put("a.md", "X\n") } // in-place, same inode
	e.v.hookAfterExchange = func() {
		tmp := filepath.Join(e.root, "a.md.tmp")
		os.WriteFile(tmp, []byte("Y\n"), 0o644)
		os.Rename(tmp, filepath.Join(e.root, "a.md"))
	}
	_, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
	wantConflict(t, err)
	if e.disk("a.md") != "Y\n" {
		t.Fatalf("newest version is not at the target: %q", e.disk("a.md"))
	}
	found := false
	for _, c := range e.safetyContents() {
		found = found || c == "X\n"
	}
	if !found || e.lateCount() != 1 {
		t.Fatalf("middle version not preserved/reported: safety=%q late=%d", e.safetyContents(), e.lateCount())
	}
	if got := e.strays(); len(got) != 0 {
		t.Fatalf("stray files: %v", got)
	}
}

// Same gap, but the third writer writes into our swapped-in inode in place.
func TestRaceThirdWriterInPlaceDuringRollback(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "base\n"})
	f := e.read("a.md")
	e.v.hookBeforeExchange = func() { e.put("a.md", "X\n") }
	e.v.hookAfterExchange = func() { e.put("a.md", "Y\n") }
	_, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
	wantConflict(t, err)
	if e.disk("a.md") != "Y\n" {
		t.Fatalf("newest version is not at the target: %q", e.disk("a.md"))
	}
	if got := e.strays(); len(got) != 0 {
		t.Fatalf("stray files: %v", got)
	}
}

// --- delete and rename ---------------------------------------------------

func TestDeleteChecksVersion(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "one\n"})
	f := e.read("a.md")
	e.put("a.md", "changed\n")
	wantConflict(t, e.v.Delete("a.md", f.Version.Hash))
	if e.disk("a.md") != "changed\n" {
		t.Fatal("deleted a file that changed after it was seen")
	}
	if err := e.v.Delete("a.md", e.read("a.md").Version.Hash); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(e.root, "a.md")); !os.IsNotExist(err) {
		t.Fatal("not deleted")
	}
	if got := e.strays(); len(got) != 0 {
		t.Fatalf("stray files: %v", got)
	}
}

// A file that changed a moment ago may be mid-write (truncated in place);
// deleting it then is refused even if the hash happens to match.
func TestDeleteRefusesFileBeingWritten(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "one\n"})
	e.v.opt.HotWindow = time.Hour // everything counts as "just written"
	f := e.read("a.md")
	wantConflict(t, e.v.Delete("a.md", f.Version.Hash))
	if e.disk("a.md") != "one\n" {
		t.Fatal("deleted")
	}
	e.v.opt.HotWindow = time.Nanosecond
	if err := e.v.Delete("a.md", f.Version.Hash); err != nil {
		t.Fatal(err)
	}
}

func TestRename(t *testing.T) {
	e := newEnv(t, map[string]string{"d/a.md": "one\n", "d/b.md": "two\n", "x/keep.md": "k\n"})
	f := e.read("d/a.md")
	if _, err := e.v.Rename("d/a.md", "d/B.md", f.Version.Hash); !errors.Is(err, ErrExists) {
		t.Fatalf("case-insensitive collision not refused: %v", err)
	}
	if _, err := e.v.Rename("d/a.md", "x/a.md", "stale"); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale rename not refused: %v", err)
	}
	moved, err := e.v.Rename("d/a.md", "x/moved.md", f.Version.Hash)
	if err != nil || moved.Path != "x/moved.md" || e.disk("x/moved.md") != "one\n" {
		t.Fatalf("move failed: %v", err)
	}
	// Case-only rename of the same file is allowed.
	if _, err := e.v.Rename("x/moved.md", "x/Moved.md", moved.Version.Hash); err != nil {
		t.Fatal(err)
	}
	if e.disk("x/Moved.md") != "one\n" {
		t.Fatal("case-only rename failed")
	}
}

// --- Unicode -------------------------------------------------------------

func TestUnicodeNormalization(t *testing.T) {
	nfd := norm.NFD.String("Йогурт.md")
	nfc := norm.NFC.String("Йогурт.md")
	if nfd == nfc {
		t.Fatal("fixture names do not differ")
	}
	e := newEnv(t, map[string]string{"Кухня/" + nfd: "nfd file\n"})

	// Found under either spelling; reported under its on-disk spelling.
	for _, name := range []string{nfd, nfc} {
		f := e.read("Кухня/" + name)
		if f.Path != "Кухня/"+nfd || string(f.Content) != "nfd file\n" {
			t.Fatalf("lookup via %q gave path %q", name, f.Path)
		}
	}
	// Saving through the NFC spelling writes the existing NFD file.
	f := e.read("Кухня/" + nfc)
	if _, err := e.v.Save("Кухня/"+nfc, f.Version.Hash, []byte("edited\n")); err != nil {
		t.Fatal(err)
	}
	ents, _ := os.ReadDir(filepath.Join(e.root, "Кухня"))
	if len(ents) != 1 || ents[0].Name() != nfd || e.disk("Кухня/"+nfd) != "edited\n" {
		t.Fatalf("expected the single NFD file to be edited in place, dir=%v", ents)
	}
	// Creating the NFC twin, or a case variant, is refused.
	if _, err := e.v.Save("Кухня/"+nfc, "", []byte("x")); !errors.Is(err, ErrConflict) {
		t.Fatalf("NFC twin: %v", err)
	}
	if _, err := e.v.Save("Кухня/"+strings.ToUpper(nfc[:len("Йогурт")])+".md", "", []byte("x")); !errors.Is(err, ErrExists) {
		t.Fatalf("case twin: %v", err)
	}
	// New files are created NFC even when asked for in NFD.
	if _, err := e.v.Save("Кухня/"+norm.NFD.String("Ёжик.md"), "", []byte("x")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(e.root, "Кухня", norm.NFC.String("Ёжик.md"))); err != nil {
		t.Fatal("new file was not created in NFC")
	}
}

func TestAmbiguousNormalizationTwins(t *testing.T) {
	nfd, nfc := norm.NFD.String("Йод.md"), norm.NFC.String("Йод.md")
	e := newEnv(t, map[string]string{nfd: "d\n", nfc: "c\n"})
	// Both exist: each is addressed by its exact bytes, never mixed up.
	if string(e.read(nfd).Content) != "d\n" || string(e.read(nfc).Content) != "c\n" {
		t.Fatal("twins mixed up")
	}
}

// --- path safety ---------------------------------------------------------

func TestPathSafety(t *testing.T) {
	e := newEnv(t, map[string]string{
		"ok.md":                  "ok\n",
		".obsidian/app.json":     "SECRET",
		".trash/x.md":            "SECRET",
		"Assistant/logs/l.jsonl": "SECRET",
		"Assistant/mbox/m.txt":   "SECRET",
		"Assistant/pages/p.md":   "visible\n",
		"notes/a.md.tmp":         "SECRET",
		"notes/.hidden.md":       "SECRET",
	})
	outside := filepath.Join(filepath.Dir(e.root), "outside.txt")
	os.WriteFile(outside, []byte("OUTSIDE"), 0o644)
	os.Symlink(outside, filepath.Join(e.root, "link.md"))
	os.Symlink(filepath.Dir(e.root), filepath.Join(e.root, "dirlink"))
	os.Symlink(filepath.Join(e.root, ".obsidian"), filepath.Join(e.root, "obs"))

	bad := []string{
		"", "/etc/passwd", "../outside.txt", "notes/../../outside.txt", "ok.md/../ok.md", "./ok.md", "notes//a.md",
		"a\x00b", "a\\b", "\xff\xfe.md",
		".obsidian/app.json", ".trash/x.md", "notes/.hidden.md", "notes/a.md.tmp",
		"Assistant/logs/l.jsonl", "assistant/LOGS/l.jsonl", "Assistant/mbox/m.txt", "Assistant/logs",
		"link.md", "dirlink/outside.txt", "obs/app.json",
	}
	for _, p := range bad {
		if f, err := e.v.Read(p); err == nil {
			t.Errorf("Read(%q) succeeded: %q", p, f.Content)
		}
		if _, err := e.v.Save(p, "", []byte("pwn")); err == nil {
			t.Errorf("Save(%q) succeeded", p)
		}
		if err := e.v.Delete(p, "x"); err == nil {
			t.Errorf("Delete(%q) succeeded", p)
		}
		if _, err := e.v.Rename("ok.md", p, e.read("ok.md").Version.Hash); err == nil {
			t.Errorf("Rename(→%q) succeeded", p)
		}
	}
	if b, _ := os.ReadFile(outside); string(b) != "OUTSIDE" {
		t.Fatal("file outside the vault was modified")
	}
	if string(e.read("Assistant/pages/p.md").Content) != "visible\n" {
		t.Fatal("non-excluded sibling not readable")
	}
	var seen []string
	e.v.Walk(func(en Entry) { seen = append(seen, en.Path) })
	for _, p := range seen {
		for _, s := range []string{".obsidian", ".trash", "logs", "mbox", ".tmp", "link", "obs", ".hidden"} {
			if strings.Contains(p, s) {
				t.Errorf("Walk exposed %q", p)
			}
		}
	}
	if len(seen) != 5 { // Assistant, Assistant/pages, Assistant/pages/p.md, notes, ok.md
		t.Errorf("Walk: %v", seen)
	}
}

func TestExcludedSingleFile(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "v")
	os.MkdirAll(filepath.Join(root, "Misc"), 0o755)
	os.WriteFile(filepath.Join(root, "Misc", "Secret Note.md"), []byte("k"), 0o644)
	os.WriteFile(filepath.Join(root, "Misc", "Other.md"), []byte("o"), 0o644)
	v, err := Open(Options{Root: root, SafetyDir: filepath.Join(base, "s"), Excluded: []string{"Misc/Secret Note.md"}})
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	if _, err := v.Read("Misc/secret note.md"); !errors.Is(err, ErrExcluded) {
		t.Fatalf("excluded file readable: %v", err)
	}
	if _, err := v.Read("Misc/Other.md"); err != nil {
		t.Fatal(err)
	}
}

func TestOrphanTempFilesAreAdoptedNotDeleted(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "v")
	os.MkdirAll(filepath.Join(root, "d"), 0o755)
	os.WriteFile(filepath.Join(root, "d", TempPrefix+"deadbeef"+TempSuffix), []byte("someone's version"), 0o600)
	v, err := Open(Options{Root: root, SafetyDir: filepath.Join(base, "s")})
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	ents, _ := os.ReadDir(filepath.Join(root, "d"))
	if len(ents) != 0 {
		t.Fatal("orphan left in the vault")
	}
	found := false
	sents, _ := os.ReadDir(filepath.Join(base, "s"))
	for _, en := range sents {
		b, _ := os.ReadFile(filepath.Join(base, "s", en.Name()))
		found = found || string(b) == "someone's version"
	}
	if !found {
		t.Fatal("orphan content lost")
	}
}

// Before the project was renamed its temp files were called .vwui-*.tmp. One
// left by a crash of the old binary must still be adopted after an upgrade.
func TestOrphanTempFilesWithTheOldNameAreAdopted(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "v")
	os.MkdirAll(filepath.Join(root, "d"), 0o755)
	os.WriteFile(filepath.Join(root, "d", ".vwui-deadbeef.tmp"), []byte("someone's version"), 0o600)
	v, err := Open(Options{Root: root, SafetyDir: filepath.Join(base, "s")})
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	ents, _ := os.ReadDir(filepath.Join(root, "d"))
	if len(ents) != 0 {
		t.Fatal("orphan left in the vault")
	}
	found := false
	sents, _ := os.ReadDir(filepath.Join(base, "s"))
	for _, en := range sents {
		b, _ := os.ReadFile(filepath.Join(base, "s", en.Name()))
		found = found || string(b) == "someone's version"
	}
	if !found {
		t.Fatal("orphan content lost")
	}
}

func TestSafetyDirMustBeOutsideVault(t *testing.T) {
	root := t.TempDir()
	if _, err := Open(Options{Root: root, SafetyDir: filepath.Join(root, "safety")}); err == nil {
		t.Fatal("safety dir inside the vault accepted")
	}
}

// The default exclusion list names the two dot-folders and nothing of any
// particular vault: every other folder is shown until VAULT_EXCLUDE names it.
func TestDefaultExcludedIsTheDotFoldersOnly(t *testing.T) {
	if got := strings.Join(DefaultExcluded, "|"); got != ".obsidian|.trash" {
		t.Fatalf("default list: %q", got)
	}
	base := t.TempDir()
	root := filepath.Join(base, "v")
	for p, c := range map[string]string{
		"Assistant/logs/l.md": "shown\n",
		".obsidian/app.json":  "SECRET",
		".trash/x.md":         "SECRET",
	} {
		os.MkdirAll(filepath.Join(root, filepath.Dir(p)), 0o755)
		if err := os.WriteFile(filepath.Join(root, p), []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	v, err := Open(Options{Root: root, SafetyDir: filepath.Join(base, "s")})
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	if f, err := v.Read("Assistant/logs/l.md"); err != nil || string(f.Content) != "shown\n" {
		t.Errorf("a folder the default list does not name: %v", err)
	}
	for _, p := range []string{".obsidian/app.json", ".trash/x.md"} {
		if _, err := v.Read(p); !errors.Is(err, ErrExcluded) {
			t.Errorf("%s: want ErrExcluded, got %v", p, err)
		}
	}
}
