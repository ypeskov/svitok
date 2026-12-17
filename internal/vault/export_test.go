package vault

import (
	"time"

	"golang.org/x/sys/unix"
)

// naiveWindow is how long the naive write path waits between its version
// check and its rename. The defect is that window, not its length: on tmpfs
// it is a few microseconds, and at the default scale of acceptance test 0
// about every second run passed without an external write landing in it, so
// the checker's self-test failed for lack of anything to catch. Held open
// for a few milliseconds (what an fsync on a real disk costs) the window is
// hit some tens of times per run. Only the broken variants wait (the blind
// one is built on the naive one); the real write path is untouched.
const naiveWindow = 5 * time.Millisecond

// SetNaiveWrites replaces the write path with the textbook one: check the
// version, write a temp file, rename it over the target. It has a window
// between the check and the rename in which another writer's version is
// destroyed unseen. Acceptance test 0 must catch that.
func SetNaiveWrites(v *Vault) {
	v.replaceOverride = func(l *location, cur *File, content []byte) (*File, error) {
		tmp, fd, err := writeTemp(l.dirFd, content, cur.Mode)
		if err != nil {
			return nil, err
		}
		defer unix.Close(fd)
		time.Sleep(naiveWindow)
		if err := unix.Renameat(l.dirFd, tmp, l.dirFd, l.name); err != nil {
			unix.Unlinkat(l.dirFd, tmp, 0)
			return nil, mapErr(err)
		}
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			return nil, err
		}
		return fileFrom(l.rel, content, st, true), nil
	}
}

// SetBlindWrites makes Save ignore the version token altogether ("last
// writer wins"), on top of the naive write path.
func SetBlindWrites(v *Vault) {
	SetNaiveWrites(v)
	v.skipVersionCheck = true
}
