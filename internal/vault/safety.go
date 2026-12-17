package vault

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// Reasons a file ends up in the safety store.
const (
	reasonReplaced   = "replaced"   // the version an accepted save replaced
	reasonDeleted    = "deleted"    // a file removed by an accepted delete
	reasonRolledBack = "rolledback" // our own content from a save that was rolled back
	reasonSuperseded = "superseded" // a file moved aside by a rejected delete whose name was then taken
	reasonExposed    = "exposed"    // the foreign version that was on disk when a save was rolled back
	reasonOrphan     = "orphan"     // a temp file found at startup after a crash
	reasonLate       = "late"       // any of the above that changed after it was displaced
)

const idTimeLayout = "20060102T150405.000000000Z"

// LateConflict reports content that left the vault without the usual
// up-front conflict check: either it was written into a file after that file
// had already been replaced, or it was pushed aside during a rollback. The
// content is preserved in the safety store under SafetyID.
type LateConflict struct {
	Path     string `json:"path"`
	SafetyID string `json:"safetyId"`
	Reason   string `json:"reason"`
}

// safety is a directory outside the vault, on the same filesystem, that
// receives every inode our writes push out of the vault. Nothing we displace
// is unlinked directly: it is moved here, re-hashed a few times to catch
// writers that still had it open, and removed after a retention period.
//
// "Moved" is a rename where the kernel allows one. Where the store is in
// another mount point than the vault it is a copy; see copy.go.
type safety struct {
	v       *Vault
	dir     string
	fd      int
	mu      sync.Mutex
	journal *os.File
	stop    chan struct{}
	wg      sync.WaitGroup
}

func openSafety(v *Vault, dir string) (*safety, error) {
	if dir == "" {
		return nil, errors.New("safety directory is not configured")
	}
	absRoot, _ := filepath.Abs(v.root)
	absDir, _ := filepath.Abs(dir)
	if absDir == absRoot || strings.HasPrefix(absDir+"/", absRoot+"/") {
		return nil, fmt.Errorf("safety directory %q must be outside the vault", dir)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	var a, b unix.Stat_t
	if err := errors.Join(unix.Fstat(fd, &a), unix.Fstat(v.rootFd, &b)); err != nil {
		unix.Close(fd)
		return nil, err
	}
	if a.Dev != b.Dev {
		unix.Close(fd)
		return nil, fmt.Errorf("safety directory %q is on a different filesystem than the vault; files cannot be moved atomically", dir)
	}
	if err := probeExchange(fd); err != nil {
		unix.Close(fd)
		return nil, fmt.Errorf("filesystem does not support atomic exchange (renameat2 RENAME_EXCHANGE): %w", err)
	}
	j, err := os.OpenFile(filepath.Join(dir, "journal.jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		unix.Close(fd)
		return nil, err
	}
	s := &safety{v: v, dir: dir, fd: fd, journal: j, stop: make(chan struct{})}
	s.cleanIncoming()
	s.wg.Add(1)
	go s.janitor()
	return s, nil
}

func probeExchange(fd int) error {
	a, b := ".probe-a-"+randHex(6), ".probe-b-"+randHex(6)
	defer unix.Unlinkat(fd, a, 0)
	defer unix.Unlinkat(fd, b, 0)
	for _, n := range []string{a, b} {
		f, err := unix.Openat(fd, n, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC, 0o600)
		if err != nil {
			return err
		}
		unix.Close(f)
	}
	return unix.Renameat2(fd, a, fd, b, unix.RENAME_EXCHANGE)
}

func randHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func (s *safety) close() {
	if s == nil {
		return
	}
	close(s.stop)
	s.wg.Wait()
	s.journal.Close()
	unix.Close(s.fd)
}

func (s *safety) log(id, path, reason, hash string) {
	line, _ := json.Marshal(map[string]string{
		"id": id, "time": time.Now().UTC().Format(time.RFC3339Nano), "path": path, "reason": reason, "hash": hash,
	})
	s.mu.Lock()
	s.journal.Write(append(line, '\n'))
	s.mu.Unlock()
}

// adopt moves srcName out of srcDirFd into the store and schedules the
// re-checks. hash is the content hash observed when it was displaced.
func (s *safety) adopt(srcDirFd int, srcName, reason, path, hash string) (string, error) {
	id := s.newID(reason)
	err := s.v.opt.fs.rename(srcDirFd, srcName, s.fd, id)
	if errors.Is(err, unix.EXDEV) {
		// Another mount point: copy, and watch the inode that stays behind.
		held, err := s.copyAdopt(srcDirFd, srcName, id, path, reason, hash)
		if err != nil {
			return "", err
		}
		s.wg.Add(1)
		go s.watch(held, id, path, hash)
		return id, nil
	}
	if err != nil {
		return "", err
	}
	s.log(id, path, reason, hash)
	s.wg.Add(1)
	go s.recheck(id, path, hash)
	return id, nil
}

func (s *safety) newID(reason string) string {
	return time.Now().UTC().Format(idTimeLayout) + "-" + randHex(4) + "-" + reason
}

// sleep waits for d and reports false if the store is being closed.
func (s *safety) sleep(d time.Duration) bool {
	select {
	case <-s.stop:
		return false
	case <-time.After(d):
		return true
	}
}

// keepExposed hard-links name into the store (or copies it there, across
// a mount boundary), flags it and reports it. The file itself stays where
// it is. Used when a save is rolled back. It reports whether the store now
// holds the file itself, which only a hard link gives: a copy is what the
// file held at this moment, and a writer that is not done with it yet
// goes on writing into the original. Such a file must not be unlinked
// afterwards (Vault.release).
func (s *safety) keepExposed(srcDirFd int, name, path string) (linked bool) {
	id := s.newID(reasonExposed + "-" + reasonLate)
	err := s.v.opt.fs.link(srcDirFd, name, s.fd, id)
	linked = err == nil
	if errors.Is(err, unix.EXDEV) {
		var fd int
		if fd, _, err = openRegularAt(srcDirFd, name); err == nil {
			_, err = copyInto(fd, s.fd, id)
			unix.Close(fd)
		}
	}
	if err != nil {
		id = ""
	}
	why := "a rejected save was visible on disk for a moment; the version that was there is preserved"
	s.log(id, path, reasonLate, why)
	if cb := s.v.opt.OnLateConflict; cb != nil {
		cb(LateConflict{Path: path, SafetyID: id, Reason: why})
	}
	return linked
}

// recheck re-hashes a displaced inode. A writer that opened the file before
// we swapped it out keeps writing to that inode; this is where that shows up.
func (s *safety) recheck(id, path, hash string) {
	defer s.wg.Done()
	for _, d := range s.v.opt.RecheckDelays {
		if !s.sleep(d) {
			return
		}
		data, _, _, err := readOnce(s.fd, id, s.v.opt.MaxFileSize)
		if err != nil {
			return // already purged
		}
		if hashOf(data) != hash {
			s.markLate(id, path, "written after it was displaced")
			return
		}
	}
}

// markLate keeps the file for the full retention period and reports it.
func (s *safety) markLate(id, path, why string) {
	lateID := id + "-" + reasonLate
	if err := unix.Renameat(s.fd, id, s.fd, lateID); err != nil {
		lateID = id
	}
	s.log(lateID, path, reasonLate, why)
	if cb := s.v.opt.OnLateConflict; cb != nil {
		cb(LateConflict{Path: path, SafetyID: lateID, Reason: why})
	}
}

func (s *safety) janitor() {
	defer s.wg.Done()
	every := min(max(s.v.opt.DeleteGrace/2, time.Second), 10*time.Minute)
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		s.purge()
		select {
		case <-s.stop:
			return
		case <-t.C:
		}
	}
}

func (s *safety) purge() {
	names, err := namesAt(s.fd)
	if err != nil {
		return
	}
	now := time.Now()
	for _, n := range names {
		if len(n) < len(idTimeLayout) {
			continue
		}
		at, err := time.Parse(idTimeLayout, n[:len(idTimeLayout)])
		if err != nil {
			continue
		}
		keep := s.v.opt.Retention
		if strings.HasSuffix(n, "-"+reasonDeleted) {
			keep = s.v.opt.DeleteGrace
		}
		if now.Sub(at) > keep {
			if err := unix.Unlinkat(s.fd, n, 0); errors.Is(err, unix.EISDIR) {
				s.removeTree(n) // a deleted folder
			}
		}
	}
}

// adoptOrphans moves temp files left by a crash into the safety store. They
// are never deleted blindly: after a crash between the exchange and the
// rollback such a file can hold somebody's version of a note.
func (v *Vault) adoptOrphans() error {
	fd, err := unix.Dup(v.rootFd)
	if err != nil {
		return err
	}
	return v.orphansIn(fd, nil)
}

func (v *Vault) orphansIn(dirFd int, prefix []string) error {
	defer unix.Close(dirFd)
	names, err := namesAt(dirFd)
	if err != nil {
		return err
	}
	for _, n := range names {
		rel := strings.Join(append(append([]string{}, prefix...), n), "/")
		if isOwnTemp(n) {
			var st unix.Stat_t
			err := unix.Fstatat(dirFd, n, &st, unix.AT_SYMLINK_NOFOLLOW)
			if err == nil && st.Mode&unix.S_IFMT == unix.S_IFDIR {
				// A folder set aside by a delete that did not finish.
				if err = v.safety.renameDir(dirFd, n, rel); errors.Is(err, unix.EXDEV) {
					var left error
					if left, err = v.safety.copyDir(dirFd, n, rel); err == nil {
						err = left
					}
				}
			} else if err == nil {
				var data []byte
				if data, _, _, err = readOnce(dirFd, n, v.opt.MaxFileSize); err == nil {
					_, err = v.safety.adopt(dirFd, n, reasonOrphan, rel, hashOf(data))
				}
			}
			if err != nil {
				return fmt.Errorf("orphaned temp file %q: %w", rel, err)
			}
			continue
		}
		if strings.HasPrefix(n, ".") {
			continue
		}
		var st unix.Stat_t
		if unix.Fstatat(dirFd, n, &st, unix.AT_SYMLINK_NOFOLLOW) != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR {
			continue
		}
		if sub, err := openDirAt(dirFd, n); err == nil {
			if err := v.orphansIn(sub, append(append([]string{}, prefix...), n)); err != nil {
				return err
			}
		}
	}
	return nil
}
