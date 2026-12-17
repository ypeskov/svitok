package auth

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"time"

	"golang.org/x/sys/unix"
)

// Files in the state directory. sessions.json is written only by the
// server; revoked.json only by `vaultd sessions revoke-all` (RevokeAll),
// so neither program overwrites what the other wrote.
const (
	sessionsFile = "sessions.json"
	revokedFile  = "revoked.json"
)

type revocation struct {
	// Before: every session created up to this moment is over.
	Before time.Time `json:"before"`
}

func parseRevocation(data []byte) (time.Time, error) {
	var r revocation
	if err := json.Unmarshal(data, &r); err != nil {
		return time.Time{}, err
	}
	if r.Before.IsZero() {
		return time.Time{}, errors.New("no time in the revocation file")
	}
	return r.Before, nil
}

func readRevocation(path string) (time.Time, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return time.Time{}, err
	}
	return parseRevocation(data)
}

// The command runs as root on a directory that belongs to the service
// user, who could put symbolic links in it, or swap a folder on the way to
// it for one, to make root write, or give away, a file elsewhere. So the
// directory is opened without following any link on the whole path, and
// every file in it is reached through that descriptor, never by name.

// openStateDir opens dir for use with the *at calls. A directory that does
// not exist gives an error satisfying errors.Is(err, os.ErrNotExist).
func openStateDir(dir string) (int, error) {
	fd, err := unix.Openat2(unix.AT_FDCWD, dir, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS,
	})
	switch {
	case err == unix.ENOENT:
		return -1, fmt.Errorf("%s: %w", dir, os.ErrNotExist)
	case err == unix.ELOOP:
		return -1, fmt.Errorf("%s: the path goes through a symbolic link; name the real folder", dir)
	case err != nil:
		return -1, &os.PathError{Op: "open", Path: dir, Err: err}
	}
	return fd, nil
}

// readAt reads a file of the directory dirfd; a link is not followed.
func readAt(dirfd int, name string) ([]byte, error) {
	fd, err := unix.Openat(dirfd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err == unix.ENOENT {
		return nil, os.ErrNotExist
	}
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: name, Err: err}
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", name)
	}
	return io.ReadAll(io.LimitReader(f, 64<<20))
}

// SessionInfo describes a stored session, for `vaultd sessions`.
type SessionInfo struct {
	ID string // the first characters of the stored hash; not the cookie value
	Session
	Ends time.Time // when it ends unless it is used again
}

// ListSessions returns the live sessions kept in stateDir, oldest first,
// reading the files the server keeps there; the server need not run. A
// directory that does not exist holds no sessions.
//
// The server records a use at most once an hour (see extendEvery), so
// LastSeen may be up to an hour older than the last request.
func ListSessions(stateDir string, idle time.Duration, now time.Time) ([]SessionInfo, error) {
	dirfd, err := openStateDir(stateDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer unix.Close(dirfd)
	return listAt(dirfd, stateDir, idle, now)
}

func listAt(dirfd int, stateDir string, idle time.Duration, now time.Time) ([]SessionInfo, error) {
	if idle <= 0 {
		idle = DefaultIdle
	}
	var st state
	data, err := readAt(dirfd, sessionsFile)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return nil, nil
	case err != nil:
		return nil, fmt.Errorf("%s/%s: %w", stateDir, sessionsFile, err)
	}
	if err := json.Unmarshal(data, &st); err != nil {
		return nil, fmt.Errorf("%s/%s: %w", stateDir, sessionsFile, err)
	}
	var before time.Time
	if data, err := readAt(dirfd, revokedFile); err == nil {
		// One that cannot be read ends everything up to when it was
		// written (see Manager.refreshRevocation); listing then shows
		// sessions from after the last good one, which is close enough.
		before, _ = parseRevocation(data)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("%s/%s: %w", stateDir, revokedFile, err)
	}
	var out []SessionInfo
	for k, s := range st.Sessions {
		if s == nil || now.Sub(s.LastSeen) > idle || !s.Created.After(before) {
			continue
		}
		out = append(out, SessionInfo{ID: k[:min(8, len(k))], Session: *s, Ends: s.LastSeen.Add(idle)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Created.Before(out[j].Created) })
	return out, nil
}

// For tests: who we run as, and how a file is given to another user.
var (
	geteuid = os.Geteuid
	fchown  = unix.Fchown
)

// RevokeAll ends every session kept in stateDir, the ones in use
// included. It writes the revocation file, which a running server reads
// at the next request of any session (no restart needed) and a server
// that starts later reads at start. A folder that does not exist is an
// error: nothing can be ended there. live is how many sessions were open,
// or -1 if the state file could not be read; that does not stop the
// revocation.
//
// Run as root (sudo) on a state directory that belongs to the service
// user, the file is given to that user, so that the server can still read
// it and a later revoke-all run as that user can replace it. No symbolic
// link is followed, anywhere on the path (see openStateDir).
func RevokeAll(stateDir string, idle time.Duration, now time.Time) (live int, err error) {
	// A relative path would be resolved against this shell's directory,
	// the server's against its own: the file would land where no server
	// looks, and the command would claim sessions ended.
	if !filepath.IsAbs(stateDir) {
		return 0, fmt.Errorf("the state folder %q is not an absolute path; nothing was ended", stateDir)
	}
	dirfd, err := openStateDir(stateDir)
	if errors.Is(err, os.ErrNotExist) {
		// Not created here: made by root it would not be the server's.
		return 0, fmt.Errorf("the state folder %s does not exist, so nothing was ended; if a server is running, it keeps its sessions elsewhere (check VAULT_STATE_DIR)", stateDir)
	}
	if err != nil {
		return 0, err
	}
	defer unix.Close(dirfd)
	var dirStat unix.Stat_t
	if err := unix.Fstat(dirfd, &dirStat); err != nil {
		return 0, err
	}
	live = -1
	if list, err := listAt(dirfd, stateDir, idle, now); err == nil {
		live = len(list)
	}

	data, _ := json.Marshal(revocation{Before: now})
	const tmp = revokedFile + ".tmp"
	// Whatever is there under the temporary name (left by a failed run, or
	// planted) is removed as an entry, not followed.
	if err := unix.Unlinkat(dirfd, tmp, 0); err != nil && err != unix.ENOENT {
		return 0, &os.PathError{Op: "remove", Path: stateDir + "/" + tmp, Err: err}
	}
	fd, err := unix.Openat(dirfd, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return 0, &os.PathError{Op: "create", Path: stateDir + "/" + tmp, Err: err}
	}
	f := os.NewFile(uintptr(fd), tmp)
	fail := func(err error) (int, error) {
		f.Close()
		unix.Unlinkat(dirfd, tmp, 0)
		return 0, err
	}
	if int(dirStat.Uid) != geteuid() {
		if err := fchown(fd, int(dirStat.Uid), int(dirStat.Gid)); err != nil {
			return fail(fmt.Errorf("cannot give %s/%s to the owner of the folder: %w", stateDir, revokedFile, err))
		}
	}
	if _, err := f.Write(data); err != nil {
		return fail(err)
	}
	if err := f.Sync(); err != nil {
		return fail(err)
	}
	if err := f.Close(); err != nil {
		unix.Unlinkat(dirfd, tmp, 0)
		return 0, err
	}
	if err := unix.Renameat(dirfd, tmp, dirfd, revokedFile); err != nil {
		unix.Unlinkat(dirfd, tmp, 0)
		return 0, &os.PathError{Op: "rename", Path: stateDir + "/" + revokedFile, Err: err}
	}
	unix.Fsync(dirfd)
	return live, nil
}
