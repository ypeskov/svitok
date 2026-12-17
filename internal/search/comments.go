package search

import (
	"regexp"
	"strings"
)

// Obsidian comments, %%...%%. The rules are those of the web UI
// (web/src/lib/obsidian/comments.ts), which hides them in the reading view: a
// comment starts at %% anywhere outside code (inline code, a fenced code
// block, after a backslash, the frontmatter) and ends right after the next
// %%, wherever it is; one that is never closed runs to the end of the note.
// The two implementations are held together by testdata/vectors.json and by
// the cases in comments_test.go and comments.test.ts.

// span is a half-open byte range [from, to) that includes both markers.
type span struct{ from, to int }

var frontmatter = regexp.MustCompile(`^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)`)

// An opening or closing fence, possibly inside a quote.
var fenceLine = regexp.MustCompile("^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})([^\n]*)$")

var blankRest = regexp.MustCompile(`^[ \t\r]*$`)

type fence struct {
	ch  byte
	len int
}

func opensFence(line string) (fence, bool) {
	m := fenceLine.FindStringSubmatch(line)
	if m == nil {
		return fence{}, false
	}
	if m[1][0] == '`' && strings.Contains(m[2], "`") {
		return fence{}, false
	}
	return fence{m[1][0], len(m[1])}, true
}

func closesFence(line string, f fence) bool {
	m := fenceLine.FindStringSubmatch(line)
	return m != nil && m[1][0] == f.ch && len(m[1]) >= f.len && blankRest.MatchString(m[2])
}

// closingTicks is the start of a run of exactly run backticks in
// text[from:eol], or -1.
func closingTicks(text string, from, eol, run int) int {
	for j := from; j < eol; j++ {
		if text[j] != '`' {
			continue
		}
		k := 1
		for j+k < len(text) && text[j+k] == '`' {
			k++
		}
		if k == run {
			return j
		}
		j += k - 1
	}
	return -1
}

// comments returns the comments of a note, in order.
func comments(text string) []span {
	start := 0
	if loc := frontmatter.FindStringIndex(text); loc != nil {
		start = loc[1]
	}
	if !strings.Contains(text[start:], "%%") {
		return nil
	}
	var out []span
	n := len(text)
	var open *fence
	p := start
	lineStart := true
	for p < n {
		eol := strings.IndexByte(text[p:], '\n')
		if eol < 0 {
			eol = n
		} else {
			eol += p
		}
		if lineStart {
			line := text[p:eol]
			if open != nil {
				if closesFence(line, *open) {
					open = nil
				}
				p = eol + 1
				continue
			}
			if f, ok := opensFence(line); ok {
				open = &f
				p = eol + 1
				continue
			}
		}
		i := p
		resume := -1
		for i < eol {
			switch c := text[i]; {
			case c == '\\':
				i += 2
			case c == '`':
				run := 1
				for i+run < n && text[i+run] == '`' {
					run++
				}
				if close := closingTicks(text, i+run, eol, run); close >= 0 {
					i = close + run
				} else {
					i += run
				}
			case c == '%' && i+1 < n && text[i+1] == '%':
				close := strings.Index(text[i+2:], "%%")
				if close < 0 {
					return append(out, span{i, n})
				}
				close += i + 2
				out = append(out, span{i, close + 2})
				i = close + 2
				if close >= eol {
					resume = i
				}
			default:
				i++
			}
			if resume >= 0 {
				break
			}
		}
		if resume >= 0 {
			p = resume
			lineStart = false
			continue
		}
		p = eol + 1
		lineStart = true
	}
	return out
}

// inSpans reports whether pos lies in one of spans (sorted).
func inSpans(spans []span, pos int) bool {
	lo, hi := 0, len(spans)-1
	for lo <= hi {
		mid := (lo + hi) / 2
		switch s := spans[mid]; {
		case pos < s.from:
			hi = mid - 1
		case pos >= s.to:
			lo = mid + 1
		default:
			return true
		}
	}
	return false
}
