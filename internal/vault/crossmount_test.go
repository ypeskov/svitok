package vault

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Under systemd's ProtectSystem=strict every ReadWritePaths entry is a
// mount point of its own, and rename(2) and link(2) between two mount
// points fail with EXDEV although both are on one filesystem. These tests
// stand in for that boundary: every call that crosses from the vault into
// the safety store is refused the way the kernel refuses it.

func exdev(int, string, int, string) error { return unix.EXDEV }

var acrossMounts = fsOps{rename: exdev, link: exdev}

// newEnvWith is newEnv with the options left to the caller.
func newEnvWith(t *testing.T, files map[string]string, configure func(*Options)) *env {
	t.Helper()
	base := t.TempDir()
	e := &env{t: t, root: filepath.Join(base, "vault"), safety: filepath.Join(base, "safety")}
	for rel, content := range files {
		e.put(rel, content)
	}
	os.MkdirAll(e.root, 0o755)
	opt := Options{
		Root: e.root, SafetyDir: e.safety,
		RecheckDelays: []time.Duration{20 * time.Millisecond, 60 * time.Millisecond},
		OnLateConflict: func(lc LateConflict) {
			e.mu.Lock()
			e.late = append(e.late, lc)
			e.mu.Unlock()
		},
	}
	if configure != nil {
		configure(&opt)
	}
	v, err := Open(opt)
	if err != nil {
		t.Fatal(err)
	}
	e.v = v
	t.Cleanup(func() {
		if e.v != nil {
			e.v.Close()
		}
	})
	return e
}

func (e *env) inSafety(content string) bool {
	return slices.Contains(e.safetyContents(), content)
}

func TestSaveAcrossMountsCopiesTheReplacedVersion(t *testing.T) {
	e := newEnvWith(t, map[string]string{"d/a.md": "base\n"}, func(o *Options) { o.fs = acrossMounts })
	f := e.read("d/a.md")
	saved, err := e.v.Save("d/a.md", f.Version.Hash, []byte("mine\n"))
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if saved.Version.Hash != hashOf([]byte("mine\n")) || e.disk("d/a.md") != "mine\n" {
		t.Fatalf("disk=%q version=%v", e.disk("d/a.md"), saved.Version)
	}
	if !e.inSafety("base\n") {
		t.Fatalf("replaced version is not in the safety store: %q", e.safetyContents())
	}
	if s := e.strays(); len(s) != 0 {
		t.Fatalf("temp files left next to the note: %v", s)
	}
	// A second save works on the result of the first.
	if _, err := e.v.Save("d/a.md", saved.Version.Hash, []byte("mine 2\n")); err != nil {
		t.Fatalf("second Save: %v", err)
	}
	if !e.inSafety("mine\n") || len(e.strays()) != 0 {
		t.Fatalf("safety=%q strays=%v", e.safetyContents(), e.strays())
	}
	// Nothing half-copied stays in the store.
	ents, _ := os.ReadDir(e.safety)
	for _, en := range ents {
		if strings.HasPrefix(en.Name(), ".") {
			t.Fatalf("unfinished copy left in the safety store: %s", en.Name())
		}
	}
}

// The source may only be removed once the copy is in the store under its
// final name.
func TestCopyAcrossMountsIsCompleteBeforeTheSourceIsRemoved(t *testing.T) {
	var e *env
	checked := false
	e = newEnvWith(t, map[string]string{"a.md": "base\n"}, func(o *Options) {
		o.fs = acrossMounts
		o.fs.unlink = func(dirFd int, name string) error {
			if !e.inSafety("base\n") {
				t.Errorf("source %s removed before its copy was in the safety store", name)
			}
			checked = true
			return unix.Unlinkat(dirFd, name, 0)
		}
	})
	f := e.read("a.md")
	if _, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n")); err != nil {
		t.Fatal(err)
	}
	if !checked {
		t.Fatal("the source was not removed through the unlink step")
	}
}

// A crash between the copy and the removal of the source leaves both. The
// save itself went through and says so; the next start picks the leftover
// up, and nothing is lost on the way.
func TestCrashBetweenCopyAndUnlinkLosesNothing(t *testing.T) {
	crash := errors.New("crashed here")
	var warned []string
	e := newEnvWith(t, map[string]string{"a.md": "base\n"}, func(o *Options) {
		o.fs = acrossMounts
		o.fs.unlink = func(int, string) error { return crash }
		o.OnWarning = func(path string, err error) { warned = append(warned, path+": "+err.Error()) }
	})
	f := e.read("a.md")
	saved, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
	if err != nil {
		t.Fatalf("the save went through and must say so: %v", err)
	}
	if saved.Version.Hash != hashOf([]byte("mine\n")) || e.disk("a.md") != "mine\n" {
		t.Fatalf("disk=%q", e.disk("a.md"))
	}
	if len(warned) != 1 || !strings.Contains(warned[0], "a.md") {
		t.Fatalf("warnings: %q", warned)
	}
	if !e.inSafety("base\n") || len(e.strays()) != 1 {
		t.Fatalf("want the copy and the source both; safety=%q strays=%v", e.safetyContents(), e.strays())
	}
	e.v.Close()

	// Restart, still across mounts.
	e.v = nil
	v, err := Open(Options{Root: e.root, SafetyDir: e.safety, fs: acrossMounts})
	if err != nil {
		t.Fatalf("restart: %v", err)
	}
	e.v = v // closed by the cleanup in place of the first one
	if s := e.strays(); len(s) != 0 {
		t.Fatalf("leftover not adopted at start: %v", s)
	}
	if !e.inSafety("base\n") || e.disk("a.md") != "mine\n" {
		t.Fatalf("safety=%q disk=%q", e.safetyContents(), e.disk("a.md"))
	}
}

// A writer that opened the note before it was replaced keeps writing into
// the old inode. With a copy in the store that inode is no longer the one
// kept there, so it has to be watched separately.
func TestLateWriteAcrossMountsIsReported(t *testing.T) {
	e := newEnvWith(t, map[string]string{"a.md": "base\n"}, func(o *Options) { o.fs = acrossMounts })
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
	time.Sleep(100 * time.Millisecond) // past the last re-check
	if e.lateCount() != 1 {
		t.Fatalf("late write reported %d times, want once", e.lateCount())
	}
	if !e.inSafety("base\nlate\n") || !e.inSafety("base\n") || e.disk("a.md") != "mine\n" {
		t.Fatalf("late content not preserved; safety=%q", e.safetyContents())
	}
	e.mu.Lock()
	id := e.late[0].SafetyID
	e.mu.Unlock()
	if b, err := os.ReadFile(filepath.Join(e.safety, id)); err != nil || string(b) != "base\nlate\n" {
		t.Fatalf("the report names %q, which holds %q (%v)", id, b, err)
	}
}

func TestDeleteAcrossMounts(t *testing.T) {
	e := newEnvWith(t, map[string]string{"a.md": "base\n"}, func(o *Options) {
		o.fs = acrossMounts
		o.HotWindow = time.Nanosecond
	})
	f := e.read("a.md")
	if err := e.v.Delete("a.md", f.Version.Hash); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := os.Stat(filepath.Join(e.root, "a.md")); !os.IsNotExist(err) {
		t.Fatalf("still there: %v", err)
	}
	if !e.inSafety("base\n") || len(e.strays()) != 0 {
		t.Fatalf("safety=%q strays=%v", e.safetyContents(), e.strays())
	}
}

// A delete whose file cannot be put into the store did not happen: the
// file goes back under its name.
func TestDeleteIsUndoneWhenTheStoreRefuses(t *testing.T) {
	broken := errors.New("store is broken")
	e := newEnvWith(t, map[string]string{"a.md": "base\n"}, func(o *Options) {
		o.fs.rename = func(int, string, int, string) error { return broken }
		o.HotWindow = time.Nanosecond
	})
	f := e.read("a.md")
	if err := e.v.Delete("a.md", f.Version.Hash); !errors.Is(err, broken) {
		t.Fatalf("Delete: %v", err)
	}
	if e.disk("a.md") != "base\n" || len(e.strays()) != 0 {
		t.Fatalf("disk=%q strays=%v", e.disk("a.md"), e.strays())
	}
}

// A rolled-back save keeps the version that was exposed. Across mounts it
// cannot be hard-linked into the store, so it is copied.
func TestRollbackAcrossMountsKeepsTheExposedVersion(t *testing.T) {
	e := newEnvWith(t, map[string]string{"a.md": "base\n"}, func(o *Options) { o.fs = acrossMounts })
	f := e.read("a.md")
	e.v.hookBeforeExchange = func() { e.put("a.md", "external\n") }
	_, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
	wantConflict(t, err)
	if e.disk("a.md") != "external\n" {
		t.Fatalf("disk=%q", e.disk("a.md"))
	}
	if !e.inSafety("external\n") || !e.inSafety("mine\n") || len(e.strays()) != 0 {
		t.Fatalf("safety=%q strays=%v", e.safetyContents(), e.strays())
	}
	if e.lateCount() != 1 {
		t.Fatalf("%d reports", e.lateCount())
	}
	e.mu.Lock()
	id := e.late[0].SafetyID
	e.mu.Unlock()
	if b, _ := os.ReadFile(filepath.Join(e.safety, id)); string(b) != "external\n" {
		t.Fatalf("the report names %q, which holds %q", id, b)
	}
}

func TestOrphansAreAdoptedAcrossMounts(t *testing.T) {
	base := t.TempDir()
	root, store := filepath.Join(base, "v"), filepath.Join(base, "s")
	os.MkdirAll(filepath.Join(root, "d"), 0o755)
	os.WriteFile(filepath.Join(root, "d", TempPrefix+"deadbeef"+TempSuffix), []byte("someone's version"), 0o600)
	os.WriteFile(filepath.Join(root, oldTempPrefix+"cafe"+TempSuffix), []byte("older version"), 0o600)
	// A folder caught half-way through a delete across mounts.
	half := filepath.Join(root, TempPrefix+"0123"+TempSuffix)
	os.MkdirAll(filepath.Join(half, "sub"), 0o755)
	os.WriteFile(filepath.Join(half, "sub", "n.md"), []byte("in a folder"), 0o644)
	// An unfinished copy in the store, from the same crash.
	os.MkdirAll(filepath.Join(store, incomingPrefix+"dead", "sub"), 0o700)
	os.WriteFile(filepath.Join(store, incomingPrefix+"beef"), []byte("half"), 0o600)

	v, err := Open(Options{Root: root, SafetyDir: store, fs: acrossMounts})
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	var left []string
	filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err == nil && strings.HasPrefix(info.Name(), ".") {
			left = append(left, p)
		}
		return nil
	})
	if len(left) != 0 {
		t.Fatalf("left in the vault: %v", left)
	}
	var files []string
	filepath.Walk(store, func(p string, info os.FileInfo, err error) error {
		if err == nil && strings.HasPrefix(info.Name(), incomingPrefix) {
			t.Errorf("unfinished copy left in the store: %s", p)
		}
		if err == nil && info.Mode().IsRegular() {
			b, _ := os.ReadFile(p)
			files = append(files, string(b))
		}
		return nil
	})
	all := strings.Join(files, "|")
	for _, want := range []string{"someone's version", "older version", "in a folder"} {
		if !strings.Contains(all, want) {
			t.Fatalf("%q lost; store holds %q", want, files)
		}
	}
}

func TestRemoveDirAcrossMounts(t *testing.T) {
	v, root, store := dirVault(t, map[string]string{
		"Projects/CAR/notes.md":     "car",
		"Projects/CAR/sub/deep.md":  "deep",
		"Projects/CAR/sub/pic.bin":  "\xff\x00bin",
		"Projects/CAR/empty/":       "",
		"Projects/other.md":         "other",
		"Projects/CAR/sub/x/y/z.md": "z",
	}, Options{fs: acrossMounts})
	if err := v.RemoveDir("Projects/CAR", 8); err != nil {
		t.Fatalf("RemoveDir: %v", err)
	}
	ents, _ := os.ReadDir(filepath.Join(root, "Projects"))
	if len(ents) != 1 || ents[0].Name() != "other.md" {
		t.Fatalf("left in Projects: %v", ents)
	}
	sents, _ := os.ReadDir(store)
	var kept string
	for _, en := range sents {
		if strings.HasSuffix(en.Name(), "-"+reasonFolder) {
			kept = filepath.Join(store, en.Name())
		}
		if strings.HasPrefix(en.Name(), ".") {
			t.Fatalf("unfinished copy left in the store: %s", en.Name())
		}
	}
	if kept == "" {
		t.Fatalf("folder not in the store: %v", sents)
	}
	for rel, want := range map[string]string{"notes.md": "car", "sub/deep.md": "deep", "sub/pic.bin": "\xff\x00bin", "sub/x/y/z.md": "z"} {
		if got := mustRead(t, filepath.Join(kept, rel)); got != want {
			t.Fatalf("%s = %q, want %q", rel, got, want)
		}
	}
	if st, err := os.Stat(filepath.Join(kept, "empty")); err != nil || !st.IsDir() {
		t.Fatalf("empty subfolder not kept: %v", err)
	}
}

// A folder that cannot be copied whole stays where it was.
func TestRemoveDirAcrossMountsIsUndoneWhenTheCopyFails(t *testing.T) {
	v, root, store := dirVault(t, map[string]string{
		"F/a.md": "a",
		"F/b.md": "b",
	}, Options{fs: acrossMounts})
	os.Chmod(filepath.Join(root, "F", "b.md"), 0) // unreadable: the copy fails
	if os.Geteuid() == 0 {
		t.Skip("root reads everything")
	}
	if err := v.RemoveDir("F", 2); err == nil {
		t.Fatal("RemoveDir succeeded although a file could not be copied")
	}
	if mustRead(t, filepath.Join(root, "F", "a.md")) != "a" {
		t.Fatal("folder not put back")
	}
	ents, _ := os.ReadDir(root)
	if len(ents) != 1 {
		t.Fatalf("left in the vault: %v", ents)
	}
	sents, _ := os.ReadDir(store)
	for _, en := range sents {
		if en.Name() != "journal.jsonl" {
			t.Fatalf("left in the store: %s", en.Name())
		}
	}
}

// The mount check must not write to the vault and must see one mount when
// both directories are in one.
func TestAcrossMountsIsFalseInsideOneMount(t *testing.T) {
	e := newEnv(t, map[string]string{"a.md": "x"})
	if e.v.SafetyAcrossMounts() {
		t.Fatal("two directories of one temp dir reported as two mounts")
	}
}

// An in-place writer is half-way through the note when a save is rolled
// back, and the note's name disappears before the rollback can put its
// file back. What it writes afterwards goes into a file that is in no
// directory; the store must end up with all of it, not with the half that
// was there when the rollback looked.
func TestRollbackAcrossMountsKeepsTheRestOfAnUnfinishedWrite(t *testing.T) {
	e := newEnvWith(t, map[string]string{"a.md": "base\n"}, func(o *Options) { o.fs = acrossMounts })
	f := e.read("a.md")
	var w *os.File
	e.v.hookBeforeExchange = func() {
		w, _ = os.OpenFile(filepath.Join(e.root, "a.md"), os.O_WRONLY|os.O_TRUNC, 0)
		w.WriteString("ext part1\n")
	}
	e.v.hookAfterExchange = func() { os.Remove(filepath.Join(e.root, "a.md")) }
	_, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
	wantConflict(t, err)
	w.WriteString("ext part2\n")
	w.Close()
	deadline := time.Now().Add(2 * time.Second)
	for !e.inSafety("ext part1\next part2\n") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !e.inSafety("ext part1\next part2\n") {
		t.Fatalf("the rest of the write is lost; safety=%q strays=%v", e.safetyContents(), e.strays())
	}
	if s := e.strays(); len(s) != 0 {
		t.Fatalf("strays: %v", s)
	}
}

// The store takes nothing (not writable, full). A rolled-back save must
// then leave the version it pushed aside in the vault, not unlink it.
func TestRollbackLosesNothingWhenTheStoreRefuses(t *testing.T) {
	broken := func(int, string, int, string) error { return errors.New("store is broken") }
	for name, third := range map[string]func(e *env){
		"a third writer replaces the note": func(e *env) {
			tmp := filepath.Join(e.root, "a.md.tmp")
			os.WriteFile(tmp, []byte("third\n"), 0o644)
			os.Rename(tmp, filepath.Join(e.root, "a.md"))
		},
		"the note is deleted": func(e *env) { os.Remove(filepath.Join(e.root, "a.md")) },
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnvWith(t, map[string]string{"a.md": "base\n"}, func(o *Options) { o.fs = fsOps{rename: broken, link: broken} })
			f := e.read("a.md")
			e.v.hookBeforeExchange = func() { e.put("a.md", "external\n") }
			e.v.hookAfterExchange = func() { third(e) }
			_, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n"))
			wantConflict(t, err)
			found := false
			for _, p := range e.strays() {
				b, _ := os.ReadFile(p)
				found = found || string(b) == "external\n"
			}
			if !found {
				t.Fatalf("the version pushed aside is gone; strays=%v safety=%q", e.strays(), e.safetyContents())
			}
		})
	}
}

// A file that another program changes while its folder is being copied
// out is not removed: the store has what was copied, the vault keeps what
// was written since, and that is reported.
func TestRemoveDirAcrossMountsKeepsAFileThatChangedDuringTheCopy(t *testing.T) {
	var warned []string
	var root string
	var v *Vault
	v, root, store := dirVault(t, map[string]string{"F/a.md": "a", "F/b.md": "b old"}, Options{
		fs:        acrossMounts,
		OnWarning: func(path string, err error) { warned = append(warned, path+": "+err.Error()) },
	})
	v.hookAfterTreeCopy = func() {
		ents, _ := os.ReadDir(root)
		for _, en := range ents { // the folder under the name it was set aside to
			os.WriteFile(filepath.Join(root, en.Name(), "b.md"), []byte("b NEW"), 0o644)
			os.WriteFile(filepath.Join(root, en.Name(), "c.md"), []byte("c added"), 0o644)
		}
	}
	if err := v.RemoveDir("F", 2); err != nil {
		t.Fatalf("RemoveDir: %v", err)
	}
	if len(warned) != 1 || !strings.HasPrefix(warned[0], "F: ") {
		t.Fatalf("warnings: %q", warned)
	}
	var vaultFiles, storeFiles []string
	collect := func(dir string, out *[]string) {
		filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
			if err == nil && info.Mode().IsRegular() && info.Name() != "journal.jsonl" {
				b, _ := os.ReadFile(p)
				*out = append(*out, info.Name()+"="+string(b))
			}
			return nil
		})
	}
	collect(root, &vaultFiles)
	collect(store, &storeFiles)
	slices.Sort(vaultFiles)
	slices.Sort(storeFiles)
	if strings.Join(vaultFiles, "|") != "b.md=b NEW|c.md=c added" {
		t.Fatalf("left in the vault: %q", vaultFiles)
	}
	if strings.Join(storeFiles, "|") != "a.md=a|b.md=b old" {
		t.Fatalf("in the store: %q", storeFiles)
	}
	if _, err := os.Stat(filepath.Join(root, "F")); !os.IsNotExist(err) {
		t.Fatal("the folder still has its name")
	}
}

// A late write that lands before the copy is made is in the copy; it must
// still be reported.
func TestWriteBeforeTheCopyAcrossMountsIsReported(t *testing.T) {
	e := newEnvWith(t, map[string]string{"a.md": "base\n"}, func(o *Options) {
		o.fs = acrossMounts
		o.RecheckDelays = []time.Duration{time.Hour}
	})
	f := e.read("a.md")
	w, _ := os.OpenFile(filepath.Join(e.root, "a.md"), os.O_WRONLY|os.O_APPEND, 0)
	orig := e.v.opt.fs.rename
	e.v.opt.fs.rename = func(a int, b string, c int, d string) error {
		w.WriteString("late\n") // after the displaced file was verified, before it is copied
		return orig(a, b, c, d)
	}
	if _, err := e.v.Save("a.md", f.Version.Hash, []byte("mine\n")); err != nil {
		t.Fatal(err)
	}
	w.Close()
	deadline := time.Now().Add(2 * time.Second)
	for e.lateCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if e.lateCount() != 1 || !e.inSafety("base\nlate\n") {
		t.Fatalf("late=%d safety=%q", e.lateCount(), e.safetyContents())
	}
}
