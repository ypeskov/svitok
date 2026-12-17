/** Obsidian comments, `%%...%%`, and the frontmatter they never start in.
 *
 *  The rules, shared by the reading view, live preview and backlinks (and
 *  by internal/search/comments.go, which must give the same ranges):
 *
 *  - A comment starts at `%%` anywhere outside code and ends right after
 *    the next `%%`, on the same line or any later one. Between the two
 *    nothing counts: a fence, inline code or a wikilink inside a comment
 *    is just comment text, and the first `%%` closes it.
 *  - Outside comments, `%%` in inline code, in a fenced code block or
 *    after a backslash (`\%%`) does not start one.
 *  - A comment that is never closed runs to the end of the note.
 *  - Frontmatter is not Markdown: nothing in it starts a comment.
 *
 *  Indented code blocks (four spaces) are not recognised as code here, and
 *  inline code is looked for on one line only. */

export interface Span {
  from: number
  to: number
}

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/

/** Length of the YAML frontmatter block at the start of `text`, 0 if none. */
export function frontmatterLength(text: string): number {
  const m = FRONTMATTER.exec(text)
  return m ? m[0].length : 0
}

/** The frontmatter block: its whole text and its inner part. */
export function matchFrontmatter(text: string): RegExpExecArray | null {
  return FRONTMATTER.exec(text)
}

// An opening fence, possibly inside a quote; group 2 is the info string.
const FENCE_OPEN = /^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})([^\n]*)$/

interface Fence {
  ch: string
  len: number
}

function opens(line: string): Fence | null {
  const m = FENCE_OPEN.exec(line)
  if (!m) return null
  const mark = m[1]!
  if (mark[0] === '`' && m[2]!.includes('`')) return null
  return { ch: mark[0]!, len: mark.length }
}

function closes(line: string, f: Fence): boolean {
  const m = FENCE_OPEN.exec(line)
  return !!m && m[1]![0] === f.ch && m[1]!.length >= f.len && /^[ \t\r]*$/.test(m[2]!)
}

/** The comments in `text` as ranges that include both markers. Scanning
 *  starts at `start` (pass the frontmatter length to skip it); 0 by default
 *  skips the frontmatter at the start of `text` if there is one. */
export function commentRanges(text: string, start = frontmatterLength(text)): Span[] {
  const out: Span[] = []
  const n = text.length
  if (!text.includes('%%', start)) return out
  let fence: Fence | null = null
  let p = start
  let lineStart = true
  while (p < n) {
    let eol = text.indexOf('\n', p)
    if (eol < 0) eol = n
    if (lineStart) {
      const line = text.slice(p, eol)
      if (fence) {
        if (closes(line, fence)) fence = null
        p = eol + 1
        continue
      }
      const f = opens(line)
      if (f) {
        fence = f
        p = eol + 1
        continue
      }
    }
    let i = p
    let resume = -1
    while (i < eol) {
      const c = text.charCodeAt(i)
      if (c === 92) {
        // backslash: the next character is literal
        i += 2
        continue
      }
      if (c === 96) {
        let run = 1
        while (text.charCodeAt(i + run) === 96) run++
        const close = closingTicks(text, i + run, eol, run)
        i = close >= 0 ? close + run : i + run
        continue
      }
      if (c === 37 && text.charCodeAt(i + 1) === 37) {
        const close = text.indexOf('%%', i + 2)
        if (close < 0) {
          out.push({ from: i, to: n })
          return out
        }
        out.push({ from: i, to: close + 2 })
        i = close + 2
        if (close >= eol) {
          // Ended on a later line: go on from there, in the middle of it.
          resume = i
          break
        }
        continue
      }
      i++
    }
    if (resume >= 0) {
      p = resume
      lineStart = false
      continue
    }
    p = eol + 1
    lineStart = true
  }
  return out
}

/** Start of a run of exactly `run` backticks in [from, eol), or -1. */
function closingTicks(text: string, from: number, eol: number, run: number): number {
  for (let j = from; j < eol; j++) {
    if (text.charCodeAt(j) !== 96) continue
    let k = 1
    while (text.charCodeAt(j + k) === 96) k++
    if (k === run) return j
    j += k - 1
  }
  return -1
}

/** `text` with every comment cut out except its line breaks, so that the
 *  lines after a comment keep their numbers. */
export function stripComments(text: string, start?: number): string {
  const spans = commentRanges(text, start)
  if (spans.length === 0) return text
  let out = ''
  let pos = 0
  for (const s of spans) {
    out += text.slice(pos, s.from) + text.slice(s.from, s.to).replace(/[^\n]+/g, '')
    pos = s.to
  }
  return out + text.slice(pos)
}

/** Is `pos` inside one of `spans` (sorted, as commentRanges returns them)? */
export function inSpans(spans: readonly Span[], pos: number): boolean {
  let lo = 0
  let hi = spans.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const s = spans[mid]!
    if (pos < s.from) hi = mid - 1
    else if (pos >= s.to) lo = mid + 1
    else return true
  }
  return false
}
