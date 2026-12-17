package vault

import (
	"strings"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

// TempPrefix and TempSuffix frame the names of our own temporary files.
// Dot-prefixed so that Obsidian Sync and the indexers do not treat them as
// notes.
const (
	TempPrefix = ".svitok-"
	TempSuffix = ".tmp"
)

// oldTempPrefix is what TempPrefix was before the project was renamed. Only
// crash recovery looks for it: a temp file left by the old binary can hold
// somebody's version of a note.
const oldTempPrefix = ".vwui-"

// isOwnTemp reports whether name is a temp file of this program, under its
// present or its former name.
func isOwnTemp(name string) bool {
	return strings.HasSuffix(name, TempSuffix) &&
		(strings.HasPrefix(name, TempPrefix) || strings.HasPrefix(name, oldTempPrefix))
}

// DefaultExcluded is the default list of paths hidden from the UI and
// refused by the API.
var DefaultExcluded = []string{".obsidian", ".trash"}

var folder = cases.Fold()

// NameKey is the identity of a name for collision purposes: two names with
// the same key are the same link target to Obsidian (NFC, case-folded).
func NameKey(s string) string { return folder.String(norm.NFC.String(s)) }

// Policy decides which paths exist as far as the UI is concerned.
type Policy struct {
	excluded []string // NameKey form, no leading or trailing slash
}

// NewPolicy builds a policy from a list of excluded paths (folders or single
// files, relative to the vault root).
func NewPolicy(excluded []string) Policy {
	p := Policy{}
	for _, e := range excluded {
		e = strings.Trim(strings.TrimSpace(e), "/")
		if e != "" {
			p.excluded = append(p.excluded, NameKey(e))
		}
	}
	return p
}

// split validates a client-supplied relative path and returns its components.
func split(rel string) ([]string, error) {
	if rel == "" || !utf8.ValidString(rel) || strings.ContainsRune(rel, 0) || strings.HasPrefix(rel, "/") {
		return nil, ErrInvalidPath
	}
	comps := strings.Split(rel, "/")
	for _, c := range comps {
		if c == "" || c == "." || c == ".." || strings.ContainsRune(c, '\\') || len(c) > 255 {
			return nil, ErrInvalidPath
		}
	}
	return comps, nil
}

// transient reports names used as temporary files by the other writers on
// the production server (see DESIGN.md); they are never notes.
func transient(name string) bool {
	return strings.HasSuffix(name, ".tmp") || strings.Contains(name, ".tmp.")
}

// hiddenName reports whether a single path component is invisible to the UI.
func hiddenName(name string) bool {
	return strings.HasPrefix(name, ".") || transient(name)
}

// Excluded reports whether rel (already split-valid) is hidden: a dot or
// transient component anywhere, or a configured excluded prefix.
func (p Policy) Excluded(comps []string) bool {
	for _, c := range comps {
		if hiddenName(c) {
			return true
		}
	}
	return p.excludedByList(comps)
}

func (p Policy) excludedByList(comps []string) bool {
	key := NameKey(strings.Join(comps, "/"))
	for _, e := range p.excluded {
		if key == e || strings.HasPrefix(key, e+"/") {
			return true
		}
	}
	return false
}

func normNFC(s string) string { return norm.NFC.String(s) }
