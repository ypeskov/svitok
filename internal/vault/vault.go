// Package vault is the only code that touches the vault on disk.
//
// The disk is the source of truth: nothing here caches note content. Every
// path coming from a client is resolved component by component with
// openat2(RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS), so it cannot leave the vault
// root or pass through a symlink, and all mutations are done with *at
// syscalls relative to the resolved directory descriptor.
package vault

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
	"golang.org/x/text/unicode/norm"
)

const resolveFlags = unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS

// Version identifies one state of a file. Hash is authoritative; MtimeNs and
// Size are informational only (Obsidian Sync sets mtime from its server, so
// it can move backwards).
type Version struct {
	Hash    string `json:"hash"`
	MtimeNs int64  `json:"mtimeNs"`
	Size    int64  `json:"size"`
}

// File is a file read from disk.
type File struct {
	Path     string // path relative to the root, in its on-disk byte form
	Content  []byte
	Version  Version
	Mode     uint32 // permission bits
	Unstable bool   // the file kept changing while it was read

	sig sig // identity of the inode this was read from
}

// sig identifies a file state cheaply: any write or rename changes ctime.
type sig struct {
	ino                uint64
	size, mtime, ctime int64
}

func sigOf(st unix.Stat_t) sig {
	return sig{ino: st.Ino, size: st.Size, mtime: st.Mtim.Nano(), ctime: st.Ctim.Nano()}
}

// Entry is one item of a directory listing.
type Entry struct {
	Path    string `json:"path"`
	Dir     bool   `json:"dir"`
	Size    int64  `json:"size"`
	MtimeNs int64  `json:"mtimeNs"`
}

// Options configure a Vault.
type Options struct {
	Root      string   // vault root directory
	SafetyDir string   // directory outside the vault, on the same filesystem
	Excluded  []string // excluded paths; nil means DefaultExcluded

	MaxFileSize   int64           // largest file Read returns; default 32 MiB
	HotWindow     time.Duration   // a file changed this recently is re-read; default 30ms
	Retention     time.Duration   // how long displaced versions are kept; default 7 days
	DeleteGrace   time.Duration   // how long deleted files are kept; default 60s
	RecheckDelays []time.Duration // when displaced inodes are re-hashed; default 1s, 5s, 30s

	// OnLateConflict is called when content was displaced from the vault
	// without having been checked in time (see DESIGN.md). May be nil.
	OnLateConflict func(LateConflict)

	// OnWarning is called when an operation went through but its
	// follow-up did not, for example when the version a save replaced
	// could not be moved to the safety store and stays next to the note
	// until the next start. May be nil.
	OnWarning func(path string, err error)

	// fs replaces the system calls that move files out of the vault.
	// Only tests set it, to stand in for a mount boundary.
	fs fsOps
}

// fsOps are the system calls that cross from the vault into the safety
// store. Between two mount points they fail with EXDEV, even on one
// filesystem.
type fsOps struct {
	rename func(srcDirFd int, src string, dstDirFd int, dst string) error
	link   func(srcDirFd int, src string, dstDirFd int, dst string) error
	unlink func(dirFd int, name string) error
}

// Vault gives safe, versioned access to one vault directory.
type Vault struct {
	root   string
	rootFd int
	policy Policy
	opt    Options
	safety *safety
	locks  [256]sync.Mutex

	// Test hooks: called inside replace() right before and right after the
	// atomic exchange, to place another writer exactly in those gaps.
	hookBeforeRecheck  func()
	hookBeforeExchange func()
	hookAfterExchange  func()
	// hookAfterTreeCopy is called when a folder has been copied to the
	// safety store and is about to be removed from the vault.
	hookAfterTreeCopy func()
	// replaceOverride swaps in a different write strategy. Only tests set
	// it, to prove that the acceptance test detects a broken one.
	replaceOverride func(l *location, cur *File, content []byte) (*File, error)
	// skipVersionCheck makes Save ignore the base version. Tests only.
	skipVersionCheck bool
}

// Open opens the vault and its safety store and verifies that the filesystem
// supports what the write path needs.
func Open(opt Options) (*Vault, error) {
	if opt.MaxFileSize == 0 {
		opt.MaxFileSize = 32 << 20
	}
	if opt.HotWindow == 0 {
		opt.HotWindow = 30 * time.Millisecond
	}
	if opt.Retention == 0 {
		opt.Retention = 7 * 24 * time.Hour
	}
	if opt.DeleteGrace == 0 {
		opt.DeleteGrace = 60 * time.Second
	}
	if opt.RecheckDelays == nil {
		opt.RecheckDelays = []time.Duration{time.Second, 5 * time.Second, 30 * time.Second}
	}
	if opt.Excluded == nil {
		opt.Excluded = DefaultExcluded
	}
	if opt.fs.rename == nil {
		opt.fs.rename = unix.Renameat
	}
	if opt.fs.link == nil {
		opt.fs.link = func(srcDirFd int, src string, dstDirFd int, dst string) error {
			return unix.Linkat(srcDirFd, src, dstDirFd, dst, 0)
		}
	}
	if opt.fs.unlink == nil {
		opt.fs.unlink = func(dirFd int, name string) error { return unix.Unlinkat(dirFd, name, 0) }
	}
	rootFd, err := unix.Open(opt.Root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open vault root %q: %w", opt.Root, err)
	}
	v := &Vault{root: opt.Root, rootFd: rootFd, policy: NewPolicy(opt.Excluded), opt: opt}
	if v.safety, err = openSafety(v, opt.SafetyDir); err != nil {
		unix.Close(rootFd)
		return nil, err
	}
	if err := v.adoptOrphans(); err != nil {
		v.Close()
		return nil, err
	}
	return v, nil
}

// Close releases the vault. Pending re-checks are abandoned.
func (v *Vault) Close() {
	v.safety.close()
	unix.Close(v.rootFd)
}

// Root returns the vault root directory.
func (v *Vault) Root() string { return v.root }

// Policy returns the path policy in force.
func (v *Vault) Policy() Policy { return v.policy }

func hashOf(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// lock serialises this process's own operations on one name.
func (v *Vault) lock(keys ...string) func() {
	idx := make([]int, 0, len(keys))
	seen := map[int]bool{}
	for _, k := range keys {
		h := fnv.New32a()
		h.Write([]byte(NameKey(k)))
		i := int(h.Sum32() % uint32(len(v.locks)))
		if !seen[i] {
			seen[i] = true
			idx = append(idx, i)
		}
	}
	sort.Ints(idx)
	for _, i := range idx {
		v.locks[i].Lock()
	}
	return func() {
		for j := len(idx) - 1; j >= 0; j-- {
			v.locks[idx[j]].Unlock()
		}
	}
}

// location is a resolved path: an open descriptor of the parent directory
// and the final name inside it.
type location struct {
	dirFd  int
	name   string // on-disk name if the file exists, otherwise the NFC name to create
	rel    string // full relative path using on-disk names
	exists bool
}

func (l *location) close() {
	if l.dirFd >= 0 {
		unix.Close(l.dirFd)
		l.dirFd = -1
	}
}

func mapErr(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, unix.ENOENT), errors.Is(err, unix.ENOTDIR):
		return ErrNotFound
	case errors.Is(err, unix.ELOOP), errors.Is(err, unix.EXDEV):
		// A symlink or an attempt to leave the root: never follow.
		return ErrInvalidPath
	case errors.Is(err, unix.ENAMETOOLONG):
		return ErrInvalidPath
	}
	return err
}

func openDirAt(dirFd int, name string) (int, error) {
	how := unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: resolveFlags}
	fd, err := unix.Openat2(dirFd, name, &how)
	return fd, mapErr(err)
}

func openFileAt(dirFd int, name string) (int, error) {
	how := unix.OpenHow{Flags: unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NONBLOCK, Resolve: resolveFlags}
	fd, err := unix.Openat2(dirFd, name, &how)
	return fd, mapErr(err)
}

func namesAt(dirFd int) ([]string, error) {
	fd, err := openDirAt(dirFd, ".")
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), "dir")
	defer f.Close()
	return f.Readdirnames(-1)
}

// lookup finds the on-disk spelling of name inside dirFd. A name is found
// whichever Unicode normalization form it was stored in.
func lookup(dirFd int, name string) (string, bool, error) {
	var st unix.Stat_t
	err := unix.Fstatat(dirFd, name, &st, unix.AT_SYMLINK_NOFOLLOW)
	if err == nil {
		return name, true, nil
	}
	if !errors.Is(err, unix.ENOENT) {
		return "", false, mapErr(err)
	}
	names, err := namesAt(dirFd)
	if err != nil {
		return "", false, err
	}
	want := norm.NFC.String(name)
	var found []string
	for _, n := range names {
		if norm.NFC.String(n) == want {
			found = append(found, n)
		}
	}
	switch len(found) {
	case 0:
		return "", false, nil
	case 1:
		return found[0], true, nil
	}
	return "", false, ErrAmbiguous
}

// locate resolves a client path. The caller must close the result.
func (v *Vault) locate(rel string) (*location, error) {
	comps, err := split(rel)
	if err != nil {
		return nil, err
	}
	if v.policy.Excluded(comps) {
		return nil, ErrExcluded
	}
	cur, err := unix.Dup(v.rootFd)
	if err != nil {
		return nil, err
	}
	unix.CloseOnExec(cur)
	disk := make([]string, 0, len(comps))
	for _, c := range comps[:len(comps)-1] {
		actual, ok, err := lookup(cur, c)
		if err == nil && !ok {
			err = ErrNotFound
		}
		var next int
		if err == nil {
			next, err = openDirAt(cur, actual)
		}
		unix.Close(cur)
		if err != nil {
			return nil, err
		}
		cur = next
		disk = append(disk, actual)
	}
	last := comps[len(comps)-1]
	actual, ok, err := lookup(cur, last)
	if err != nil {
		unix.Close(cur)
		return nil, err
	}
	if !ok {
		actual = norm.NFC.String(last) // files we create are NFC
	}
	disk = append(disk, actual)
	// The on-disk spelling may differ from what the client sent; check it too.
	if v.policy.Excluded(disk) {
		unix.Close(cur)
		return nil, ErrExcluded
	}
	return &location{dirFd: cur, name: actual, rel: strings.Join(disk, "/"), exists: ok}, nil
}

// readOnce reads name inside dirFd and reports whether the file held still.
func readOnce(dirFd int, name string, max int64) (data []byte, st unix.Stat_t, stable bool, err error) {
	fd, err := openFileAt(dirFd, name)
	if err != nil {
		return nil, st, false, err
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	if err = unix.Fstat(fd, &st); err != nil {
		return nil, st, false, err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil, st, false, ErrNotRegular
	}
	if st.Size > max {
		return nil, st, false, ErrTooLarge
	}
	data, err = io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return nil, st, false, err
	}
	if int64(len(data)) > max {
		return nil, st, false, ErrTooLarge
	}
	var after unix.Stat_t
	if err = unix.Fstat(fd, &after); err != nil {
		return nil, st, false, err
	}
	stable = st.Size == after.Size && st.Mtim == after.Mtim && st.Ctim == after.Ctim && int64(len(data)) == after.Size
	return data, after, stable, nil
}

func fileFrom(rel string, data []byte, st unix.Stat_t, stable bool) *File {
	return &File{
		Path:     rel,
		Content:  data,
		Version:  Version{Hash: hashOf(data), MtimeNs: st.Mtim.Nano(), Size: int64(len(data))},
		Mode:     st.Mode & 0o7777,
		Unstable: !stable,
		sig:      sigOf(st),
	}
}

// readAt reads a located file. With settle, a file that changed within
// HotWindow is re-read a few times: writers that overwrite in place (Obsidian
// Sync, several cron scripts) expose empty or partial content for a moment.
// This narrows that window; it cannot close it, and a partial read is safe
// because a later save against it fails the version check.
func (v *Vault) readAt(l *location, settle bool) (*File, error) {
	var (
		data   []byte
		st     unix.Stat_t
		stable bool
		err    error
	)
	for attempt := 0; ; attempt++ {
		data, st, stable, err = readOnce(l.dirFd, l.name, v.opt.MaxFileSize)
		if err != nil {
			return nil, err
		}
		if !settle || attempt >= 3 {
			break
		}
		// ctime only: it is set by the kernel on every write and rename,
		// whereas mtime is whatever the writer says (Obsidian Sync sets
		// it from its server).
		if stable && time.Since(time.Unix(0, st.Ctim.Nano())) > v.opt.HotWindow {
			break
		}
		time.Sleep(10 * time.Millisecond << attempt)
	}
	return fileFrom(l.rel, data, st, stable), nil
}

// Read returns the current content and version of a file.
func (v *Vault) Read(rel string) (*File, error) {
	l, err := v.locate(rel)
	if err != nil {
		return nil, err
	}
	defer l.close()
	if !l.exists {
		return nil, ErrNotFound
	}
	return v.readAt(l, true)
}

// Stat returns the entry for a path without reading it.
func (v *Vault) Stat(rel string) (*Entry, error) {
	l, err := v.locate(rel)
	if err != nil {
		return nil, err
	}
	defer l.close()
	if !l.exists {
		return nil, ErrNotFound
	}
	var st unix.Stat_t
	if err := unix.Fstatat(l.dirFd, l.name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return nil, mapErr(err)
	}
	return entryFrom(l.rel, st)
}

func entryFrom(rel string, st unix.Stat_t) (*Entry, error) {
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFDIR:
		return &Entry{Path: rel, Dir: true, MtimeNs: st.Mtim.Nano()}, nil
	case unix.S_IFREG:
		return &Entry{Path: rel, Size: st.Size, MtimeNs: st.Mtim.Nano()}, nil
	}
	return nil, ErrNotRegular // symlinks, sockets, devices are not part of the vault
}

// Walk lists every visible file and folder under the root, depth first, in
// on-disk spelling. Symlinks and special files are skipped.
func (v *Vault) Walk(fn func(Entry)) error {
	fd, err := unix.Dup(v.rootFd)
	if err != nil {
		return err
	}
	return v.walk(fd, nil, fn)
}

func (v *Vault) walk(dirFd int, prefix []string, fn func(Entry)) error {
	defer unix.Close(dirFd)
	names, err := namesAt(dirFd)
	if err != nil {
		return err
	}
	sort.Strings(names)
	for _, n := range names {
		if !utf8.ValidString(n) {
			continue
		}
		comps := append(append([]string{}, prefix...), n)
		if v.policy.Excluded(comps) {
			continue
		}
		var st unix.Stat_t
		if err := unix.Fstatat(dirFd, n, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			continue // vanished between readdir and stat
		}
		e, err := entryFrom(strings.Join(comps, "/"), st)
		if err != nil {
			continue
		}
		fn(*e)
		if e.Dir {
			sub, err := openDirAt(dirFd, n)
			if err != nil {
				continue
			}
			if err := v.walk(sub, comps, fn); err != nil {
				return err
			}
		}
	}
	return nil
}
