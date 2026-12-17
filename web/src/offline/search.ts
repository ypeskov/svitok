/** Full-text search and backlinks over the offline copy. A port of
 *  internal/search/search.go: the same rules, so that the results do not
 *  depend on whether the server could be reached. The two are held together
 *  by internal/search/testdata/vectors.json, which both test suites read. */
import type { Backlink, SearchHit } from '../api'
import { commentRanges, inSpans } from '../lib/obsidian/comments'

export interface SearchFile {
  path: string
  size: number
  /** undefined: not a text file, or its text is not in the copy. */
  content?: string
}

const MAX_TEXT_SIZE = 2 << 20
const MAX_RESULTS = 60
const MAX_SNIPPETS = 3
const SNIPPET_RUNES = 160

// What Go's unicode.IsSpace accepts: strings.Fields and strings.TrimSpace
// are defined by it. JavaScript's \s differs (it has U+FEFF, lacks U+0085).
const SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const FIELDS = new RegExp(`[^${SPACE}]+`, 'g')
const TRIM = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, 'g')
const trimSpace = (s: string) => s.replace(TRIM, '')

/** NFC, lower case, the way Go's strings.ToLower does it: one code point
 *  at a time. String.toLowerCase looks at the context (a final sigma) and
 *  maps U+0130 to two code points; Go does neither. */
export function fold(s: string): string {
  s = s.normalize('NFC')
  // Nothing but ASCII and Cyrillic, the usual case: the two agree.
  if (!/[\u0130\u03a3]/.test(s)) return s.toLowerCase()
  let out = ''
  for (const c of s) out += c === '\u0130' ? 'i' : c.toLowerCase()
  return out
}

const ext = (p: string) => {
  const name = p.slice(p.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot).toLowerCase()
}
const searchable = (p: string) => ['.md', '.markdown', '.txt'].includes(ext(p))

const text = (f: SearchFile): string | null => (!searchable(f.path) || f.size > MAX_TEXT_SIZE || f.content === undefined ? null : f.content)

/** Order of the bytes of the UTF-8 form, which is the order of code points. */
function byCodePoint(a: string, b: string): number {
  const ia = a[Symbol.iterator]()
  const ib = b[Symbol.iterator]()
  for (;;) {
    const x = ia.next()
    const y = ib.next()
    if (x.done || y.done) return x.done ? (y.done ? 0 : -1) : 1
    const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!
    if (d !== 0) return d
  }
}

/** Number of code points in the first `units` UTF-16 units of s. */
const runesBefore = (s: string, units: number) => [...s.slice(0, units)].length

/** Cuts a line to about SNIPPET_RUNES code points around code point `at`. */
function shorten(line: string, at: number): string {
  line = line.replace(/\r+$/, '')
  const r = [...line]
  if (r.length <= SNIPPET_RUNES) return trimSpace(line)
  const start = Math.max(at - Math.floor(SNIPPET_RUNES / 3), 0)
  const end = Math.min(start + SNIPPET_RUNES, r.length)
  let out = trimSpace(r.slice(start, end).join(''))
  if (start > 0) out = '…' + out
  if (end < r.length) out += '…'
  return out
}

export function searchLocal(files: SearchFile[], query: string): SearchHit[] {
  const terms = fold(query).match(FIELDS) ?? []
  if (terms.length === 0) return []
  const hits: SearchHit[] = []
  for (const f of files) {
    const name = fold(f.path)
    const h: SearchHit = { path: f.path, nameMatch: terms.every((t) => name.includes(t)), count: 0, snippets: [] }
    const body = text(f)
    if (body !== null) {
      const folded = fold(body)
      if (terms.every((t) => folded.includes(t) || name.includes(t))) {
        const lines = body.split('\n')
        folded.split('\n').forEach((fl, i) => {
          let at = -1
          for (const t of terms) {
            const j = fl.indexOf(t)
            if (j >= 0) {
              at = runesBefore(fl, j)
              break
            }
          }
          if (at < 0) return
          h.count++
          if (h.snippets.length < MAX_SNIPPETS && i < lines.length) h.snippets.push({ line: i + 1, text: shorten(lines[i]!, at) })
        })
      }
    }
    if (h.nameMatch || h.count > 0) hits.push(h)
  }
  hits.sort((a, b) => (a.nameMatch !== b.nameMatch ? (a.nameMatch ? -1 : 1) : a.count !== b.count ? b.count - a.count : byCodePoint(a.path, b.path)))
  return hits.slice(0, MAX_RESULTS)
}

const WIKILINK = /\[\[([^[\]|#\n]*)(?:#[^[\]|\n]*)?(?:\|[^[\]\n]*)?\]\]/g

/** The comparable file name of a link target or a path: last component,
 *  without ".md", folded. */
function baseKey(p: string): string {
  let b = pathBase(trimSpace(p))
  if (b.slice(-3).toLowerCase() === '.md' && ext(b) === '.md') b = b.slice(0, -3)
  return fold(b)
}

/** Go's path.Base. */
function pathBase(p: string): string {
  if (p === '') return '.'
  p = p.replace(/\/+$/, '')
  if (p === '') return '/'
  return p.slice(p.lastIndexOf('/') + 1)
}

export function backlinksLocal(files: SearchFile[], rel: string): Backlink[] {
  const want = baseKey(rel)
  const wantFull = fold(pathBase(rel))
  const out: Backlink[] = []
  for (const f of files) {
    if (f.path === rel || ext(f.path) !== '.md') continue
    const body = text(f)
    if (body === null || !body.includes('[[')) continue
    // A link inside a %%comment%% is not a link, as in Obsidian.
    const hidden = commentRanges(body)
    let at = 0
    body.split('\n').forEach((line, i) => {
      const lineAt = at
      at += line.length + 1
      if (!line.includes('[[')) return
      for (const m of line.matchAll(WIKILINK)) {
        if (inSpans(hidden, lineAt + m.index)) continue
        const target = trimSpace(m[1] ?? '')
        if (target === '') continue
        const k = baseKey(target)
        if (k !== want && k !== wantFull) continue
        out.push({ path: f.path, target, line: i + 1, text: shorten(line, runesBefore(line, m.index)) })
      }
    })
  }
  out.sort((a, b) => byCodePoint(a.path, b.path) || a.line - b.line)
  return out
}
