package push

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ypeskov/svitok/internal/vault"
)

// fake is tools/fake_rclone.py set up on temporary directories.
type fake struct {
	t       *testing.T
	rc      *Rclone
	remote  string // the directory that plays the cloud
	log     string
	control string
	trash   string
}

func newFake(t *testing.T) *fake {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	script := filepath.Join(filepath.Dir(file), "..", "..", "tools", "fake_rclone.py")
	if _, err := os.Stat(script); err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	f := &fake{
		t: t, remote: filepath.Join(base, "remote"), log: filepath.Join(base, "calls.log"),
		control: filepath.Join(base, "control"), trash: filepath.Join(base, "trash"),
	}
	for _, d := range []string{f.remote, f.control} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cfg, _ := json.Marshal(map[string]string{"log": f.log, "control": f.control, "trash": f.trash})
	conf := filepath.Join(base, "rclone-fake.json")
	if err := os.WriteFile(conf, cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	f.rc = &Rclone{Bin: script, Config: conf, Remote: f.remote}
	return f
}

type call struct {
	Op     string
	Args   []string
	Target string
	Result string
	Env    []string
	MD5    string
}

func (f *fake) calls() []call {
	f.t.Helper()
	file, err := os.Open(f.log)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		f.t.Fatal(err)
	}
	defer file.Close()
	var out []call
	sc := bufio.NewScanner(file)
	sc.Buffer(nil, 1<<20)
	for sc.Scan() {
		var c call
		if err := json.Unmarshal(sc.Bytes(), &c); err != nil {
			f.t.Fatal(err)
		}
		out = append(out, c)
	}
	return out
}

func (f *fake) ops(op string) (n int) {
	for _, c := range f.calls() {
		if c.Op == op {
			n++
		}
	}
	return n
}

func (f *fake) put(rel, content string) {
	f.t.Helper()
	full := filepath.Join(f.remote, rel)
	os.MkdirAll(filepath.Dir(full), 0o755)
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fake) get(rel string) (string, bool) {
	b, err := os.ReadFile(filepath.Join(f.remote, rel))
	return string(b), err == nil
}

func TestRcloneStat(t *testing.T) {
	f := newFake(t)
	ctx := context.Background()
	f.put("dir/a.md", "hello")

	st, err := f.rc.Stat(ctx, "dir/a.md")
	if err != nil || !st.Exists || st.Unknown || st.MD5 != md5Of([]byte("hello")) {
		t.Fatalf("present file: %+v, %v", st, err)
	}
	if st, err := f.rc.Stat(ctx, "dir/missing.md"); err != nil || st.Exists {
		t.Fatalf("missing file: %+v, %v", st, err)
	}
	if st, err := f.rc.Stat(ctx, "nodir/sub/a.md"); err != nil || st.Exists {
		t.Fatalf("missing folder: %+v, %v", st, err)
	}
	f.put("top.md", "x")
	if st, err := f.rc.Stat(ctx, "top.md"); err != nil || !st.Exists {
		t.Fatalf("file in the root: %+v, %v", st, err)
	}
	// A folder with the note's name is not the note.
	os.MkdirAll(filepath.Join(f.remote, "dir", "folder.md"), 0o755)
	if st, err := f.rc.Stat(ctx, "dir/folder.md"); err != nil || st.Exists {
		t.Fatalf("folder with the same name: %+v, %v", st, err)
	}
}

// The same name in another Unicode form is neither "absent" nor "equal":
// uploading next to it would leave two files that look alike.
func TestRcloneStatUnicodeForms(t *testing.T) {
	f := newFake(t)
	nfc, nfd := "й.md", "й.md"
	f.put(nfd, "from the Mac")
	st, err := f.rc.Stat(context.Background(), nfc)
	if err != nil || !st.Exists || !st.Unknown {
		t.Fatalf("other normalization form: %+v, %v; want exists and unknown", st, err)
	}
	f.put(nfc, "from Linux")
	st, err = f.rc.Stat(context.Background(), nfc)
	if err != nil || !st.Unknown {
		t.Fatalf("both forms present: %+v, %v; want unknown", st, err)
	}
}

func TestRcloneErrorIsNotAbsence(t *testing.T) {
	f := newFake(t)
	f.rc.Bin = filepath.Join(t.TempDir(), "no-such-binary")
	if st, err := f.rc.Stat(context.Background(), "a.md"); err == nil {
		t.Fatalf("a failing rclone was read as %+v", st)
	}
	g := newFake(t)
	os.WriteFile(g.rc.Config, []byte("not json"), 0o600) // the fake crashes: exit code 1
	if st, err := g.rc.Stat(context.Background(), "a.md"); err == nil {
		t.Fatalf("a crashing rclone was read as %+v", st)
	}
}

func TestRclonePutAndDelete(t *testing.T) {
	f := newFake(t)
	ctx := context.Background()
	// Names a shell would mangle: the arguments are passed as a list.
	rel := "new dir/it's $HOME; `x` & -rf \"q\" й.md"
	body := "line 1\r\nline 2\n\x00\xff tail without newline"
	if err := f.rc.Put(ctx, rel, []byte(body)); err != nil {
		t.Fatal(err)
	}
	if c, ok := f.get(rel); !ok || c != body {
		t.Fatalf("remote holds %q, %v", c, ok)
	}
	if err := f.rc.Put(ctx, rel, []byte("second")); err != nil {
		t.Fatal(err)
	}
	if c, _ := f.get(rel); c != "second" {
		t.Fatalf("after replacing: %q", c)
	}
	if err := f.rc.Put(ctx, "empty.md", nil); err != nil {
		t.Fatal(err)
	}
	if c, ok := f.get("empty.md"); !ok || c != "" {
		t.Fatalf("empty file: %q, %v", c, ok)
	}
	if err := f.rc.Delete(ctx, rel); err != nil {
		t.Fatal(err)
	}
	if _, ok := f.get(rel); ok {
		t.Fatal("still there after Delete")
	}
	if err := f.rc.Delete(ctx, rel); err == nil {
		t.Fatal("deleting a missing file reported success")
	}
}

func TestRcloneGetsNothingOfOurEnvironment(t *testing.T) {
	t.Setenv("VAULT_DEV_TOKEN", "must-not-leak-0123456789abcdef")
	t.Setenv("VAULT_PASSWORD_HASH", "must-not-leak")
	f := newFake(t)
	if err := f.rc.Put(context.Background(), "a.md", []byte("x")); err != nil {
		t.Fatal(err)
	}
	for _, c := range f.calls() {
		for _, name := range c.Env {
			if name != "PATH" && name != "HOME" && name != "LC_CTYPE" {
				t.Errorf("rclone was started with %s in its environment", name)
			}
		}
		if c.Args[0] != c.Op || !slices.Contains([]string{"lsjson", "rcat", "deletefile"}, c.Op) {
			t.Errorf("unexpected call: %v", c.Args)
		}
	}
}

func TestRcloneTimeout(t *testing.T) {
	f := newFake(t)
	os.WriteFile(filepath.Join(f.control, "delay-rcat"), []byte("30"), 0o644)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	t0 := time.Now()
	err := f.rc.Put(ctx, "a.md", []byte("x"))
	if err == nil || time.Since(t0) > 10*time.Second {
		t.Fatalf("err = %v after %v", err, time.Since(t0))
	}
	if _, ok := f.get("a.md"); ok {
		t.Fatal("the killed upload still wrote the file")
	}
}

func TestRemoteTargets(t *testing.T) {
	for _, c := range []struct{ remote, rel, want string }{
		{"vaultpush:", "a/b.md", "vaultpush:a/b.md"},
		{"remote:Vault", "a/b.md", "remote:Vault/a/b.md"},
		{"remote:Vault/", "a/b.md", "remote:Vault/a/b.md"},
		{"remote:Vault", "", "remote:Vault"},
		{"vaultpush:", "-rf.md", "vaultpush:-rf.md"},
	} {
		if got := (&Rclone{Remote: c.remote}).target(c.rel); got != c.want {
			t.Errorf("target(%q, %q) = %q, want %q", c.remote, c.rel, got, c.want)
		}
	}
}

// --- the whole chain: real vault, Synced store, fake rclone ------------------

type chain struct {
	*fake
	v     *vault.Vault
	store *Synced
	p     *Pusher
	root  string
}

func newChain(t *testing.T) *chain {
	t.Helper()
	f := newFake(t)
	base := t.TempDir()
	root := filepath.Join(base, "vault")
	for p, c := range map[string]string{
		"note.md":                "v0\n",
		"dir/a.md":               "a0\n",
		"dir/b.md":               "b0\n",
		"Assistant/logs/chat.md": "SECRET\n",
	} {
		full := filepath.Join(root, p)
		os.MkdirAll(filepath.Dir(full), 0o755)
		if err := os.WriteFile(full, []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(p, "Assistant/logs") {
			f.put(p, c) // the starting point is in sync
		}
	}
	v, err := vault.Open(vault.Options{Root: root, SafetyDir: filepath.Join(base, "safety"), HotWindow: time.Millisecond,
		Excluded: []string{"Assistant/logs", ".obsidian", ".trash"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	p := New(Options{
		Remote: f.rc,
		Read: func(rel string) (string, []byte, error) {
			file, err := v.Read(rel)
			if err != nil {
				return "", nil, err
			}
			return file.Path, file.Content, nil
		},
		Excluded: func(rel string) bool { return v.Policy().Excluded(strings.Split(rel, "/")) },
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		Quiet:    quiet, MaxWait: 10 * quiet, Backoff: []time.Duration{quiet},
	})
	t.Cleanup(p.Close)
	return &chain{fake: f, v: v, store: Wrap(v, p), p: p, root: root}
}

func (c *chain) hash(rel string) string {
	c.t.Helper()
	f, err := c.v.Read(rel)
	if err != nil {
		c.t.Fatal(err)
	}
	return f.Version.Hash
}

func (c *chain) wait(rel, state string) {
	c.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if st, ok := c.p.StateOf(rel); ok && st.State == state {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	st, _ := c.p.StateOf(rel)
	c.t.Fatalf("%s: state %q, want %q", rel, st.State, state)
}

func (c *chain) settle() { time.Sleep(15 * quiet) }

func TestSaveReachesTheRemoteByteForByte(t *testing.T) {
	c := newChain(t)
	body := "---\ntitle: x\n---\r\nтекст\twith tab  \nno newline at end"
	f, err := c.store.Save("note.md", c.hash("note.md"), []byte(body))
	if err != nil {
		t.Fatal(err)
	}
	c.wait("note.md", Done)
	if got, _ := c.get("note.md"); got != body {
		t.Fatalf("remote holds %q", got)
	}
	if st, _ := c.p.StateOf("note.md"); st.Version != f.Version.Hash {
		t.Fatalf("state is about version %s, saved %s", st.Version, f.Version.Hash)
	}
	if c.ops("rcat") != 1 {
		t.Fatalf("rcat calls = %d", c.ops("rcat"))
	}
}

func TestCreateReachesTheRemote(t *testing.T) {
	c := newChain(t)
	if err := c.store.Mkdir("new"); err != nil { // the folder does not exist in the cloud either
		t.Fatal(err)
	}
	if _, err := c.store.Save("new/fresh.md", "", []byte("new\n")); err != nil {
		t.Fatal(err)
	}
	c.wait("new/fresh.md", Done)
	if got, ok := c.get("new/fresh.md"); !ok || got != "new\n" {
		t.Fatalf("remote = %q, %v", got, ok)
	}
}

func TestRefusedAndIdenticalSavesPushNothing(t *testing.T) {
	c := newChain(t)
	if _, err := c.store.Save("note.md", "0000", []byte("x")); err == nil {
		t.Fatal("a save against a wrong version went through")
	}
	if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("v0\n")); err != nil {
		t.Fatal(err)
	}
	if _, err := c.store.Save("Assistant/logs/chat.md", "", []byte("x")); err == nil {
		t.Fatal("a save to an excluded path went through")
	}
	c.settle()
	if n := len(c.calls()); n != 0 {
		t.Fatalf("%d rclone calls, want none: %+v", n, c.calls())
	}
}

func TestSaveOverAnotherSidesEditIsLeftToTheSync(t *testing.T) {
	c := newChain(t)
	c.put("note.md", "edited on the Mac\n")
	if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("edited here\n")); err != nil {
		t.Fatal(err)
	}
	c.wait("note.md", Deferred)
	if got, _ := c.get("note.md"); got != "edited on the Mac\n" {
		t.Fatalf("the other side's edit was overwritten: %q", got)
	}
}

func TestDeleteAfterPushRemovesTheRemoteCopy(t *testing.T) {
	c := newChain(t)
	if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("v1\n")); err != nil {
		t.Fatal(err)
	}
	c.wait("note.md", Done)
	if err := c.store.Delete("note.md", c.hash("note.md")); err != nil {
		t.Fatal(err)
	}
	c.settle()
	if _, ok := c.get("note.md"); ok {
		t.Fatal("the pushed copy is still in the cloud")
	}
	if entries, _ := os.ReadDir(c.trash); len(entries) != 1 {
		t.Fatalf("trash holds %d files, want the removed copy", len(entries))
	}
}

func TestRefusedDeleteKeepsThePendingPush(t *testing.T) {
	c := newChain(t)
	if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("v1\n")); err != nil {
		t.Fatal(err)
	}
	if err := c.store.Delete("note.md", "not-the-version"); err == nil {
		t.Fatal("delete against a wrong version went through")
	}
	c.wait("note.md", Done)
	if got, _ := c.get("note.md"); got != "v1\n" {
		t.Fatalf("remote = %q", got)
	}
	if c.ops("deletefile") != 0 {
		t.Fatal("a refused delete removed something in the cloud")
	}
}

func TestDeleteOfAnUntouchedNoteCallsNothing(t *testing.T) {
	c := newChain(t)
	if err := c.store.Delete("dir/a.md", c.hash("dir/a.md")); err != nil {
		t.Fatal(err)
	}
	if err := c.store.RemoveDir("dir", 1); err != nil {
		t.Fatal(err)
	}
	c.settle()
	if n := len(c.calls()); n != 0 {
		t.Fatalf("%d rclone calls, want none: %+v", n, c.calls())
	}
}

func TestRenameAfterPush(t *testing.T) {
	c := newChain(t)
	if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("v1\n")); err != nil {
		t.Fatal(err)
	}
	c.wait("note.md", Done)
	if _, err := c.store.Rename("note.md", "dir/renamed.md", c.hash("note.md")); err != nil {
		t.Fatal(err)
	}
	c.wait("dir/renamed.md", Done)
	if _, ok := c.get("note.md"); ok {
		t.Fatal("the pushed copy stayed under the old name")
	}
	if got, _ := c.get("dir/renamed.md"); got != "v1\n" {
		t.Fatalf("new name holds %q", got)
	}
}

func TestFolderRenameAndDeleteAfterPush(t *testing.T) {
	c := newChain(t)
	if _, err := c.store.Save("dir/a.md", c.hash("dir/a.md"), []byte("a1\n")); err != nil {
		t.Fatal(err)
	}
	c.wait("dir/a.md", Done)
	to, err := c.store.RenameDir("dir", "папка")
	if err != nil {
		t.Fatal(err)
	}
	c.wait(to+"/a.md", Done)
	if _, ok := c.get("dir/a.md"); ok {
		t.Fatal("dir/a.md stayed in the cloud")
	}
	if got, _ := c.get(to + "/a.md"); got != "a1\n" {
		t.Fatalf("moved file holds %q", got)
	}
	if _, ok := c.get("dir/b.md"); !ok {
		t.Fatal("a file that was never pushed was removed from the cloud")
	}
	if _, ok := c.get(to + "/b.md"); ok {
		t.Fatal("a file that was never pushed was uploaded")
	}
	if err := c.store.RemoveDir(to, 2); err != nil {
		t.Fatal(err)
	}
	c.settle()
	if _, ok := c.get(to + "/a.md"); ok {
		t.Fatal("the pushed file of a deleted folder is still in the cloud")
	}
}

func TestUploadFailureRetries(t *testing.T) {
	c := newChain(t)
	os.WriteFile(filepath.Join(c.control, "fail-rcat"), []byte("1"), 0o644)
	if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("v1\n")); err != nil {
		t.Fatal(err)
	}
	c.wait("note.md", Done)
	if c.ops("rcat") != 2 {
		t.Fatalf("rcat calls = %d, want a failure and a retry", c.ops("rcat"))
	}
}

// The vault answers success for a rename onto the same name. Nothing moved,
// so nothing may happen in the cloud.
func TestRenameOntoItselfTouchesNothing(t *testing.T) {
	c := newChain(t)
	if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("v1\n")); err != nil {
		t.Fatal(err)
	}
	if _, err := c.store.Save("dir/a.md", c.hash("dir/a.md"), []byte("a1\n")); err != nil {
		t.Fatal(err)
	}
	c.wait("note.md", Done)
	c.wait("dir/a.md", Done)
	before := len(c.calls())

	if _, err := c.store.Rename("note.md", "note.md", c.hash("note.md")); err != nil {
		t.Fatal(err)
	}
	if _, err := c.store.RenameDir("dir", "dir"); err != nil {
		t.Fatal(err)
	}
	c.settle()
	if n := len(c.calls()) - before; n != 0 {
		t.Fatalf("%d rclone calls after renames onto the same name: %+v", n, c.calls()[before:])
	}
	for rel, want := range map[string]string{"note.md": "v1\n", "dir/a.md": "a1\n"} {
		if got, ok := c.get(rel); !ok || got != want {
			t.Fatalf("remote %s = %q, %v", rel, got, ok)
		}
	}
	// And the push is still remembered: a real delete afterwards undoes it.
	if err := c.store.Delete("note.md", c.hash("note.md")); err != nil {
		t.Fatal(err)
	}
	c.settle()
	if _, ok := c.get("note.md"); ok {
		t.Fatal("after the no-op rename the push was forgotten")
	}
}

func TestRemoteRootIsCheckedOnce(t *testing.T) {
	c := newChain(t)
	if _, err := c.store.Save("note.md", c.hash("note.md"), []byte("v1\n")); err != nil {
		t.Fatal(err)
	}
	c.wait("note.md", Done)
	if _, err := c.store.Save("dir/a.md", c.hash("dir/a.md"), []byte("a1\n")); err != nil {
		t.Fatal(err)
	}
	c.wait("dir/a.md", Done)
	roots := 0
	for _, call := range c.calls() {
		if call.Op == "lsjson" && call.Target == c.remote {
			roots++
		}
	}
	// Once as the check, once as the parent folder of note.md.
	if roots != 2 {
		t.Fatalf("the root was listed %d times", roots)
	}
}

func TestWrongRemoteCreatesNothing(t *testing.T) {
	c := newChain(t)
	c.rc.Remote = filepath.Join(filepath.Dir(c.remote), "mistyped")
	if err := c.store.Mkdir("fresh"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.store.Save("fresh/new.md", "", []byte("x\n")); err != nil {
		t.Fatal(err)
	}
	c.settle()
	if exists(c.rc.Remote) {
		t.Fatal("a folder was created at a remote that does not exist")
	}
	if c.ops("rcat") != 0 {
		t.Fatal("something was uploaded")
	}
}

// A parent folder that is not found under this spelling, but whose name
// has another Unicode form, may exist under that form: never "absent".
func TestRcloneStatFolderInAnotherUnicodeForm(t *testing.T) {
	f := newFake(t)
	nfc, nfd := "Й-заметки", "И\u0306-заметки"
	f.put(nfd+"/a.md", "from the Mac")
	st, err := f.rc.Stat(context.Background(), nfc+"/new.md")
	if err != nil || !st.Unknown {
		t.Fatalf("%+v, %v; want unknown, or the upload creates a twin folder", st, err)
	}
	// A plain missing folder is still simply absent.
	if st, err := f.rc.Stat(context.Background(), "plain/new.md"); err != nil || st.Exists {
		t.Fatalf("%+v, %v", st, err)
	}
}
