package vault

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// Moving into the safety store when rename(2) cannot.
//
// The store is on the vault's filesystem, but it can still be behind a
// mount boundary: systemd's ProtectSystem=strict turns every
// ReadWritePaths entry into a mount point of its own, and rename(2) and
// link(2) between two mount points fail with EXDEV. Then a displaced file
// is copied into the store and its source removed afterwards:
//
//  1. copy to a dot-name inside the store, fsync the copy;
//  2. rename it to its final name inside the store, fsync the store;
//  3. only then unlink the source.
//
// A crash before step 3 leaves both; the source is a temp file of ours and
// is adopted at the next start, so the worst case is a second copy.
//
// What the copy cannot do is keep the displaced inode: a writer that still
// has the old file open writes into an inode that is in nobody's directory
// any more. The caller therefore keeps that inode open and watches it for
// the same re-check period (safety.watch).

// incomingPrefix marks a copy into the store that is not complete yet.
const incomingPrefix = ".incoming-"

// SafetyAcrossMounts reports whether the vault and the safety store are in
// different mount points, so that files are copied into the store instead
// of renamed. It does not write anything. False when the kernel does not
// say (before 5.8); the copy path is taken on EXDEV either way.
func (v *Vault) SafetyAcrossMounts() bool {
	a, okA := mountID(v.rootFd)
	b, okB := mountID(v.safety.fd)
	return okA && okB && a != b
}

func mountID(fd int) (uint64, bool) {
	var st unix.Statx_t
	if err := unix.Statx(fd, "", unix.AT_EMPTY_PATH, unix.STATX_MNT_ID, &st); err != nil {
		return 0, false
	}
	return st.Mnt_id, st.Mask&unix.STATX_MNT_ID != 0
}

// copyFd writes everything readable from src, from its start, to dst and
// returns the hash of what it wrote.
func copyFd(src, dst int) (string, error) {
	h := sha256.New()
	buf := make([]byte, 256<<10)
	var off int64
	for {
		n, err := unix.Pread(src, buf, off)
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			return "", err
		}
		if n == 0 {
			return hex.EncodeToString(h.Sum(nil)), nil
		}
		h.Write(buf[:n])
		for w := 0; w < n; {
			m, err := unix.Write(dst, buf[w:n])
			if err == unix.EINTR {
				continue
			}
			if err != nil {
				return "", err
			}
			if m == 0 {
				return "", io.ErrShortWrite
			}
			w += m
		}
		off += int64(n)
	}
}

// hashFd hashes the present content of an open file.
func hashFd(fd int) (string, error) {
	h := sha256.New()
	buf := make([]byte, 256<<10)
	var off int64
	for {
		n, err := unix.Pread(fd, buf, off)
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			return "", err
		}
		if n == 0 {
			return hex.EncodeToString(h.Sum(nil)), nil
		}
		h.Write(buf[:n])
		off += int64(n)
	}
}

// openRegularAt opens a regular file for reading without following links.
func openRegularAt(dirFd int, name string) (int, unix.Stat_t, error) {
	var st unix.Stat_t
	fd, err := openFileAt(dirFd, name)
	if err != nil {
		return -1, st, err
	}
	if err := unix.Fstat(fd, &st); err != nil {
		unix.Close(fd)
		return -1, st, err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		unix.Close(fd)
		return -1, st, ErrNotRegular
	}
	return fd, st, nil
}

// copyInto copies the open file src to name inside dstDirFd and makes the
// copy durable. An existing name is replaced by the finished copy. It
// returns the hash of the copied content.
func copyInto(src, dstDirFd int, name string) (string, error) {
	tmp := incomingPrefix + randHex(8)
	fd, err := unix.Openat(dstDirFd, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0o600)
	if err != nil {
		return "", err
	}
	hash, err := copyFd(src, fd)
	if err == nil {
		err = unix.Fsync(fd)
	}
	if err == nil {
		var st unix.Stat_t
		if unix.Fstat(src, &st) == nil {
			unix.UtimesNanoAt(dstDirFd, tmp, []unix.Timespec{st.Atim, st.Mtim}, unix.AT_SYMLINK_NOFOLLOW)
		}
	}
	unix.Close(fd)
	if err == nil {
		err = unix.Renameat(dstDirFd, tmp, dstDirFd, name)
	}
	if err != nil {
		unix.Unlinkat(dstDirFd, tmp, 0)
		return "", err
	}
	return hash, unix.Fsync(dstDirFd)
}

// copyAdopt is adopt for a source that cannot be renamed into the store.
// It returns the source inode, still open, for the re-checks. If the copy
// is in the store but the source could not be removed, that is an error:
// the source stays where it was and is picked up at the next start.
func (s *safety) copyAdopt(srcDirFd int, srcName, id, path, reason, hash string) (int, error) {
	fd, _, err := openRegularAt(srcDirFd, srcName)
	if err != nil {
		return -1, err
	}
	if _, err := copyInto(fd, s.fd, id); err != nil {
		unix.Close(fd)
		return -1, fmt.Errorf("copy to the safety store: %w", err)
	}
	s.log(id, path, reason, hash)
	if err := s.v.opt.fs.unlink(srcDirFd, srcName); err != nil {
		unix.Close(fd)
		return -1, fmt.Errorf("copied to the safety store as %s, but the original could not be removed: %w", id, err)
	}
	return fd, nil
}

// watch is recheck for a displaced inode that could only be copied: the
// inode is not the file in the store, so it is held open and re-hashed.
// Whatever a late writer puts into it is copied to the store as well.
func (s *safety) watch(held int, id, path, hash string) {
	defer s.wg.Done()
	defer unix.Close(held)
	lateID, kept := id+"-"+reasonLate, ""
	// The first look is at once: a write between the caller's check and
	// the copy is in the copy already and would otherwise wait a second.
	for _, d := range append([]time.Duration{0}, s.v.opt.RecheckDelays...) {
		if !s.sleep(d) {
			return
		}
		h, err := hashFd(held)
		if err != nil || h == hash || h == kept {
			continue
		}
		first := kept == ""
		why := "written after it was displaced"
		if got, err := copyInto(held, s.fd, lateID); err != nil {
			if !first {
				continue
			}
			lateID, why = "", why+"; that content could not be copied to the safety store: "+err.Error()
			kept = h
		} else {
			kept = got
		}
		if first {
			s.log(lateID, path, reasonLate, why)
			if cb := s.v.opt.OnLateConflict; cb != nil {
				cb(LateConflict{Path: path, SafetyID: lateID, Reason: why})
			}
		}
		if lateID == "" {
			return
		}
	}
}

// copied records what copyTree copied, by path inside the tree, so that
// only those files are removed from the source afterwards.
type copied map[string]copiedFile

type copiedFile struct {
	sig  sig
	hash string
}

// copyTree copies the folder name inside srcDirFd to dstName inside
// dstDirFd: regular files and folders only, anything else is an error. A
// file that changes while it is copied is copied again.
func copyTree(srcDirFd int, name string, dstDirFd int, dstName, prefix string, done copied) error {
	src, err := openDirAt(srcDirFd, name)
	if err != nil {
		return err
	}
	defer unix.Close(src)
	if err := unix.Mkdirat(dstDirFd, dstName, 0o700); err != nil {
		return err
	}
	dst, err := unix.Openat(dstDirFd, dstName, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer unix.Close(dst)
	names, err := namesAt(src)
	if err != nil {
		return err
	}
	for _, n := range names {
		rel := prefix + n
		var st unix.Stat_t
		if err := unix.Fstatat(src, n, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			return fmt.Errorf("%s: %w", rel, err)
		}
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFDIR:
			err = copyTree(src, n, dst, n, rel+"/", done)
		case unix.S_IFREG:
			err = copyStable(src, n, dst, rel, done)
		default:
			err = ErrNotRegular
		}
		if err != nil {
			return fmt.Errorf("%s: %w", rel, err)
		}
	}
	return unix.Fsync(dst)
}

func copyStable(srcDirFd int, name string, dstDirFd int, rel string, done copied) error {
	fd, before, err := openRegularAt(srcDirFd, name)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	for try := 0; ; try++ {
		hash, err := copyInto(fd, dstDirFd, name)
		if err != nil {
			return err
		}
		var after unix.Stat_t
		if err := unix.Fstat(fd, &after); err != nil {
			return err
		}
		if sigOf(after) == sigOf(before) {
			done[rel] = copiedFile{sig: sigOf(after), hash: hash}
			return nil
		}
		if try == 2 {
			return errors.New("keeps changing while it is copied")
		}
		before = after
	}
}

// removeCopied removes from the tree name inside dirFd every file that is
// still exactly what copyTree copied (the same inode, unchanged by its
// times, and the same content, read again), and every folder that is
// empty after that. A file that changed or appeared since stays, and so do the folders
// above it; that is reported as an error.
func removeCopied(dirFd int, name, prefix string, done copied) error {
	fd, err := openDirAt(dirFd, name)
	if err != nil {
		return err
	}
	names, err := namesAt(fd)
	if err != nil {
		unix.Close(fd)
		return err
	}
	var left []string
	for _, n := range names {
		rel := prefix + n
		var st unix.Stat_t
		if err := unix.Fstatat(fd, n, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			continue
		}
		if st.Mode&unix.S_IFMT == unix.S_IFDIR {
			if err := removeCopied(fd, n, rel+"/", done); err != nil {
				left = append(left, err.Error())
			}
			continue
		}
		if want, ok := done[rel]; !ok || want.sig != sigOf(st) || !sameContent(fd, n, want) {
			left = append(left, rel)
			continue
		}
		if err := unix.Unlinkat(fd, n, 0); err != nil {
			left = append(left, rel)
		}
	}
	unix.Fsync(fd)
	unix.Close(fd)
	if len(left) > 0 {
		return errors.New(strings.Join(left, ", "))
	}
	if err := unix.Unlinkat(dirFd, name, unix.AT_REMOVEDIR); err != nil {
		return fmt.Errorf("%s: %w", strings.TrimSuffix(prefix, "/"), err)
	}
	return nil
}

// sameContent re-reads a file that is about to be removed after a copy.
func sameContent(dirFd int, name string, want copiedFile) bool {
	fd, st, err := openRegularAt(dirFd, name)
	if err != nil {
		return false
	}
	defer unix.Close(fd)
	hash, err := hashFd(fd)
	return err == nil && hash == want.hash && sigOf(st) == want.sig
}

// removeTreeAt removes name inside dirFd with everything below it, without
// following links.
func removeTreeAt(dirFd int, name string) {
	if unix.Unlinkat(dirFd, name, 0) == nil {
		return
	}
	fd, err := unix.Openat(dirFd, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return
	}
	if names, err := namesAt(fd); err == nil {
		for _, n := range names {
			removeTreeAt(fd, n)
		}
	}
	unix.Close(fd)
	unix.Unlinkat(dirFd, name, unix.AT_REMOVEDIR)
}

// renameDir moves the folder srcName out of srcDirFd into the store in
// one step. Across a mount boundary it fails with EXDEV; see copyDir.
func (s *safety) renameDir(srcDirFd int, srcName, path string) error {
	id := s.newID(reasonFolder)
	if err := s.v.opt.fs.rename(srcDirFd, srcName, s.fd, id); err != nil {
		return err
	}
	s.log(id, path, reasonFolder, "")
	return nil
}

// copyDir copies the folder srcName inside srcDirFd into the store and
// removes it from the source. What could not be removed afterwards,
// because it changed or appeared during the copy, is returned as leftover;
// the folder is in the store all the same.
func (s *safety) copyDir(srcDirFd int, srcName, path string) (leftover, err error) {
	id, tmp, done := s.newID(reasonFolder), incomingPrefix+randHex(8), copied{}
	if err := copyTree(srcDirFd, srcName, s.fd, tmp, "", done); err != nil {
		removeTreeAt(s.fd, tmp)
		return nil, fmt.Errorf("copy to the safety store: %w", err)
	}
	if err := unix.Renameat(s.fd, tmp, s.fd, id); err != nil {
		removeTreeAt(s.fd, tmp)
		return nil, err
	}
	if err := unix.Fsync(s.fd); err != nil {
		return nil, err
	}
	s.log(id, path, reasonFolder, "")
	if s.v.hookAfterTreeCopy != nil {
		s.v.hookAfterTreeCopy()
	}
	return removeCopied(srcDirFd, srcName, "", done), nil
}

// cleanIncoming removes copies that a crash left unfinished. Their sources
// were not removed, so nothing is lost with them.
func (s *safety) cleanIncoming() {
	names, err := namesAt(s.fd)
	if err != nil {
		return
	}
	for _, n := range names {
		if strings.HasPrefix(n, incomingPrefix) {
			removeTreeAt(s.fd, n)
		}
	}
}
