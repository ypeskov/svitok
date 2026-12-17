package push

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/ypeskov/svitok/internal/vault"
)

// fakeRemote is the cloud in memory.
type fakeRemote struct {
	mu      sync.Mutex
	files   map[string][]byte
	unknown map[string]bool
	puts    []string // paths, in order
	dels    []string
	stats   int
	noRoot  bool                            // the remote's root folder does not exist
	failPut int                             // fail this many Puts
	putHook func(ctx context.Context) error // runs inside Put, before it takes effect
}

func newFakeRemote() *fakeRemote {
	return &fakeRemote{files: map[string][]byte{}, unknown: map[string]bool{}}
}

func (r *fakeRemote) Check(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.noRoot {
		return errors.New("directory not found")
	}
	return nil
}

func (r *fakeRemote) Stat(ctx context.Context, rel string) (RemoteState, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.stats++
	if r.unknown[rel] {
		return RemoteState{Exists: true, Unknown: true}, nil
	}
	if b, ok := r.files[rel]; ok {
		return RemoteState{Exists: true, MD5: md5Of(b)}, nil
	}
	return RemoteState{}, nil
}

func (r *fakeRemote) Put(ctx context.Context, rel string, content []byte) error {
	r.mu.Lock()
	hook := r.putHook
	if r.failPut > 0 {
		r.failPut--
		r.mu.Unlock()
		return errors.New("simulated upload failure")
	}
	r.mu.Unlock()
	if hook != nil {
		if err := hook(ctx); err != nil {
			return err
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.files[rel] = append([]byte{}, content...)
	r.puts = append(r.puts, rel)
	return nil
}

func (r *fakeRemote) Delete(ctx context.Context, rel string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.files, rel)
	r.dels = append(r.dels, rel)
	return nil
}

func (r *fakeRemote) get(rel string) (string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	b, ok := r.files[rel]
	return string(b), ok
}

func (r *fakeRemote) set(rel, content string) {
	r.mu.Lock()
	r.files[rel] = []byte(content)
	r.mu.Unlock()
}

func (r *fakeRemote) failPutLeft() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.failPut
}

func (r *fakeRemote) counts() (puts, dels, stats int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.puts), len(r.dels), r.stats
}

// rig is a pusher over an in-memory disk and an in-memory remote.
type rig struct {
	t      *testing.T
	p      *Pusher
	remote *fakeRemote
	mu     sync.Mutex
	disk   map[string]string
	states []State
}

const quiet = 40 * time.Millisecond

func newRig(t *testing.T, tweak ...func(*Options)) *rig {
	g := &rig{t: t, remote: newFakeRemote(), disk: map[string]string{}}
	opt := Options{
		Remote: g.remote,
		Read: func(rel string) (string, []byte, error) {
			g.mu.Lock()
			defer g.mu.Unlock()
			c, ok := g.disk[rel]
			if !ok {
				return "", nil, errors.New("not found")
			}
			return rel, []byte(c), nil
		},
		Excluded: func(rel string) bool { return rel == "secret/x.md" },
		OnState: func(st State) {
			g.mu.Lock()
			g.states = append(g.states, st)
			g.mu.Unlock()
		},
		Log:   slog.New(slog.NewTextHandler(io.Discard, nil)),
		Quiet: quiet, MaxWait: 10 * quiet, Timeout: 5 * time.Second,
		Backoff: []time.Duration{quiet, quiet},
	}
	for _, f := range tweak {
		f(&opt)
	}
	g.p = New(opt)
	t.Cleanup(g.p.Close)
	return g
}

// save imitates a successful save: the disk changes and the pusher is told
// what was replaced.
func (g *rig) save(rel, content string) {
	g.mu.Lock()
	old, existed := g.disk[rel]
	g.disk[rel] = content
	g.mu.Unlock()
	base := ""
	if existed {
		base = md5Of([]byte(old))
	}
	g.p.Saved(rel, shaOf([]byte(content)), base, true)
}

// seed puts the same file on disk and in the cloud: a synced starting point.
func (g *rig) seed(rel, content string) {
	g.mu.Lock()
	g.disk[rel] = content
	g.mu.Unlock()
	g.remote.set(rel, content)
}

func (g *rig) write(rel, content string) { // another program writes to disk
	g.mu.Lock()
	g.disk[rel] = content
	g.mu.Unlock()
}

// wait blocks until the path reaches the state, or fails the test.
func (g *rig) wait(rel, state string) {
	g.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if st, ok := g.p.StateOf(rel); ok && st.State == state {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	st, _ := g.p.StateOf(rel)
	g.t.Fatalf("%s: state %q, want %q", rel, st.State, state)
}

// settle waits long enough for anything queued to have been processed.
func (g *rig) settle() { time.Sleep(6 * quiet) }

func (g *rig) history(rel string) []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []string
	for _, st := range g.states {
		if st.Path == rel {
			out = append(out, st.State)
		}
	}
	return out
}

func TestManySavesOneUpload(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	for i := 1; i <= 5; i++ {
		g.save("a.md", "v"+string(rune('0'+i)))
		time.Sleep(quiet / 8)
	}
	g.wait("a.md", Done)
	if puts, _, _ := g.remote.counts(); puts != 1 {
		t.Fatalf("uploads = %d, want 1", puts)
	}
	if c, _ := g.remote.get("a.md"); c != "v5" {
		t.Fatalf("remote holds %q, want the last save", c)
	}
	h := g.history("a.md")
	if h[0] != Pending || h[len(h)-1] != Done {
		t.Fatalf("states = %v, want pending … done", h)
	}
}

func TestSavesFurtherApartThanQuietUploadEach(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.wait("a.md", Done)
	g.save("a.md", "v2")
	g.wait("a.md", Done)
	if puts, _, _ := g.remote.counts(); puts != 2 {
		t.Fatalf("uploads = %d, want 2", puts)
	}
}

func TestContinuousSavesStillUploadWithinMaxWait(t *testing.T) {
	g := newRig(t, func(o *Options) { o.MaxWait = 4 * quiet })
	g.seed("a.md", "v0")
	stop := time.Now().Add(12 * quiet)
	n := 0
	for time.Now().Before(stop) { // never a quiet moment
		n++
		g.save("a.md", "v"+time.Now().Format("150405.000000"))
		time.Sleep(quiet / 4)
	}
	puts, _, _ := g.remote.counts()
	if puts < 2 || puts >= n/2 {
		t.Fatalf("uploads = %d for %d saves: want a few, bounded by the maximum wait", puts, n)
	}
}

func TestNewFileIsCreated(t *testing.T) {
	g := newRig(t)
	g.save("dir/new.md", "hello")
	g.wait("dir/new.md", Done)
	if c, ok := g.remote.get("dir/new.md"); !ok || c != "hello" {
		t.Fatalf("remote = %q, %v", c, ok)
	}
}

func TestChangedOnDiskSinceTheSaveIsNotUploaded(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "mine")
	g.write("a.md", "half-writ") // an in-place writer got there first
	g.wait("a.md", Deferred)
	if puts, _, _ := g.remote.counts(); puts != 0 {
		t.Fatalf("uploads = %d, want 0", puts)
	}
	if c, _ := g.remote.get("a.md"); c != "v0" {
		t.Fatalf("remote changed to %q", c)
	}
}

func TestRemoteNotTheBaseIsNotOverwritten(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.remote.set("a.md", "edited on the Mac") // reached the cloud, not yet this server
	g.save("a.md", "edited in the web UI")
	g.wait("a.md", Deferred)
	if puts, _, _ := g.remote.counts(); puts != 0 {
		t.Fatalf("uploads = %d, want 0", puts)
	}
	if c, _ := g.remote.get("a.md"); c != "edited on the Mac" {
		t.Fatalf("the other side's edit was overwritten: remote = %q", c)
	}
	// Later saves of the note stay deferred until the periodic sync has
	// reconciled it.
	g.save("a.md", "edited again")
	g.wait("a.md", Deferred)
	if c, _ := g.remote.get("a.md"); c != "edited on the Mac" {
		t.Fatalf("remote = %q", c)
	}
}

func TestRemoteMissingWhereTheBaseExistedIsNotRecreated(t *testing.T) {
	g := newRig(t)
	g.write("a.md", "v0") // on disk, but deleted in the cloud (or never synced)
	g.save("a.md", "v1")
	g.wait("a.md", Deferred)
	if _, ok := g.remote.get("a.md"); ok {
		t.Fatal("the file was created in the cloud")
	}
}

func TestNewFileThatExistsRemotelyIsNotOverwritten(t *testing.T) {
	g := newRig(t)
	g.remote.set("a.md", "created on the Mac")
	g.save("a.md", "created here")
	g.wait("a.md", Deferred)
	if c, _ := g.remote.get("a.md"); c != "created on the Mac" {
		t.Fatalf("remote = %q", c)
	}
}

func TestRemoteAlreadyEqualNeedsNoUpload(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.remote.set("a.md", "v1") // the periodic sync was faster
	g.save("a.md", "v1")
	g.wait("a.md", Done)
	if puts, _, _ := g.remote.counts(); puts != 0 {
		t.Fatalf("uploads = %d, want 0", puts)
	}
}

func TestUnknownBaseIsNotUploaded(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.write("a.md", "v1")
	g.p.Saved("a.md", shaOf([]byte("v1")), "", false)
	g.wait("a.md", Deferred)
	if puts, _, _ := g.remote.counts(); puts != 0 {
		t.Fatalf("uploads = %d, want 0", puts)
	}
}

func TestAmbiguousRemoteNameIsNotUploaded(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.remote.mu.Lock()
	g.remote.unknown["a.md"] = true
	g.remote.mu.Unlock()
	g.save("a.md", "v1")
	g.wait("a.md", Deferred)
	if puts, _, _ := g.remote.counts(); puts != 0 {
		t.Fatalf("uploads = %d, want 0", puts)
	}
}

func TestRetryThenSuccess(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.remote.failPut = 2
	g.save("a.md", "v1")
	g.wait("a.md", Done)
	if c, _ := g.remote.get("a.md"); c != "v1" {
		t.Fatalf("remote = %q", c)
	}
	for _, s := range g.history("a.md") {
		if s == Failed {
			t.Fatal("reported failed although a retry succeeded")
		}
	}
}

func TestRetryAndGiveUp(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.remote.failPut = 100
	g.save("a.md", "v1")
	g.wait("a.md", Failed)
	g.remote.mu.Lock()
	left := g.remote.failPut
	g.remote.mu.Unlock()
	if tried := 100 - left; tried != 3 { // one attempt and two retries
		t.Fatalf("attempts = %d, want 3", tried)
	}
	g.settle()
	g.remote.mu.Lock()
	again := 100 - g.remote.failPut
	g.remote.mu.Unlock()
	if again != 3 {
		t.Fatalf("kept trying after giving up: %d attempts", again)
	}
	if c, _ := g.remote.get("a.md"); c != "v0" {
		t.Fatalf("remote = %q", c)
	}
}

func TestExcludedPathIsNeverQueued(t *testing.T) {
	g := newRig(t)
	g.save("secret/x.md", "v1")
	g.settle()
	if _, ok := g.p.StateOf("secret/x.md"); ok {
		t.Fatal("an excluded path got a push state")
	}
	if puts, dels, stats := g.remote.counts(); puts+dels+stats != 0 {
		t.Fatalf("remote calls for an excluded path: %d puts, %d deletes, %d stats", puts, dels, stats)
	}
}

func TestDeleteTakesOwnRecentPushOutAgain(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.wait("a.md", Done)

	held := g.p.Suspend("a.md")
	g.mu.Lock()
	delete(g.disk, "a.md")
	g.mu.Unlock()
	held.Gone()
	g.settle()
	if _, ok := g.remote.get("a.md"); ok {
		t.Fatal("the pushed copy is still in the cloud: the periodic sync would bring the note back")
	}
	if _, ok := g.p.StateOf("a.md"); ok {
		t.Fatal("a deleted note still has a push state")
	}
}

func TestDeleteLeavesARemoteCopyThatIsNotWhatWasPushed(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.wait("a.md", Done)
	g.remote.set("a.md", "edited on the Mac since")

	held := g.p.Suspend("a.md")
	held.Gone()
	g.settle()
	if c, ok := g.remote.get("a.md"); !ok || c != "edited on the Mac since" {
		t.Fatalf("somebody else's version was removed from the cloud (remote = %q, %v)", c, ok)
	}
	if _, dels, _ := g.remote.counts(); dels != 0 {
		t.Fatalf("deletes = %d, want 0", dels)
	}
}

func TestDeleteOfAPathNotPushedRecentlyMakesNoRemoteCall(t *testing.T) {
	g := newRig(t)
	g.seed("old.md", "v0")
	held := g.p.Suspend("old.md")
	held.Gone()
	g.settle()
	if puts, dels, stats := g.remote.counts(); puts+dels+stats != 0 {
		t.Fatalf("remote calls: %d puts, %d deletes, %d stats; want none", puts, dels, stats)
	}
	if _, ok := g.remote.get("old.md"); !ok {
		t.Fatal("the remote copy was removed")
	}
}

func TestPushIsForgottenAfterRememberPeriod(t *testing.T) {
	g := newRig(t, func(o *Options) { o.Remember = 3 * quiet })
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.wait("a.md", Done)
	time.Sleep(5 * quiet)
	_, _, before := g.remote.counts()
	held := g.p.Suspend("a.md")
	held.Gone()
	g.settle()
	if _, dels, after := g.remote.counts(); dels != 0 || after != before {
		t.Fatalf("remote touched for a push older than the remember period (%d deletes, %d stats)", dels, after-before)
	}
}

func TestDeleteBeforeTheUploadStartsCancelsIt(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	held := g.p.Suspend("a.md") // still within the quiet period
	held.Gone()
	g.settle()
	if puts, dels, stats := g.remote.counts(); puts+dels+stats != 0 {
		t.Fatalf("remote calls: %d puts, %d deletes, %d stats; want none", puts, dels, stats)
	}
}

func TestDeleteStopsAnUploadInFlight(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	started := make(chan struct{})
	g.remote.putHook = func(ctx context.Context) error {
		close(started)
		<-ctx.Done() // a slow upload, killed when cancelled
		return ctx.Err()
	}
	g.save("a.md", "v1")
	<-started
	t0 := time.Now()
	held := g.p.Suspend("a.md")
	if d := time.Since(t0); d > 2*time.Second {
		t.Fatalf("Suspend took %v: it did not stop the upload", d)
	}
	held.Gone()
	g.settle()
	if c, _ := g.remote.get("a.md"); c != "v0" {
		t.Fatalf("remote = %q: the cancelled upload went through or the old copy was removed", c)
	}
	if h := g.history("a.md"); h[len(h)-1] == Done || h[len(h)-1] == Failed {
		t.Fatalf("states = %v", h)
	}
}

// An upload that is cancelled may still have arrived. The delete must then
// take it out, or the periodic sync brings the note back.
func TestDeleteRemovesAnUploadThatArrivedDespiteCancel(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	started := make(chan struct{})
	g.remote.putHook = func(ctx context.Context) error {
		close(started)
		<-ctx.Done()
		return nil // the bytes had already left
	}
	g.save("a.md", "v1")
	<-started
	held := g.p.Suspend("a.md")
	if c, _ := g.remote.get("a.md"); c != "v1" {
		t.Fatalf("test setup: remote = %q", c)
	}
	held.Gone()
	g.settle()
	if _, ok := g.remote.get("a.md"); ok {
		t.Fatal("the upload that slipped through is still in the cloud")
	}
}

func TestRestorePutsTheQueueBack(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	held := g.p.Suspend("a.md")
	held.Restore() // the delete was refused (a conflict)
	g.wait("a.md", Done)
	if c, _ := g.remote.get("a.md"); c != "v1" {
		t.Fatalf("remote = %q", c)
	}
}

func TestRenameMovesThePushToTheNewName(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.wait("a.md", Done)

	held := g.p.Suspend("a.md")
	g.mu.Lock()
	g.disk["b.md"] = g.disk["a.md"]
	delete(g.disk, "a.md")
	g.mu.Unlock()
	held.Moved("b.md")
	g.wait("b.md", Done)
	if _, ok := g.remote.get("a.md"); ok {
		t.Fatal("the pushed copy stayed under the old name")
	}
	if c, ok := g.remote.get("b.md"); !ok || c != "v1" {
		t.Fatalf("new name in the cloud = %q, %v", c, ok)
	}
}

func TestRenameOfAPathNotPushedRecentlyMakesNoRemoteCall(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	held := g.p.Suspend("a.md")
	held.Moved("b.md")
	g.settle()
	if puts, dels, stats := g.remote.counts(); puts+dels+stats != 0 {
		t.Fatalf("remote calls: %d puts, %d deletes, %d stats; want none", puts, dels, stats)
	}
}

func TestFolderOperationsCoverPushedFilesInside(t *testing.T) {
	g := newRig(t)
	g.seed("dir/a.md", "a0")
	g.seed("dir/sub/b.md", "b0")
	g.seed("dir/untouched.md", "u0")
	g.seed("dirx/c.md", "c0") // shares the prefix as a string, not as a folder
	g.save("dir/a.md", "a1")
	g.save("dir/sub/b.md", "b1")
	g.save("dirx/c.md", "c1")
	g.wait("dir/a.md", Done)
	g.wait("dir/sub/b.md", Done)
	g.wait("dirx/c.md", Done)

	held := g.p.Suspend("dir")
	g.mu.Lock()
	for _, f := range []string{"a.md", "sub/b.md", "untouched.md"} {
		g.disk["moved/"+f] = g.disk["dir/"+f]
		delete(g.disk, "dir/"+f)
	}
	g.mu.Unlock()
	held.Moved("moved")
	g.wait("moved/a.md", Done)
	g.wait("moved/sub/b.md", Done)
	for _, gone := range []string{"dir/a.md", "dir/sub/b.md"} {
		if _, ok := g.remote.get(gone); ok {
			t.Errorf("%s is still in the cloud", gone)
		}
	}
	if _, ok := g.remote.get("dir/untouched.md"); !ok {
		t.Error("a file this server never pushed was removed from the cloud")
	}
	if _, ok := g.remote.get("moved/untouched.md"); ok {
		t.Error("a file this server never pushed was uploaded")
	}
	if c, _ := g.remote.get("dirx/c.md"); c != "c1" {
		t.Errorf("a neighbouring folder was affected: dirx/c.md = %q", c)
	}

	held = g.p.Suspend("moved")
	held.Gone()
	g.settle()
	for _, gone := range []string{"moved/a.md", "moved/sub/b.md"} {
		if _, ok := g.remote.get(gone); ok {
			t.Errorf("%s is still in the cloud after the folder was deleted", gone)
		}
	}
}

func TestSaveDuringUploadIsUploadedNext(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	g.remote.putHook = func(ctx context.Context) error {
		first := false
		once.Do(func() { first = true })
		if first {
			close(started)
			<-release
		}
		return nil
	}
	g.save("a.md", "v1")
	<-started
	g.save("a.md", "v2")
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if c, _ := g.remote.get("a.md"); c == "v2" {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	c, _ := g.remote.get("a.md")
	t.Fatalf("remote = %q, want the save made during the upload", c)
}

func TestCloseStopsEverything(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.p.Close()
	g.settle()
	if puts, _, _ := g.remote.counts(); puts != 0 {
		t.Fatalf("uploads after Close = %d", puts)
	}
}

// --- cases found in review -----------------------------------------------

// A copy that was already in the cloud is not this server's upload, and
// only those are ever removed.
func TestDeleteLeavesACopyThisServerDidNotUpload(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.remote.set("a.md", "v1") // put there by somebody else
	g.save("a.md", "v1")
	g.wait("a.md", Done)
	held := g.p.Suspend("a.md")
	held.Gone()
	g.settle()
	if puts, dels, _ := g.remote.counts(); puts != 0 || dels != 0 {
		t.Fatalf("%d uploads, %d deletes; want none", puts, dels)
	}
	if _, ok := g.remote.get("a.md"); !ok {
		t.Fatal("a copy this server did not upload was removed from the cloud")
	}
}

// A save that slips in between Suspend and the delete must not leave the
// deleted note "pending" for ever.
func TestSaveRacingADeleteLeavesNoState(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	held := g.p.Suspend("a.md")
	g.save("a.md", "v1")
	g.mu.Lock()
	delete(g.disk, "a.md")
	g.mu.Unlock()
	held.Gone()
	g.settle()
	if st, ok := g.p.StateOf("a.md"); ok {
		t.Fatalf("a deleted note has push state %q", st.State)
	}
	if puts, _, _ := g.remote.counts(); puts != 0 {
		t.Fatalf("uploads = %d", puts)
	}
	h := g.history("a.md")
	if h[len(h)-1] != "" {
		t.Fatalf("clients were not told the state is withdrawn: %v", h)
	}
}

// A file that vanished by other means: the pending state is withdrawn.
func TestVanishedFileLeavesNoState(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.mu.Lock()
	delete(g.disk, "a.md") // removed by another program
	g.mu.Unlock()
	g.settle()
	if st, ok := g.p.StateOf("a.md"); ok {
		t.Fatalf("state %q for a file that is gone", st.State)
	}
}

func TestRefusedDeletesDoNotPostponeTheUpload(t *testing.T) {
	g := newRig(t, func(o *Options) { o.MaxWait = time.Hour })
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	stop := time.Now().Add(8 * quiet)
	for time.Now().Before(stop) {
		g.p.Suspend("a.md").Restore() // a delete against a stale version, again and again
		time.Sleep(quiet / 2)
		if st, _ := g.p.StateOf("a.md"); st.State == Done {
			return
		}
	}
	st, _ := g.p.StateOf("a.md")
	t.Fatalf("state %q: refused deletes kept the upload from happening", st.State)
}

// Two saves in a row, the second landing on disk just before the upload of
// the first reads the file: the first is skipped, and the second must still
// go up, because the cloud holds what the first one replaced.
func TestSecondSaveAfterASkippedFirstIsUploaded(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.write("a.md", "v2") // the second save is on disk, the pusher not yet told
	g.wait("a.md", Deferred)
	g.p.Saved("a.md", shaOf([]byte("v2")), md5Of([]byte("v1")), true)
	g.wait("a.md", Done)
	if c, _ := g.remote.get("a.md"); c != "v2" {
		t.Fatalf("remote = %q", c)
	}
}

// …but not when the cloud copy is neither of the versions this server's
// saves were made on.
func TestSecondSaveStaysDeferredOverAForeignCopy(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.remote.set("a.md", "edited on the Mac")
	g.save("a.md", "v1")
	g.wait("a.md", Deferred)
	g.save("a.md", "v2")
	g.settle()
	if st, _ := g.p.StateOf("a.md"); st.State != Deferred {
		t.Fatalf("state %q", st.State)
	}
	if c, _ := g.remote.get("a.md"); c != "edited on the Mac" {
		t.Fatalf("remote = %q", c)
	}
}

// A remote that does not exist must not read as "every note is absent".
func TestMissingRemoteRootUploadsNothing(t *testing.T) {
	g := newRig(t)
	g.remote.noRoot = true
	g.save("new.md", "hello")
	g.wait("new.md", Failed)
	if puts, _, stats := g.remote.counts(); puts != 0 || stats != 0 {
		t.Fatalf("%d uploads, %d lookups against a remote that does not exist", puts, stats)
	}
}

// --- the wrapper, over a store that misbehaves ----------------------------

type stubStore struct {
	Store
	renameErr error
	gone      map[string]bool
}

func (s *stubStore) Rename(from, to, base string) (*vault.File, error) {
	if s.renameErr != nil {
		s.gone[from] = true // moved, and then the read-back failed
		return nil, s.renameErr
	}
	return &vault.File{Path: to}, nil
}

func (s *stubStore) Stat(rel string) (*vault.Entry, error) {
	if s.gone[rel] {
		return nil, vault.ErrNotFound
	}
	return &vault.Entry{Path: rel}, nil
}

func TestRenameThatFailsAfterMovingStillUndoesThePush(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.wait("a.md", Done)
	st := Wrap(&stubStore{renameErr: errors.New("read back failed"), gone: map[string]bool{}}, g.p)
	if _, err := st.Rename("a.md", "b.md", "x"); err == nil {
		t.Fatal("the vault's error was swallowed")
	}
	g.settle()
	if _, ok := g.remote.get("a.md"); ok {
		t.Fatal("the pushed copy stayed under a name that no longer exists here")
	}
}

func TestRenameThatDidNotHappenKeepsThePush(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	g.save("a.md", "v1")
	g.wait("a.md", Done)
	st := Wrap(&stubStore{gone: map[string]bool{}}, g.p) // "success", but the old name is still there
	if _, err := st.Rename("a.md", "b.md", "x"); err != nil {
		t.Fatal(err)
	}
	g.settle()
	if c, ok := g.remote.get("a.md"); !ok || c != "v1" {
		t.Fatalf("remote a.md = %q, %v", c, ok)
	}
	if _, dels, _ := g.remote.counts(); dels != 0 {
		t.Fatalf("deletes = %d", dels)
	}
}

// --- cases found in the second review ---------------------------------------

// An upload that never arrived must not make the server forget the one
// before it: that one is what the cloud holds and what a delete must undo.
func TestDeleteUndoesTheLastUploadThatArrived(t *testing.T) {
	for name, interrupt := range map[string]func(g *rig){
		"the next upload failed": func(g *rig) {
			g.remote.mu.Lock()
			g.remote.failPut = 1
			g.remote.mu.Unlock()
			g.save("a.md", "v2")
			deadline := time.Now().Add(5 * time.Second)
			for g.remote.failPutLeft() != 0 && time.Now().Before(deadline) {
				time.Sleep(2 * time.Millisecond)
			}
		},
		"the next upload was cancelled by the delete": func(g *rig) {
			started := make(chan struct{})
			g.remote.mu.Lock()
			g.remote.putHook = func(ctx context.Context) error {
				close(started)
				<-ctx.Done()
				return ctx.Err()
			}
			g.remote.mu.Unlock()
			g.save("a.md", "v2")
			<-started
		},
	} {
		t.Run(name, func(t *testing.T) {
			g := newRig(t, func(o *Options) { o.Backoff = []time.Duration{time.Hour} })
			g.seed("a.md", "v0")
			g.save("a.md", "v1")
			g.wait("a.md", Done)
			interrupt(g)
			held := g.p.Suspend("a.md")
			held.Gone()
			g.settle()
			if c, ok := g.remote.get("a.md"); ok {
				t.Fatalf("the cloud still holds %q, uploaded by this server: the periodic sync would bring the note back", c)
			}
		})
	}
}

// An upload that arrived although rclone reported an error: the cloud holds
// our content, and the next save must not mistake it for somebody else's.
func TestSaveAfterAnUploadThatArrivedWithAnError(t *testing.T) {
	g := newRig(t, func(o *Options) { o.Backoff = []time.Duration{3 * quiet} })
	g.seed("a.md", "A")
	first := true
	g.remote.putHook = func(ctx context.Context) error {
		if first {
			first = false
			g.remote.set("a.md", "B") // accepted by the remote…
			return errors.New("timeout")
		}
		return nil
	}
	g.save("a.md", "B")
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if c, _ := g.remote.get("a.md"); c == "B" {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	g.save("a.md", "C") // an autosave during the backoff
	g.wait("a.md", Done)
	if c, _ := g.remote.get("a.md"); c != "C" {
		t.Fatalf("remote = %q", c)
	}
}

func TestSavesDoNotBypassTheBackoff(t *testing.T) {
	g := newRig(t, func(o *Options) { o.Backoff = []time.Duration{time.Hour} })
	g.seed("a.md", "v0")
	g.remote.failPut = 1000
	g.save("a.md", "v1")
	deadline := time.Now().Add(5 * time.Second)
	for g.remote.failPutLeft() == 1000 && time.Now().Before(deadline) {
		time.Sleep(2 * time.Millisecond)
	}
	for i := 0; i < 20; i++ { // autosaves against a failing remote
		g.save("a.md", "v"+time.Now().Format("150405.000000"))
		time.Sleep(quiet / 2)
	}
	if tried := 1000 - g.remote.failPutLeft(); tried != 1 {
		t.Fatalf("%d upload attempts during the backoff, want 1", tried)
	}
}

// A save made during an upload, then a rename during the same upload: the
// new name must get the newer version.
func TestRenameDuringUploadCarriesTheNewerSave(t *testing.T) {
	g := newRig(t)
	g.seed("a.md", "v0")
	started := make(chan struct{})
	var once sync.Once
	g.remote.putHook = func(ctx context.Context) error {
		blocked := false
		once.Do(func() { blocked = true })
		if blocked {
			close(started)
			<-ctx.Done()
			return ctx.Err()
		}
		return nil
	}
	g.save("a.md", "v1")
	<-started
	g.save("a.md", "v2")
	held := g.p.Suspend("a.md")
	g.mu.Lock()
	g.disk["b.md"] = g.disk["a.md"]
	delete(g.disk, "a.md")
	g.mu.Unlock()
	held.Moved("b.md")
	g.wait("b.md", Done)
	if c, _ := g.remote.get("b.md"); c != "v2" {
		t.Fatalf("new name holds %q", c)
	}
	if st, _ := g.p.StateOf("b.md"); st.Version != shaOf([]byte("v2")) {
		t.Fatal("the state names a version the client does not have")
	}
}
