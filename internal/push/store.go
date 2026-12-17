package push

import (
	"errors"

	"github.com/ypeskov/svitok/internal/vault"
)

// Store is the vault as the HTTP layer uses it.
type Store interface {
	Read(rel string) (*vault.File, error)
	Save(rel, base string, content []byte) (*vault.File, error)
	Delete(rel, base string) error
	Rename(from, to, base string) (*vault.File, error)
	Stat(rel string) (*vault.Entry, error)
	RenameDir(from, to string) (string, error)
	RemoveDir(rel string, entries int) error
	Mkdir(rel string) error
	Walk(fn func(vault.Entry)) error
}

// Synced is a Store that tells the pusher about every change made through
// it. It adds nothing to, and takes nothing from, what the vault does: the
// save path itself is untouched, and an operation's result is returned
// exactly as the vault gave it.
type Synced struct {
	Store
	p *Pusher
}

// Wrap returns inner with push notifications attached.
func Wrap(inner Store, p *Pusher) *Synced { return &Synced{Store: inner, p: p} }

func (s *Synced) Save(rel, base string, content []byte) (*vault.File, error) {
	// A save succeeds only if the disk holds the version `base`, so the
	// content read here is the replaced content whenever its hash is
	// `base`. If it is not (the file changed in between and the save still
	// went through against a later read), the base stays unknown and
	// nothing is uploaded over the remote copy.
	baseMD5, known := "", base == ""
	if base != "" {
		if cur, err := s.Store.Read(rel); err == nil && cur.Version.Hash == base {
			baseMD5, known = md5Of(cur.Content), true
		}
	}
	f, err := s.Store.Save(rel, base, content)
	if err != nil {
		return nil, err
	}
	if f.Version.Hash != base { // an identical save writes nothing
		s.p.Saved(f.Path, f.Version.Hash, baseMD5, known)
	}
	return f, nil
}

// after settles what a delete or rename of `from` left behind. On success
// the caller says so. On an error the operation normally did not happen and
// the queue is put back; but an error can also come after the file has
// moved (the vault reads the destination back), so a path that is gone is
// treated as gone: this server's own upload of it is taken out of the
// cloud, and the rest is the periodic sync's.
func (s *Synced) failed(held *Suspended, from string) {
	if _, err := s.Store.Stat(from); errors.Is(err, vault.ErrNotFound) {
		held.Gone()
		return
	}
	held.Restore()
}

func (s *Synced) Delete(rel, base string) error {
	held := s.p.Suspend(rel)
	if err := s.Store.Delete(rel, base); err != nil {
		s.failed(held, rel)
		return err
	}
	held.Gone()
	return nil
}

func (s *Synced) Rename(from, to, base string) (*vault.File, error) {
	held := s.p.Suspend(from)
	f, err := s.Store.Rename(from, to, base)
	if err != nil {
		s.failed(held, from)
		return nil, err
	}
	s.moved(held, from, f.Path)
	return f, nil
}

func (s *Synced) RenameDir(from, to string) (string, error) {
	held := s.p.Suspend(from)
	dst, err := s.Store.RenameDir(from, to)
	if err != nil {
		s.failed(held, from)
		return "", err
	}
	s.moved(held, from, dst)
	return dst, nil
}

// moved tells the pusher about a rename, unless nothing moved: the vault
// answers success for a rename onto the same name, and treating that as a
// move would take the note's copy out of the cloud.
func (s *Synced) moved(held *Suspended, from, to string) {
	if key(to) == key(from) {
		held.Restore()
		return
	}
	if _, err := s.Store.Stat(from); err == nil {
		// Still there under the old name (a name that only differs in a
		// way this package does not model): nothing to undo.
		held.Restore()
		return
	}
	held.Moved(to)
}

func (s *Synced) RemoveDir(rel string, entries int) error {
	held := s.p.Suspend(rel)
	if err := s.Store.RemoveDir(rel, entries); err != nil {
		s.failed(held, rel)
		return err
	}
	held.Gone()
	return nil
}
