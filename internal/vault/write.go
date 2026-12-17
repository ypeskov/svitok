package vault

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// The write path, in short (DESIGN.md has the full argument):
//
//  1. read the file, compare its hash with the caller's base version;
//  2. write the new content to a dot-prefixed temp file next to it, fsync;
//  3. stat the target again; if it changed during step 2, re-read it and
//     reject the save now, before anything of ours is visible;
//  4. atomically EXCHANGE the temp file and the target (renameat2). After
//     this instant the temp name holds exactly the inode that was the target
//     at the moment of the swap, whoever put it there;
//  5. hash that displaced inode. If it is still the base version the save is
//     accepted and the inode goes to the safety store. If not, somebody wrote
//     in the microseconds between step 3 and step 4: the exchange is undone,
//     the save is rejected, and the event is reported, because for a moment
//     our rejected content was the file.
//
// There is no check-then-rename window in which another writer's version can
// be destroyed unseen: what we replaced is always in our hands afterwards.

func tempName() string { return TempPrefix + randHex(8) + TempSuffix }

// writeTemp creates a fully written, fsynced temp file in dirFd and returns
// its name and an open descriptor.
func writeTemp(dirFd int, content []byte, mode uint32) (name string, fd int, err error) {
	name = tempName()
	fd, err = unix.Openat(dirFd, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return "", -1, mapErr(err)
	}
	fail := func(err error) (string, int, error) {
		unix.Close(fd)
		unix.Unlinkat(dirFd, name, 0)
		return "", -1, err
	}
	for off := 0; off < len(content); {
		n, err := unix.Write(fd, content[off:])
		if err != nil {
			if errors.Is(err, unix.EINTR) {
				continue
			}
			return fail(err)
		}
		off += n
	}
	if err := unix.Fchmod(fd, mode); err != nil {
		return fail(err)
	}
	if err := unix.Fsync(fd); err != nil {
		return fail(err)
	}
	return name, fd, nil
}

// warn reports an operation that went through although its follow-up
// failed.
func (v *Vault) warn(path string, err error) {
	if cb := v.opt.OnWarning; cb != nil {
		cb(path, err)
	}
}

func exchange(dirFd int, a, b string) error {
	return unix.Renameat2(dirFd, a, dirFd, b, unix.RENAME_EXCHANGE)
}

// current re-reads a located file for a conflict report; nil if it is gone.
func (v *Vault) current(l *location) *File {
	f, err := v.readAt(l, false)
	if err != nil {
		return nil
	}
	return f
}

// Save writes content to rel if, and only if, the file on disk is still the
// version identified by base (a content hash). An empty base means "create":
// it succeeds only if no such file exists. On a mismatch it returns a
// *ConflictError carrying the disk state and changes nothing.
func (v *Vault) Save(rel, base string, content []byte) (*File, error) {
	defer v.lock(rel)()
	l, err := v.locate(rel)
	if err != nil {
		return nil, err
	}
	defer l.close()
	if !l.exists {
		if base != "" {
			return nil, &ConflictError{} // deleted since the caller saw it
		}
		return v.create(l, content)
	}
	cur, err := v.readAt(l, false)
	if errors.Is(err, ErrNotFound) {
		return nil, &ConflictError{}
	}
	if err != nil {
		return nil, err
	}
	if base == "" || (cur.Version.Hash != base && !v.skipVersionCheck) {
		return nil, &ConflictError{Current: cur}
	}
	if bytes.Equal(cur.Content, content) {
		return cur, nil // nothing to write; do not touch the file
	}
	if v.replaceOverride != nil {
		return v.replaceOverride(l, cur, content)
	}
	return v.replace(l, cur, content)
}

func (v *Vault) create(l *location, content []byte) (*File, error) {
	if err := v.checkFree(l.dirFd, l.name, ""); err != nil {
		return nil, err
	}
	tmp, fd, err := writeTemp(l.dirFd, content, 0o644)
	if err != nil {
		return nil, err
	}
	defer unix.Close(fd)
	if err := unix.Renameat2(l.dirFd, tmp, l.dirFd, l.name, unix.RENAME_NOREPLACE); err != nil {
		unix.Unlinkat(l.dirFd, tmp, 0)
		if errors.Is(err, unix.EEXIST) {
			return nil, &ConflictError{Current: v.current(l)}
		}
		return nil, mapErr(err)
	}
	unix.Fsync(l.dirFd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return nil, err
	}
	return fileFrom(l.rel, content, st, true), nil
}

// checkFree refuses a new name that collides with an existing sibling under
// Obsidian's rules (same after NFC normalization and case folding). except
// is the on-disk name being renamed, which may collide with itself.
func (v *Vault) checkFree(dirFd int, name, except string) error {
	names, err := namesAt(dirFd)
	if err != nil {
		return err
	}
	key := NameKey(name)
	for _, n := range names {
		if n != except && NameKey(n) == key {
			return ErrExists
		}
	}
	return nil
}

func (v *Vault) replace(l *location, cur *File, content []byte) (*File, error) {
	tmp, fd, err := writeTemp(l.dirFd, content, cur.Mode)
	if err != nil {
		return nil, err
	}
	defer unix.Close(fd)
	var ours unix.Stat_t
	if err := unix.Fstat(fd, &ours); err != nil {
		unix.Unlinkat(l.dirFd, tmp, 0)
		return nil, err
	}

	// Step 3: writing and syncing the temp file took a while. If the
	// target changed meanwhile, settle it here rather than by a rollback.
	if v.hookBeforeRecheck != nil {
		v.hookBeforeRecheck()
	}
	var now unix.Stat_t
	if err := unix.Fstatat(l.dirFd, l.name, &now, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		unix.Unlinkat(l.dirFd, tmp, 0)
		if errors.Is(err, unix.ENOENT) {
			return nil, &ConflictError{}
		}
		return nil, mapErr(err)
	}
	if sigOf(now) != cur.sig {
		again, err := v.readAt(l, false)
		if err != nil || again.Version.Hash != cur.Version.Hash {
			unix.Unlinkat(l.dirFd, tmp, 0)
			if err != nil {
				again = nil
			}
			return nil, &ConflictError{Current: again}
		}
	}

	if v.hookBeforeExchange != nil {
		v.hookBeforeExchange()
	}
	if err := exchange(l.dirFd, tmp, l.name); err != nil {
		unix.Unlinkat(l.dirFd, tmp, 0)
		if errors.Is(err, unix.ENOENT) {
			return nil, &ConflictError{} // deleted under us
		}
		return nil, mapErr(err)
	}
	// From here on tmp names the inode we displaced.
	if v.hookAfterExchange != nil {
		v.hookAfterExchange()
	}
	old, _, stable, rerr := readOnce(l.dirFd, tmp, v.opt.MaxFileSize)
	if rerr == nil && stable && hashOf(old) == cur.Version.Hash {
		if _, err := v.safety.adopt(l.dirFd, tmp, reasonReplaced, l.rel, cur.Version.Hash); err != nil {
			// The note is saved; saying otherwise would make the caller
			// save again. The replaced version stays next to the note
			// under its temp name and is adopted at the next start.
			v.warn(l.rel, fmt.Errorf("saved, but the replaced version could not be moved to the safety store and stays in the vault as %s until the next start: %w", tmp, err))
		}
		unix.Fsync(l.dirFd)
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			return nil, err
		}
		return fileFrom(l.rel, content, st, true), nil
	}
	v.rollback(l, tmp, ours.Ino, hashOf(content))
	return nil, &ConflictError{Current: v.current(l)}
}

// rollback undoes the exchange after the displaced inode turned out not to
// be the base version. tmp names the displaced inode X; our content N sits
// at the target name. The aim is to leave the newest foreign version at the
// target and to lose nothing.
//
// Until the rollback completes, N is what any other reader of the file
// sees, although the save is being rejected. A tool that reads the note in
// that moment and writes it back carries our rejected text along and drops
// what X had added. That cannot be prevented from here, so it is made
// recoverable and loud instead: X is hard-linked into the safety store
// before it is put back, and every rollback is reported as a late conflict.
func (v *Vault) rollback(l *location, tmp string, ourIno uint64, ourHash string) {
	linked := v.safety.keepExposed(l.dirFd, tmp, l.rel)

	if err := exchange(l.dirFd, tmp, l.name); err != nil {
		// The target name vanished: someone deleted our file in the
		// meantime. "Deleted" is the newest state; X leaves the vault.
		v.release(l, tmp, linked)
		return
	}
	// X is back at the target; tmp names whatever was there.
	var st unix.Stat_t
	if err := unix.Fstatat(l.dirFd, tmp, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return
	}
	back, _, _, rerr := readOnce(l.dirFd, tmp, v.opt.MaxFileSize)
	if st.Ino == ourIno && rerr == nil && hashOf(back) == ourHash {
		// The normal case: our untouched file came back. It is not
		// unlinked but adopted, so a writer that opened it in the gap
		// is still caught by the re-checks.
		v.safety.adopt(l.dirFd, tmp, reasonRolledBack, l.rel, ourHash)
		unix.Fsync(l.dirFd)
		return
	}
	// A third version Y appeared at the target while we were swapped in
	// (written into our inode in place, or renamed over it). Y is newer
	// than X, so Y goes back to the target; X stays in the safety store.
	if err := exchange(l.dirFd, tmp, l.name); err != nil {
		// The target vanished again; tmp still names Y. Keep it.
		linked = v.safety.keepExposed(l.dirFd, tmp, l.rel)
	}
	v.release(l, tmp, linked)
	unix.Fsync(l.dirFd)
}

// release takes a file that a rollback pushed aside out of the vault. If
// the store holds the file itself (a hard link), dropping the name here
// loses nothing. If it holds a copy, or nothing, the file is adopted like
// any displaced one, so that what is still being written into it is
// watched and kept; and if the store does not take it, it stays under its
// temp name until the next start.
func (v *Vault) release(l *location, tmp string, linked bool) {
	if linked {
		unix.Unlinkat(l.dirFd, tmp, 0)
		return
	}
	hash := ""
	if data, _, _, err := readOnce(l.dirFd, tmp, v.opt.MaxFileSize); err == nil {
		hash = hashOf(data)
	}
	if _, err := v.safety.adopt(l.dirFd, tmp, reasonExposed, l.rel, hash); err != nil {
		v.warn(l.rel, fmt.Errorf("a version pushed aside by a rejected save could not be moved to the safety store and stays in the vault as %s until the next start: %w", tmp, err))
	}
}

// Delete removes rel if it is still the version identified by base. The file
// is moved to the safety store, verified there, and purged after DeleteGrace.
func (v *Vault) Delete(rel, base string) error {
	defer v.lock(rel)()
	l, err := v.locate(rel)
	if err != nil {
		return err
	}
	defer l.close()
	if !l.exists {
		return ErrNotFound
	}
	// Deleting is rare and not latency sensitive, so wait out a file that
	// is being rewritten in place right now instead of judging it mid-write.
	cur, err := v.readAt(l, true)
	if err != nil {
		return err
	}
	if cur.Version.Hash != base {
		return &ConflictError{Current: cur}
	}
	// Still being written after the wait: what we read may be an empty or
	// partial state that only happens to match. Refuse; the user retries.
	if cur.Unstable || time.Since(time.Unix(0, cur.sig.ctime)) < v.opt.HotWindow {
		return &ConflictError{Current: cur}
	}
	// Move it aside under a temp name first, so that what we check is the
	// inode we actually removed.
	tmp := tempName()
	if err := unix.Renameat2(l.dirFd, l.name, l.dirFd, tmp, unix.RENAME_NOREPLACE); err != nil {
		if errors.Is(err, unix.ENOENT) {
			return ErrNotFound
		}
		return mapErr(err)
	}
	gone, _, stable, rerr := readOnce(l.dirFd, tmp, v.opt.MaxFileSize)
	if rerr == nil && stable && hashOf(gone) == base {
		if _, err := v.safety.adopt(l.dirFd, tmp, reasonDeleted, l.rel, base); err != nil {
			// Not kept, so not deleted: put it back under its name.
			if back := unix.Renameat2(l.dirFd, tmp, l.dirFd, l.name, unix.RENAME_NOREPLACE); back != nil {
				// The name is taken again. The file stays under its
				// temp name and is adopted at the next start.
				v.warn(l.rel, fmt.Errorf("deleted, but the file could not be moved to the safety store and stays in the vault as %s until the next start: %w", tmp, err))
				return nil
			}
			return err
		}
		unix.Fsync(l.dirFd)
		return nil
	}
	// It changed between the check and the move: put it back.
	if err := unix.Renameat2(l.dirFd, tmp, l.dirFd, l.name, unix.RENAME_NOREPLACE); err != nil {
		// A new file already took the name; keep the moved one safe.
		h := ""
		if rerr == nil {
			h = hashOf(gone)
		}
		if id, aerr := v.safety.adopt(l.dirFd, tmp, reasonSuperseded, l.rel, h); aerr == nil {
			v.safety.markLate(id, l.rel, "moved aside by a rejected delete; a new file took its name")
		}
	}
	return &ConflictError{Current: v.current(l)}
}

// Rename moves a file to a new path if it is still the version identified by
// base. The destination must not exist, nor collide with a sibling that
// differs only by case or Unicode normalization. The destination folder must
// already exist.
func (v *Vault) Rename(from, to, base string) (*File, error) {
	defer v.lock(from, to)()
	src, err := v.locate(from)
	if err != nil {
		return nil, err
	}
	defer src.close()
	if !src.exists {
		return nil, ErrNotFound
	}
	dst, err := v.locate(to)
	if err != nil {
		return nil, err
	}
	defer dst.close()
	cur, err := v.readAt(src, false)
	if err != nil {
		return nil, err
	}
	if cur.Version.Hash != base {
		return nil, &ConflictError{Current: cur}
	}
	// The new name is always the NFC form of what the client asked for.
	comps, _ := split(to)
	newName := strings.ToValidUTF8(comps[len(comps)-1], "")
	dst.name = normNFC(newName)
	dst.rel = dst.rel[:strings.LastIndex(dst.rel, "/")+1] + dst.name

	sameDir, err := sameFile(src.dirFd, dst.dirFd)
	if err != nil {
		return nil, err
	}
	except := ""
	if sameDir {
		except = src.name // renaming "note.md" to "Note.md" is allowed
	}
	if err := v.checkFree(dst.dirFd, dst.name, except); err != nil {
		return nil, err
	}
	if sameDir && src.name == dst.name {
		return cur, nil
	}
	if err := unix.Renameat2(src.dirFd, src.name, dst.dirFd, dst.name, unix.RENAME_NOREPLACE); err != nil {
		switch {
		case errors.Is(err, unix.EEXIST):
			return nil, ErrExists
		case errors.Is(err, unix.ENOENT):
			return nil, ErrNotFound
		}
		return nil, mapErr(err)
	}
	unix.Fsync(src.dirFd)
	unix.Fsync(dst.dirFd)
	// A rename keeps the inode, so content cannot be lost by it; report
	// whatever the file holds now.
	dst.exists = true
	return v.readAt(dst, false)
}

func sameFile(a, b int) (bool, error) {
	var sa, sb unix.Stat_t
	if err := errors.Join(unix.Fstat(a, &sa), unix.Fstat(b, &sb)); err != nil {
		return false, err
	}
	return sa.Dev == sb.Dev && sa.Ino == sb.Ino, nil
}

// Mkdir creates a folder (and missing parents). Names are NFC and must not
// collide with existing siblings.
func (v *Vault) Mkdir(rel string) error {
	comps, err := split(rel)
	if err != nil {
		return err
	}
	if v.policy.Excluded(comps) {
		return ErrExcluded
	}
	cur, err := unix.Dup(v.rootFd)
	if err != nil {
		return err
	}
	defer func() { unix.Close(cur) }()
	for _, c := range comps {
		actual, ok, err := lookup(cur, c)
		if err != nil {
			return err
		}
		if !ok {
			actual = normNFC(c)
			if err := v.checkFree(cur, actual, ""); err != nil {
				return err
			}
			if err := unix.Mkdirat(cur, actual, 0o755); err != nil && !errors.Is(err, unix.EEXIST) {
				return mapErr(err)
			}
		}
		next, err := openDirAt(cur, actual)
		if err != nil {
			return err
		}
		unix.Close(cur)
		cur = next
	}
	return nil
}
