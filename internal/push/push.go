// Package push uploads notes saved through this server to a cloud remote
// right away, so that an edit made in the web UI does not wait for the
// periodic two-way sync (rclone bisync, run outside this server) to carry
// it. See DESIGN.md, "Push on write", and DEPLOY.md, step 7.
//
// The periodic sync stays the safety net: everything here may be dropped
// (the queue is in memory) and the sync catches up. What this package must
// never do is make things worse than having no push at all, so every
// upload and every removal is conditional on the remote still holding the
// version this server expects.
package push

import (
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/text/unicode/norm"
)

// stateTTL is how long a settled state (done, deferred, failed) is kept.
const stateTTL = 24 * time.Hour

// States reported for a path.
const (
	Pending  = "pending"  // saved here, not in the cloud yet
	Done     = "done"     // the cloud holds this version
	Deferred = "deferred" // not uploaded: left to the periodic sync
	Failed   = "failed"   // gave up after retries; the periodic sync will carry it
)

// State is the push state of one version of one note.
type State struct {
	Path    string `json:"path"`
	Version string `json:"version"` // content hash (SHA-256) the state is about
	State   string `json:"state"`
}

// Options configure a Pusher.
type Options struct {
	Remote Remote
	// Read returns the on-disk spelling and the current content of a file
	// through the vault's normal (retrying) read path; it must refuse
	// excluded paths and files caught in the middle of a write.
	Read func(rel string) (path string, content []byte, err error)
	// Excluded reports paths that are never pushed. May be nil.
	Excluded func(rel string) bool
	// OnState is called, in order, for every state change. It runs under
	// the pusher's lock: it must not block or call back into the pusher.
	OnState func(State)
	Log     *slog.Logger

	Quiet    time.Duration   // upload this long after the last save of a path; default 10s
	MaxWait  time.Duration   // but no later than this after the first unsent save; default 60s
	Timeout  time.Duration   // per remote call; default 60s
	Backoff  []time.Duration // waits before retries; default 5s, 30s, 2m, 10m; then give up
	Remember time.Duration   // how long a pushed path is remembered for undo; default 10m
}

// entry is one path waiting to be uploaded.
type entry struct {
	rel     string
	want    string    // SHA-256 of the content to upload (the last save)
	bases   []string  // what the remote may hold for the upload to go ahead: MD5s, "" = absent
	first   time.Time // first unsent save
	due     time.Time
	attempt int
}

// pushed remembers what this server put into the cloud behind the periodic
// sync's back, so that a delete or rename can take it out again.
type pushed struct {
	rel  string
	sha  string
	md5s []string // what the remote may hold through this server's doing
	when time.Time
}

// unsent is what the remote may still hold for a path whose saves have not
// (all) been uploaded: the versions the unsent saves were made on top of.
type unsent struct {
	bases []string
	when  time.Time
}

type removal struct {
	rel  string
	md5s []string
}

// Pusher is the upload queue and its single worker.
type Pusher struct {
	opt Options

	mu       sync.Mutex
	dirty    map[string]*entry // by key()
	recent   map[string]pushed
	behind   map[string]unsent // paths whose last upload did not end in Done
	checked  bool              // the remote's root was listed successfully
	status   map[string]State
	statusAt map[string]time.Time
	removals []removal
	cur      *entry // being uploaded right now
	curStop  context.CancelFunc
	curDone  chan struct{}
	dropped  bool // the upload in flight was cancelled by suspend

	wake   chan struct{}
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
}

// key identifies a path whatever Unicode normalization it was spelled in.
func key(rel string) string { return norm.NFC.String(rel) }

func md5Of(b []byte) string {
	s := md5.Sum(b)
	return hex.EncodeToString(s[:])
}

func shaOf(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// New starts a pusher.
func New(opt Options) *Pusher {
	if opt.Quiet == 0 {
		opt.Quiet = 10 * time.Second
	}
	if opt.MaxWait == 0 {
		opt.MaxWait = 60 * time.Second
	}
	if opt.Timeout == 0 {
		opt.Timeout = 60 * time.Second
	}
	if opt.Backoff == nil {
		opt.Backoff = []time.Duration{5 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute}
	}
	if opt.Remember == 0 {
		opt.Remember = 10 * time.Minute
	}
	if opt.Log == nil {
		opt.Log = slog.Default()
	}
	p := &Pusher{
		opt: opt, dirty: map[string]*entry{}, recent: map[string]pushed{}, behind: map[string]unsent{}, status: map[string]State{}, statusAt: map[string]time.Time{},
		wake: make(chan struct{}, 1), done: make(chan struct{}),
	}
	p.ctx, p.cancel = context.WithCancel(context.Background())
	go p.loop()
	return p
}

// Close stops the worker and kills an upload in flight. What was queued is
// dropped; the periodic sync carries it.
func (p *Pusher) Close() {
	p.cancel()
	<-p.done
}

func (p *Pusher) kick() {
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

// setState records and announces a state. Caller holds p.mu.
func (p *Pusher) setState(rel, version, state string) {
	st := State{Path: rel, Version: version, State: state}
	p.status[key(rel)] = st
	p.statusAt[key(rel)] = time.Now()
	if p.opt.OnState != nil {
		p.opt.OnState(st)
	}
}

// StateOf returns the last known state of a path, if any.
func (p *Pusher) StateOf(rel string) (State, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	st, ok := p.status[key(rel)]
	return st, ok
}

// Saved queues rel after a successful save that produced version (SHA-256).
// baseMD5 is the MD5 of the content the save replaced ("" for a new file);
// baseKnown is false when the caller could not establish it, in which case
// nothing is uploaded unless the remote already holds the new content.
func (p *Pusher) Saved(rel, version, baseMD5 string, baseKnown bool) {
	if p.opt.Excluded != nil && p.opt.Excluded(rel) {
		return
	}
	now := time.Now()
	p.mu.Lock()
	k := key(rel)
	e := p.dirty[k]
	if e == nil {
		// The upload may go ahead if the remote holds what this batch's
		// first save replaced, or what an earlier save of this note that
		// never reached the cloud replaced: either way the remote copy is
		// an ancestor of this content and nobody changed it there.
		e = &entry{rel: rel, first: now}
		if baseKnown {
			e.bases = []string{baseMD5}
		}
		if u, ok := p.behind[k]; ok {
			e.bases = union(e.bases, u.bases)
		}
		p.dirty[k] = e
	}
	e.rel, e.want = rel, version
	due := now.Add(p.opt.Quiet)
	if limit := e.first.Add(p.opt.MaxWait); due.After(limit) {
		due = limit
	}
	// An entry waiting to be retried keeps its place in the backoff: more
	// saves must not turn a failing remote into an attempt per save.
	if e.attempt == 0 || due.After(e.due) {
		e.due = due
	}
	p.setState(rel, version, Pending)
	p.mu.Unlock()
	p.kick()
}

func union(a, b []string) []string {
	for _, x := range b {
		if !slices.Contains(a, x) {
			a = append(a, x)
		}
	}
	return a
}

// under reports whether k is prefix itself or lies inside the folder prefix.
func under(k, prefix string) bool {
	return k == prefix || strings.HasPrefix(k, prefix+"/")
}

// Suspended is what Suspend took out of the queue.
type Suspended struct {
	p       *Pusher
	prefix  string
	entries []*entry
	recent  []pushed
	behind  []held
}

type held struct {
	key string
	u   unsent
}

// Suspend is called before a file or folder is deleted or renamed. It
// takes every queued upload at or under rel out of the queue and stops an
// upload in flight, waiting (bounded) for rclone to exit, so that nothing
// is uploaded for a path that is about to go away. The caller then performs
// the operation and calls exactly one of Gone, Moved or Restore.
func (p *Pusher) Suspend(rel string) *Suspended {
	s := &Suspended{p: p, prefix: key(rel)}
	p.mu.Lock()
	for k, e := range p.dirty {
		if under(k, s.prefix) {
			s.entries = append(s.entries, e)
			delete(p.dirty, k)
		}
	}
	var wait chan struct{}
	var flying *entry
	if p.cur != nil && under(key(p.cur.rel), s.prefix) {
		p.dropped = true
		p.curStop()
		wait, flying = p.curDone, p.cur
	}
	p.mu.Unlock()
	if wait != nil {
		select {
		case <-wait:
			// The worker is done with the entry; it is ours now.
			s.entries = append(s.entries, flying)
		case <-time.After(5 * time.Second):
			// Still in the worker's hands: leave it there. The upload is
			// lost (the periodic sync carries the note); if it arrives
			// after all, it is not known to Gone or Moved.
			p.opt.Log.Warn("push: upload in flight did not stop in time", "path", rel)
			p.mu.Lock()
			if p.cur == flying {
				p.dropped = false // nobody took it: the worker settles it
			}
			p.mu.Unlock()
		}
	}
	// Read after the upload has stopped: it records what it may have sent.
	p.mu.Lock()
	cutoff := time.Now().Add(-p.opt.Remember)
	for k, r := range p.recent {
		if under(k, s.prefix) {
			if r.when.After(cutoff) {
				s.recent = append(s.recent, r)
			}
			delete(p.recent, k)
		}
	}
	for k, u := range p.behind {
		if under(k, s.prefix) {
			s.behind = append(s.behind, held{k, u})
			delete(p.behind, k)
		}
	}
	p.mu.Unlock()
	return s
}

// Restore puts everything back: the operation did not happen.
func (s *Suspended) Restore() {
	p := s.p
	p.mu.Lock()
	for _, e := range s.entries {
		// Due as it was: a refused delete must not postpone an upload,
		// and an upload it interrupted starts again at once.
		k := key(e.rel)
		if newer := p.dirty[k]; newer != nil {
			newer.bases = union(newer.bases, e.bases)
			if e.first.Before(newer.first) {
				newer.first = e.first
			}
		} else {
			p.dirty[k] = e
		}
	}
	for _, r := range s.recent {
		if _, ok := p.recent[key(r.rel)]; !ok {
			p.recent[key(r.rel)] = r
		}
	}
	for _, h := range s.behind {
		if _, ok := p.behind[h.key]; !ok {
			p.behind[h.key] = h.u
		}
	}
	p.mu.Unlock()
	p.kick()
}

// Gone is called after the file or folder was deleted here. Copies this
// server itself pushed recently are taken out of the cloud again (on the
// condition checked in remove); nothing else is touched there.
func (s *Suspended) Gone() {
	p := s.p
	p.mu.Lock()
	p.forgetUnder(s.prefix)
	for _, r := range s.recent {
		p.removals = append(p.removals, removal{rel: r.rel, md5s: r.md5s})
	}
	p.mu.Unlock()
	p.kick()
}

// forgetUnder drops everything queued or known about paths at or under
// prefix, including saves that slipped in while the path was suspended:
// the path no longer exists. Caller holds p.mu.
func (p *Pusher) forgetUnder(prefix string) {
	for k := range p.dirty {
		if under(k, prefix) {
			delete(p.dirty, k)
		}
	}
	for k := range p.behind {
		if under(k, prefix) {
			delete(p.behind, k)
		}
	}
	for k, st := range p.status {
		if under(k, prefix) {
			p.clearState(st.Path)
		}
	}
}

// clearState withdraws what was said about a path. Caller holds p.mu.
func (p *Pusher) clearState(rel string) {
	if _, ok := p.status[key(rel)]; !ok {
		return
	}
	delete(p.status, key(rel))
	delete(p.statusAt, key(rel))
	if p.opt.OnState != nil {
		p.opt.OnState(State{Path: rel})
	}
}

// Moved is called after rel was renamed to `to` (a file or a folder).
// The old copies this server pushed are removed like in Gone, and what was
// queued or pushed under the old name is queued under the new one, as a
// file the remote must not have yet.
func (s *Suspended) Moved(to string) {
	p := s.p
	now := time.Now()
	type move struct{ rel, sha string }
	var moves []move
	seen := map[string]bool{}
	// Queued content is newer than pushed content, and of two queued
	// entries for one path (a save made during an upload) the first is
	// the newer: Suspend lists the queue before the upload it stopped.
	for _, e := range s.entries {
		if !seen[key(e.rel)] {
			moves, seen[key(e.rel)] = append(moves, move{e.rel, e.want}), true
		}
	}
	for _, r := range s.recent {
		if !seen[key(r.rel)] {
			moves = append(moves, move{r.rel, r.sha})
		}
	}
	p.mu.Lock()
	p.forgetUnder(s.prefix)
	for _, r := range s.recent {
		p.removals = append(p.removals, removal{rel: r.rel, md5s: r.md5s})
	}
	for _, m := range moves {
		// The upload reads the file through the vault, which finds it in
		// whatever Unicode form it is stored and reports that spelling.
		dst := to + strings.TrimPrefix(key(m.rel), s.prefix)
		if p.opt.Excluded != nil && p.opt.Excluded(dst) {
			continue
		}
		p.dirty[key(dst)] = &entry{rel: dst, want: m.sha, bases: []string{""}, first: now, due: now.Add(p.opt.Quiet)}
		p.setState(dst, m.sha, Pending)
	}
	p.mu.Unlock()
	p.kick()
}

// --- worker ----------------------------------------------------------------

func (p *Pusher) loop() {
	defer close(p.done)
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	for {
		wait := p.step()
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		timer.Reset(wait)
		select {
		case <-p.ctx.Done():
			return
		case <-p.wake:
		case <-timer.C:
		}
	}
}

// step does all the work that is due and returns how long to sleep.
func (p *Pusher) step() time.Duration {
	for p.ctx.Err() == nil {
		p.mu.Lock()
		cutoff := time.Now().Add(-p.opt.Remember)
		for k, r := range p.recent {
			if r.when.Before(cutoff) {
				delete(p.recent, k)
			}
		}
		for k, u := range p.behind {
			if u.when.Before(cutoff) {
				delete(p.behind, k)
			}
		}
		for k, at := range p.statusAt {
			// A settled answer is kept for a day; after that the periodic
			// sync is the only truth about the cloud.
			if st := p.status[k]; st.State != Pending && time.Since(at) > stateTTL {
				p.clearState(st.Path)
			}
		}
		if len(p.removals) > 0 {
			r := p.removals[0]
			p.removals = p.removals[1:]
			p.mu.Unlock()
			p.remove(r)
			continue
		}
		now := time.Now()
		var next *entry
		for _, e := range p.dirty {
			if next == nil || e.due.Before(next.due) {
				next = e
			}
		}
		if next == nil {
			p.mu.Unlock()
			return time.Minute
		}
		if wait := next.due.Sub(now); wait > 0 {
			p.mu.Unlock()
			return wait
		}
		delete(p.dirty, key(next.rel))
		ctx, stop := context.WithCancel(p.ctx)
		p.cur, p.curStop, p.curDone, p.dropped = next, stop, make(chan struct{}), false
		p.mu.Unlock()

		state, err := p.upload(ctx, next)

		p.mu.Lock()
		stop()
		dropped := p.dropped
		p.cur, p.curStop = nil, nil
		close(p.curDone)
		k := key(next.rel)
		switch {
		case dropped || p.ctx.Err() != nil:
			// Cancelled by Suspend or Close: whoever cancelled decides
			// what happens to the entry.
		case err != nil:
			p.retry(next, err)
		default:
			if state != "" {
				p.opt.Log.Info("push", "path", next.rel, "state", state)
			}
			newer := p.dirty[k]
			if state == Done {
				delete(p.behind, k)
			} else {
				// Not uploaded: the remote still holds what it held, so
				// a later save of this note is checked against that too.
				p.behind[k] = unsent{bases: next.bases, when: time.Now()}
				if newer != nil {
					newer.bases = union(newer.bases, next.bases)
				}
			}
			switch {
			case newer != nil: // saved again meanwhile: that save's state stands
			case state == "":
				// The file is gone or unreadable: nothing to say about it.
				if st, ok := p.status[k]; ok && st.Version == next.want {
					p.clearState(next.rel)
				}
			default:
				p.setState(next.rel, next.want, state)
			}
		}
		p.mu.Unlock()
	}
	return time.Minute
}

// retry re-queues a failed upload or gives up. Caller holds p.mu.
func (p *Pusher) retry(e *entry, err error) {
	k := key(e.rel)
	p.behind[k] = unsent{bases: e.bases, when: time.Now()}
	if newer := p.dirty[k]; newer != nil {
		// Saved again while the upload was failing: the newer content
		// goes, against what the remote was last known to hold.
		newer.bases, newer.first = union(newer.bases, e.bases), e.first
		p.opt.Log.Warn("push failed, superseded by a newer save", "path", e.rel, "err", err)
		return
	}
	if e.attempt >= len(p.opt.Backoff) {
		p.opt.Log.Error("push failed, giving up; left to the periodic sync", "path", e.rel, "attempts", e.attempt+1, "err", err)
		p.setState(e.rel, e.want, Failed)
		return
	}
	wait := p.opt.Backoff[e.attempt]
	e.attempt++
	e.due = time.Now().Add(wait)
	p.dirty[k] = e
	p.opt.Log.Warn("push failed, will retry", "path", e.rel, "attempt", e.attempt, "in", wait, "err", err)
}

// upload sends one file if both sides are still what the save left them.
// It returns the resulting state ("" when the entry is simply dropped) or
// an error worth retrying.
func (p *Pusher) upload(ctx context.Context, e *entry) (string, error) {
	// The bytes that go up are bytes this server read and verified, never
	// "whatever is on disk": an in-place writer may be half-way through.
	rel, content, err := p.opt.Read(e.rel)
	if err != nil {
		p.opt.Log.Info("push skipped: file no longer readable", "path", e.rel, "err", err)
		return "", nil
	}
	if shaOf(content) != e.want {
		p.opt.Log.Info("push skipped: changed on disk since the save", "path", e.rel)
		return Deferred, nil
	}
	sum := md5Of(content)
	if err := p.checkRoot(ctx); err != nil {
		return "", err
	}

	sctx, cancel := context.WithTimeout(ctx, p.opt.Timeout)
	remote, err := p.opt.Remote.Stat(sctx, rel)
	cancel()
	if err != nil {
		return "", err
	}
	switch {
	case remote.Unknown:
		p.opt.Log.Warn("push deferred: the remote name is ambiguous or has no hash", "path", e.rel)
		return Deferred, nil
	case remote.Exists && remote.MD5 == sum:
		// Already there: the periodic sync was faster, or this is a retry
		// after an upload that did arrive (which was remembered then).
		// Not remembered here: it may not be this server's upload, and
		// only those are ever removed again.
		return Done, nil
	case len(e.bases) == 0:
		p.opt.Log.Warn("push deferred: the replaced version is unknown", "path", e.rel)
		return Deferred, nil
	case (remote.Exists && !slices.Contains(e.bases, remote.MD5)) || (!remote.Exists && !slices.Contains(e.bases, "")):
		// The cloud holds something this save was not based on: somebody
		// else's edit, not yet brought here. Overwriting it would hide a
		// conflict the periodic sync is able to see.
		p.opt.Log.Warn("push deferred: the remote copy is not the version the save replaced", "path", e.rel)
		return Deferred, nil
	}

	// Recorded before the upload, next to what was recorded before: if the
	// upload is cut short it may or may not have arrived, and a delete
	// must be able to take out whichever of the two the remote holds.
	p.remember(rel, e.want, sum, false)
	uctx, cancel := context.WithTimeout(ctx, p.opt.Timeout)
	err = p.opt.Remote.Put(uctx, rel, content)
	cancel()
	if err != nil {
		// It may have arrived all the same (a timeout after the remote
		// accepted it): then the remote holds this content, and a later
		// save made on top of it must not be taken for a foreign change.
		e.bases = union(e.bases, []string{sum})
		return "", err
	}
	p.remember(rel, e.want, sum, true)
	return Done, nil
}

// checkRoot makes sure, once, that the configured remote exists. A wrong
// remote name must not look like "every note is absent": new notes would
// then be uploaded into a folder rclone creates on the spot.
func (p *Pusher) checkRoot(ctx context.Context) error {
	p.mu.Lock()
	ok := p.checked
	p.mu.Unlock()
	if ok {
		return nil
	}
	cctx, cancel := context.WithTimeout(ctx, p.opt.Timeout)
	defer cancel()
	if err := p.opt.Remote.Check(cctx); err != nil {
		return fmt.Errorf("the remote cannot be listed: %w", err)
	}
	p.mu.Lock()
	p.checked = true
	p.mu.Unlock()
	return nil
}

// remember records that the remote may hold content sum at rel through
// this server's doing; with only, that it holds nothing else of ours.
func (p *Pusher) remember(rel, sha, sum string, only bool) {
	p.mu.Lock()
	k := key(rel)
	r := pushed{rel: rel, sha: sha, md5s: []string{sum}, when: time.Now()}
	if old, ok := p.recent[k]; ok && !only {
		r.md5s = union(r.md5s, old.md5s)
	}
	p.recent[k] = r
	p.mu.Unlock()
}

// remove takes this server's own recent upload out of the cloud after the
// note was deleted or renamed here. Without it the periodic sync would find
// "deleted here, changed there" and bring the note back. It only ever
// removes the exact content this server uploaded; a failure is logged and
// left to the periodic sync.
func (p *Pusher) remove(r removal) {
	ctx, cancel := context.WithTimeout(p.ctx, p.opt.Timeout)
	defer cancel()
	st, err := p.opt.Remote.Stat(ctx, r.rel)
	switch {
	case err != nil:
		p.opt.Log.Warn("push: could not check the remote copy of a removed note", "path", r.rel, "err", err)
		return
	case !st.Exists:
		return
	case st.Unknown || !slices.Contains(r.md5s, st.MD5):
		p.opt.Log.Info("push: remote copy of a removed note left alone, it is not what was pushed", "path", r.rel)
		return
	}
	if err := p.opt.Remote.Delete(ctx, r.rel); err != nil {
		p.opt.Log.Warn("push: could not remove the remote copy of a removed note", "path", r.rel, "err", err)
		return
	}
	p.opt.Log.Info("push: removed the remote copy of a removed note", "path", r.rel)
}
