package vault

import "errors"

// Errors returned by the vault layer. Callers above this package never see
// raw filesystem errors for the expected cases.
var (
	ErrNotFound    = errors.New("vault: not found")
	ErrConflict    = errors.New("vault: version conflict")
	ErrExists      = errors.New("vault: name already taken")
	ErrInvalidPath = errors.New("vault: invalid path")
	ErrExcluded    = errors.New("vault: path is excluded")
	ErrAmbiguous   = errors.New("vault: several files differ only by Unicode normalization")
	ErrNotRegular  = errors.New("vault: not a regular file")
	ErrTooLarge    = errors.New("vault: file too large")
	ErrProtected   = errors.New("vault: folder contains paths this server does not show")
)

// ConflictError is returned when the file on disk is not the version the
// caller based its operation on. Current is the disk state at the time of
// the check, or nil when the file no longer exists.
type ConflictError struct {
	Current *File
}

func (e *ConflictError) Error() string { return ErrConflict.Error() }

func (e *ConflictError) Is(target error) bool { return target == ErrConflict }
