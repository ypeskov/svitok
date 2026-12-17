// Package watch reports changes made to the vault by anyone, including this
// process. It combines inotify (fast, lossy) with a periodic full rescan
// (slow, complete): events get lost under load and a folder rename arrives
// as a burst that is easier to rescan than to interpret.
//
// The watcher keeps a path → signature map only to tell "changed" from "not
// changed". It never serves content; readers always go to the disk. The
// hashes are also handed out (Known) so that a client holding a copy of the
// vault can tell which files it has to fetch again.
package watch

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"golang.org/x/sys/unix"

	"github.com/ypeskov/svitok/internal/vault"
)

// Event types.
const (
	Created = "created"
	Changed = "changed"
	Deleted = "deleted"
)

// Event is one observed change. Hash is the new content hash (empty for
// deletions and for files too large to hash on every change).
type Event struct {
	Type string `json:"type"`
	Path string `json:"path"`
	Hash string `json:"hash,omitempty"`
}

// hashLimit: larger files are compared by size and timestamps only.
const hashLimit = 4 << 20

type sig struct {
	ino                uint64
	size, mtime, ctime int64
	hash               string
}

// Watcher watches one vault.
type Watcher struct {
	v        *vault.Vault
	emit     func(Event)
	interval time.Duration
	debounce time.Duration

	fs   *fsnotify.Watcher
	mu   sync.Mutex
	st   map[string]sig         // files by on-disk relative path
	dirs map[string]bool        // watched directories (absolute)
	tmr  map[string]*time.Timer // pending per-path checks
	scan *time.Timer            // pending full rescan
	stop chan struct{}
	wg   sync.WaitGroup
}

// New starts watching. emit is called from watcher goroutines, one call at a
// time. interval is the period of the full rescan.
func New(v *vault.Vault, interval time.Duration, emit func(Event)) (*Watcher, error) {
	fs, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, err
	}
	w := &Watcher{
		v: v, emit: emit, interval: interval, debounce: 80 * time.Millisecond, fs: fs,
		st: map[string]sig{}, dirs: map[string]bool{}, tmr: map[string]*time.Timer{}, stop: make(chan struct{}),
	}
	w.rescan(false) // baseline: learn the tree without reporting it
	w.wg.Add(1)
	go w.loop()
	return w, nil
}

// Close stops the watcher.
func (w *Watcher) Close() {
	close(w.stop)
	w.fs.Close()
	w.wg.Wait()
	w.mu.Lock()
	for _, t := range w.tmr {
		t.Stop()
	}
	if w.scan != nil {
		w.scan.Stop()
	}
	w.mu.Unlock()
}

// Known is what the watcher last saw of one file. Hash is empty for a file
// too large to hash on every change.
type Known struct {
	Size    int64
	MtimeNs int64
	Hash    string
}

// Known returns a copy of the watcher's view of every visible file, by
// vault path. It lags the disk by as much as the event stream does: a
// caller must treat a hash from here as a hint that a file may have
// changed, never as the version of a file.
func (w *Watcher) Known() map[string]Known {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := make(map[string]Known, len(w.st))
	for p, s := range w.st {
		out[p] = Known{Size: s.size, MtimeNs: s.mtime, Hash: s.hash}
	}
	return out
}

func (w *Watcher) loop() {
	defer w.wg.Done()
	tick := time.NewTicker(w.interval)
	defer tick.Stop()
	for {
		select {
		case <-w.stop:
			return
		case <-tick.C:
			w.rescan(true)
		case ev, ok := <-w.fs.Events:
			if !ok {
				return
			}
			w.onEvent(ev)
		case err, ok := <-w.fs.Errors:
			if !ok {
				return
			}
			if errors.Is(err, fsnotify.ErrEventOverflow) {
				w.scheduleRescan()
			}
		}
	}
}

func (w *Watcher) rel(abs string) (string, bool) {
	r, err := filepath.Rel(w.v.Root(), abs)
	if err != nil || r == "." || strings.HasPrefix(r, "..") {
		return "", false
	}
	r = filepath.ToSlash(r)
	if w.v.Policy().Excluded(strings.Split(r, "/")) {
		return "", false
	}
	return r, true
}

func (w *Watcher) onEvent(ev fsnotify.Event) {
	rel, ok := w.rel(ev.Name)
	if !ok {
		return
	}
	w.mu.Lock()
	wasDir := w.dirs[ev.Name]
	w.mu.Unlock()
	if fi, err := os.Lstat(ev.Name); (err == nil && fi.IsDir()) || wasDir {
		// A folder appeared, vanished or moved: its content is not
		// described by the events we will get. Rescan.
		w.scheduleRescan()
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if t := w.tmr[rel]; t != nil {
		t.Reset(w.debounce)
		return
	}
	w.tmr[rel] = time.AfterFunc(w.debounce, func() {
		w.mu.Lock()
		delete(w.tmr, rel)
		w.mu.Unlock()
		w.check(rel)
	})
}

func (w *Watcher) scheduleRescan() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.scan != nil {
		w.scan.Reset(2 * w.debounce)
		return
	}
	w.scan = time.AfterFunc(2*w.debounce, func() {
		w.mu.Lock()
		w.scan = nil
		w.mu.Unlock()
		w.rescan(true)
	})
}

// check compares one file with what we knew and reports the difference.
func (w *Watcher) check(rel string) {
	select {
	case <-w.stop:
		return
	default:
	}
	var st unix.Stat_t
	err := unix.Lstat(filepath.Join(w.v.Root(), filepath.FromSlash(rel)), &st)
	w.mu.Lock()
	old, known := w.st[rel]
	w.mu.Unlock()
	if err != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
		if known {
			w.mu.Lock()
			delete(w.st, rel)
			w.mu.Unlock()
			w.emit(Event{Type: Deleted, Path: rel})
		}
		return
	}
	now := sig{ino: st.Ino, size: st.Size, mtime: st.Mtim.Nano(), ctime: st.Ctim.Nano()}
	if known && now.ino == old.ino && now.size == old.size && now.mtime == old.mtime && now.ctime == old.ctime {
		return
	}
	if st.Size <= hashLimit {
		f, err := w.v.Read(rel)
		if err != nil {
			return // vanished or excluded; the next event or rescan settles it
		}
		now.hash = f.Version.Hash
	}
	w.mu.Lock()
	w.st[rel] = now
	w.mu.Unlock()
	switch {
	case !known:
		w.emit(Event{Type: Created, Path: rel, Hash: now.hash})
	case now.hash == "" || now.hash != old.hash:
		w.emit(Event{Type: Changed, Path: rel, Hash: now.hash})
	}
}

// rescan walks the whole vault, (re)establishes directory watches and checks
// every file. With report=false it only records the baseline.
func (w *Watcher) rescan(report bool) {
	seen := map[string]bool{}
	dirs := map[string]bool{w.v.Root(): true}
	var files []string
	w.v.Walk(func(e vault.Entry) {
		if e.Dir {
			dirs[filepath.Join(w.v.Root(), filepath.FromSlash(e.Path))] = true
			return
		}
		seen[e.Path] = true
		files = append(files, e.Path)
	})
	w.mu.Lock()
	// Drop stale watches before adding new ones. An inotify watch follows
	// the inode, so after a folder rename the old path and the new path
	// share one watch; removing the old path last would remove it for both.
	for d := range w.dirs {
		if !dirs[d] {
			w.fs.Remove(d)
			delete(w.dirs, d)
		}
	}
	for d := range dirs {
		if !w.dirs[d] {
			if w.fs.Add(d) == nil {
				w.dirs[d] = true
			}
		}
	}
	var gone []string
	for p := range w.st {
		if !seen[p] {
			gone = append(gone, p)
		}
	}
	w.mu.Unlock()

	if !report {
		real := w.emit
		w.emit = func(Event) {}
		defer func() { w.emit = real }()
	}
	for _, p := range files {
		w.check(p)
	}
	for _, p := range gone {
		w.check(p)
	}
}
