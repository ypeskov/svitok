package vault

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

// reasonFolder marks a folder moved to the safety store by RemoveDir. It is
// kept for the full retention period, not the short grace of single files:
// a folder is many notes removed without a version check of each.
const reasonFolder = "folder"

// dirContents describes what is below a folder.
type dirContents struct {
	visible   int  // files and folders this server shows
	hidden    bool // dot-files, other tools' temp files, symlinks, special files
	protected bool // paths on the exclusion list
}

// inspect walks the folder open at dirFd, whose path components are comps.
func (v *Vault) inspect(dirFd int, comps []string, out *dirContents) error {
	names, err := namesAt(dirFd)
	if err != nil {
		return err
	}
	for _, n := range names {
		sub := append(append([]string{}, comps...), n)
		switch {
		case !utf8.ValidString(n):
			out.hidden = true
			continue
		case v.policy.excludedByList(sub):
			out.protected = true
			continue
		case hiddenName(n):
			out.hidden = true
			continue
		}
		var st unix.Stat_t
		if err := unix.Fstatat(dirFd, n, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			continue // vanished meanwhile
		}
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFREG:
			out.visible++
		case unix.S_IFDIR:
			out.visible++
			fd, err := openDirAt(dirFd, n)
			if err != nil {
				return mapErr(err)
			}
			err = v.inspect(fd, sub, out)
			unix.Close(fd)
			if err != nil {
				return err
			}
		default:
			out.hidden = true
		}
	}
	return nil
}

// openDir resolves rel to an existing folder and describes its contents.
func (v *Vault) openDir(rel string) (*location, *dirContents, error) {
	l, err := v.locate(rel)
	if err != nil {
		return nil, nil, err
	}
	if !l.exists {
		l.close()
		return nil, nil, ErrNotFound
	}
	var st unix.Stat_t
	if err := unix.Fstatat(l.dirFd, l.name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		l.close()
		return nil, nil, mapErr(err)
	}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		l.close()
		return nil, nil, ErrNotRegular // a file, a symlink: not a folder
	}
	fd, err := openDirAt(l.dirFd, l.name)
	if err != nil {
		l.close()
		return nil, nil, mapErr(err)
	}
	defer unix.Close(fd)
	c := &dirContents{}
	if err := v.inspect(fd, strings.Split(l.rel, "/"), c); err != nil {
		l.close()
		return nil, nil, err
	}
	return l, c, nil
}

// RenameDir renames or moves a folder with everything in it and returns its
// new path. The destination must not exist (also not in another case or
// Unicode form) and its parent must.
//
// Files keep their inodes, so no content can be lost. A folder that
// contains excluded paths is refused: moving it would take them out from
// under the exclusion list, which is written in terms of paths.
func (v *Vault) RenameDir(from, to string) (string, error) {
	defer v.lock(from, to)()
	src, contents, err := v.openDir(from)
	if err != nil {
		return "", err
	}
	defer src.close()
	if contents.protected {
		return "", ErrProtected
	}
	dst, err := v.locate(to)
	if err != nil {
		return "", err
	}
	defer dst.close()
	comps, _ := split(to)
	dst.name = normNFC(strings.ToValidUTF8(comps[len(comps)-1], ""))
	dst.rel = dst.rel[:strings.LastIndex(dst.rel, "/")+1] + dst.name
	// The folder's new place must not hide it, nor put it under exclusion.
	if v.policy.Excluded(strings.Split(dst.rel, "/")) {
		return "", ErrExcluded
	}
	sameDir, err := sameFile(src.dirFd, dst.dirFd)
	if err != nil {
		return "", err
	}
	except := ""
	if sameDir {
		except = src.name
	}
	if err := v.checkFree(dst.dirFd, dst.name, except); err != nil {
		return "", err
	}
	if sameDir && src.name == dst.name {
		return src.rel, nil
	}
	if err := unix.Renameat2(src.dirFd, src.name, dst.dirFd, dst.name, unix.RENAME_NOREPLACE); err != nil {
		switch {
		case errors.Is(err, unix.EEXIST), errors.Is(err, unix.ENOTEMPTY):
			return "", ErrExists
		case errors.Is(err, unix.EINVAL):
			return "", ErrInvalidPath // into itself
		}
		return "", mapErr(err)
	}
	unix.Fsync(src.dirFd)
	unix.Fsync(dst.dirFd)
	return dst.rel, nil
}

// RemoveDir deletes a folder with everything in it, if it still holds
// exactly `entries` visible files and folders: the number the user was
// shown when confirming. An empty folder is removed outright; otherwise the
// whole folder is moved to the safety store in one step and kept there for
// the retention period.
//
// A folder holding anything this server does not show (excluded paths,
// dot-files, other programs' temp files) is refused: the user cannot have
// agreed to delete what they could not see.
func (v *Vault) RemoveDir(rel string, entries int) error {
	defer v.lock(rel)()
	l, contents, err := v.openDir(rel)
	if err != nil {
		return err
	}
	defer l.close()
	if contents.protected || contents.hidden {
		return ErrProtected
	}
	if contents.visible != entries {
		return &ConflictError{}
	}
	if contents.visible == 0 {
		if err := unix.Unlinkat(l.dirFd, l.name, unix.AT_REMOVEDIR); err != nil {
			if errors.Is(err, unix.ENOTEMPTY) {
				return &ConflictError{}
			}
			return mapErr(err)
		}
		unix.Fsync(l.dirFd)
		return nil
	}
	err = v.safety.renameDir(l.dirFd, l.name, l.rel)
	if errors.Is(err, unix.EXDEV) {
		err = v.removeDirByCopy(l)
	}
	if err != nil {
		return mapErr(err)
	}
	unix.Fsync(l.dirFd)
	return nil
}

// removeDirByCopy is the delete of a folder whose safety store is in
// another mount point. The folder leaves its name in one step, as it does
// with a rename, and is copied from where it was set aside. If the copy
// fails the folder goes back under its name.
func (v *Vault) removeDirByCopy(l *location) error {
	tmp := tempName()
	if err := unix.Renameat2(l.dirFd, l.name, l.dirFd, tmp, unix.RENAME_NOREPLACE); err != nil {
		return err
	}
	left, err := v.safety.copyDir(l.dirFd, tmp, l.rel)
	if err != nil {
		if back := unix.Renameat2(l.dirFd, tmp, l.dirFd, l.name, unix.RENAME_NOREPLACE); back != nil {
			v.warn(l.rel, fmt.Errorf("the folder could not be copied to the safety store (%w) nor put back (%v); it stays in the vault as %s until the next start", err, back, tmp))
		}
		return err
	}
	if left != nil {
		v.warn(l.rel, fmt.Errorf("deleted, but files that changed during the copy stay in the vault under %s until the next start: %w", tmp, left))
	}
	return nil
}

// removeTree deletes an expired entry of the safety store that is a folder.
func (s *safety) removeTree(name string) {
	if name == "" || strings.ContainsAny(name, "/\x00") || name == "." || name == ".." {
		return
	}
	os.RemoveAll(filepath.Join(s.dir, name))
}
