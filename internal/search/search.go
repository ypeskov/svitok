// Package search answers full-text and backlink queries by scanning the
// vault on every request. Nothing is cached: the disk is the source of truth
// and a personal vault (a few thousand notes, a few megabytes) is scanned
// from the page cache in tens of milliseconds.
package search

import (
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"

	"github.com/ypeskov/svitok/internal/vault"
)

const (
	maxTextSize  = 2 << 20 // larger files are matched by name only
	maxResults   = 60
	maxSnippets  = 3
	snippetRunes = 160
	workers      = 4
)

// Store is what the scanner needs from the vault layer.
type Store interface {
	Read(rel string) (*vault.File, error)
	Walk(fn func(vault.Entry)) error
}

// Searcher scans a Store.
type Searcher struct{ store Store }

// New returns a Searcher over store.
func New(store Store) *Searcher { return &Searcher{store: store} }

// Snippet is one matching line.
type Snippet struct {
	Line int    // 1-based
	Text string // the line, shortened around the match
}

// Hit is one matching file.
type Hit struct {
	Path      string
	NameMatch bool // every term occurs in the path
	Count     int  // matching lines
	Snippets  []Snippet
}

// Backlink is one wikilink whose target has the requested file name. The
// caller decides whether it really resolves to the requested note.
type Backlink struct {
	Path   string // the note containing the link
	Target string // link target as written, without heading and alias
	Line   int
	Text   string
}

// fold makes text comparable: NFC, lower case.
func fold(s string) string {
	if !norm.NFC.IsNormalString(s) {
		s = norm.NFC.String(s)
	}
	return strings.ToLower(s)
}

func searchable(p string) bool {
	switch strings.ToLower(path.Ext(p)) {
	case ".md", ".markdown", ".txt":
		return true
	}
	return false
}

// files lists visible regular files.
func (s *Searcher) files() ([]vault.Entry, error) {
	var out []vault.Entry
	err := s.store.Walk(func(e vault.Entry) {
		if !e.Dir {
			out = append(out, e)
		}
	})
	return out, err
}

// scan calls fn for every file from several goroutines.
func scan(entries []vault.Entry, fn func(vault.Entry)) {
	ch := make(chan vault.Entry)
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for e := range ch {
				fn(e)
			}
		}()
	}
	for _, e := range entries {
		ch <- e
	}
	close(ch)
	wg.Wait()
}

func (s *Searcher) text(e vault.Entry) (string, bool) {
	if !searchable(e.Path) || e.Size > maxTextSize {
		return "", false
	}
	f, err := s.store.Read(e.Path)
	if err != nil || !utf8.Valid(f.Content) {
		return "", false
	}
	return string(f.Content), true
}

// shorten cuts a line to about snippetRunes runes around rune index at.
func shorten(line string, at int) string {
	line = strings.TrimRight(line, "\r")
	r := []rune(line)
	if len(r) <= snippetRunes {
		return strings.TrimSpace(line)
	}
	start := max(at-snippetRunes/3, 0)
	end := min(start+snippetRunes, len(r))
	out := strings.TrimSpace(string(r[start:end]))
	if start > 0 {
		out = "…" + out
	}
	if end < len(r) {
		out += "…"
	}
	return out
}

// Search returns files in which every whitespace-separated term of query
// occurs, in the path or in the text, ignoring case.
func (s *Searcher) Search(query string) ([]Hit, error) {
	terms := strings.Fields(fold(query))
	if len(terms) == 0 {
		return []Hit{}, nil
	}
	entries, err := s.files()
	if err != nil {
		return nil, err
	}
	var mu sync.Mutex
	hits := []Hit{}
	scan(entries, func(e vault.Entry) {
		name := fold(e.Path)
		nameMatch := true
		for _, t := range terms {
			if !strings.Contains(name, t) {
				nameMatch = false
				break
			}
		}
		h := Hit{Path: e.Path, NameMatch: nameMatch}
		if body, ok := s.text(e); ok {
			folded := fold(body)
			all := true
			for _, t := range terms {
				if !strings.Contains(folded, t) && !strings.Contains(name, t) {
					all = false
					break
				}
			}
			if all {
				lines := strings.Split(body, "\n")
				for i, fl := range strings.Split(folded, "\n") {
					at := -1
					for _, t := range terms {
						if j := strings.Index(fl, t); j >= 0 {
							at = utf8.RuneCountInString(fl[:j])
							break
						}
					}
					if at < 0 {
						continue
					}
					h.Count++
					if len(h.Snippets) < maxSnippets && i < len(lines) {
						h.Snippets = append(h.Snippets, Snippet{Line: i + 1, Text: shorten(lines[i], at)})
					}
				}
			}
		}
		if h.NameMatch || h.Count > 0 {
			mu.Lock()
			hits = append(hits, h)
			mu.Unlock()
		}
	})
	sort.Slice(hits, func(i, j int) bool {
		a, b := hits[i], hits[j]
		if a.NameMatch != b.NameMatch {
			return a.NameMatch
		}
		if a.Count != b.Count {
			return a.Count > b.Count
		}
		return a.Path < b.Path
	})
	if len(hits) > maxResults {
		hits = hits[:maxResults]
	}
	return hits, nil
}

// wikilink matches [[target]], [[target#heading]], [[target|alias]] and the
// embed form ![[...]]. Group 1 is the target without heading and alias.
var wikilink = regexp.MustCompile(`\[\[([^\[\]|#\n]*)(?:#[^\[\]|\n]*)?(?:\|[^\[\]\n]*)?\]\]`)

// baseKey is the comparable file name of a link target or a path: last
// component, without ".md", folded.
func baseKey(p string) string {
	b := path.Base(strings.TrimSpace(p))
	if strings.EqualFold(path.Ext(b), ".md") {
		b = b[:len(b)-3]
	}
	return fold(b)
}

// Backlinks returns the wikilinks in other notes whose target has the same
// file name as rel. Links inside %%comments%% do not count; the text of a
// comment is still found by Search.
func (s *Searcher) Backlinks(rel string) ([]Backlink, error) {
	entries, err := s.files()
	if err != nil {
		return nil, err
	}
	want := baseKey(rel)
	// A link to a non-markdown file is written with its extension.
	wantFull := fold(path.Base(rel))
	var mu sync.Mutex
	out := []Backlink{}
	scan(entries, func(e vault.Entry) {
		if e.Path == rel || !strings.EqualFold(path.Ext(e.Path), ".md") {
			return
		}
		body, ok := s.text(e)
		if !ok || !strings.Contains(body, "[[") {
			return
		}
		var found []Backlink
		// A link inside a %%comment%% is not a link, as in Obsidian.
		hidden := comments(body)
		at := 0 // byte offset of the line
		for i, line := range strings.Split(body, "\n") {
			lineAt := at
			at += len(line) + 1
			if !strings.Contains(line, "[[") {
				continue
			}
			for _, m := range wikilink.FindAllStringSubmatchIndex(line, -1) {
				if inSpans(hidden, lineAt+m[0]) {
					continue
				}
				target := strings.TrimSpace(line[m[2]:m[3]])
				if target == "" {
					continue
				}
				if k := baseKey(target); k != want && k != wantFull {
					continue
				}
				found = append(found, Backlink{
					Path: e.Path, Target: target, Line: i + 1,
					Text: shorten(line, utf8.RuneCountInString(line[:m[0]])),
				})
			}
		}
		if len(found) > 0 {
			mu.Lock()
			out = append(out, found...)
			mu.Unlock()
		}
	})
	sort.Slice(out, func(i, j int) bool {
		if out[i].Path != out[j].Path {
			return out[i].Path < out[j].Path
		}
		return out[i].Line < out[j].Line
	})
	return out, nil
}

// NoteLinks is the set of wikilink targets written in one note.
type NoteLinks struct {
	Path    string
	Targets []string // as written, without heading and alias; no duplicates
}

// Links returns the wikilink targets of every note that has any.
func (s *Searcher) Links() ([]NoteLinks, error) {
	entries, err := s.files()
	if err != nil {
		return nil, err
	}
	var mu sync.Mutex
	out := []NoteLinks{}
	scan(entries, func(e vault.Entry) {
		if !strings.EqualFold(path.Ext(e.Path), ".md") {
			return
		}
		body, ok := s.text(e)
		if !ok || !strings.Contains(body, "[[") {
			return
		}
		seen := map[string]bool{}
		var targets []string
		for _, m := range wikilink.FindAllStringSubmatch(body, -1) {
			if t := strings.TrimSpace(m[1]); t != "" && !seen[t] {
				seen[t] = true
				targets = append(targets, t)
			}
		}
		if len(targets) > 0 {
			mu.Lock()
			out = append(out, NoteLinks{Path: e.Path, Targets: targets})
			mu.Unlock()
		}
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}
