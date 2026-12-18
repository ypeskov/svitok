/** Obsidian-style link resolution over the list of files in the vault. */

export interface WikiLink {
  target: string // file part; '' means "this note"
  heading: string // text after '#', without a leading '^'
  block: boolean // the subpath is a block reference (#^id)
  alias: string
}

export function parseWikilink(inner: string): WikiLink {
  let body = inner
  let alias = ''
  const bar = inner.search(/\\?\|/)
  if (bar >= 0) {
    body = inner.slice(0, bar)
    alias = inner.slice(bar + (inner[bar] === '\\' ? 2 : 1)).trim()
  }
  let target = body
  let heading = ''
  const hash = body.indexOf('#')
  if (hash >= 0) {
    target = body.slice(0, hash)
    heading = body.slice(hash + 1).trim()
  }
  const block = heading.startsWith('^')
  return { target: target.trim(), heading: block ? heading.slice(1) : heading, block, alias }
}

const key = (s: string) => s.normalize('NFC').toLowerCase()
const stripMd = (s: string) => (/\.md$/i.test(s) ? s.slice(0, -3) : s)
export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1)
export const dirName = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
export const isMarkdown = (p: string) => /\.md$/i.test(p)
/** A file the page shows as a picture, from the address of its bytes. */
export const isImage = (p: string) => /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(p)
/** A file the page draws with pdf.js (components/PdfView.tsx). */
export const isPdf = (p: string) => /\.pdf$/i.test(p)
export const noteTitle = (p: string) => stripMd(baseName(p))

export interface LinkIndex {
  byPath: Map<string, string> // folded path, with and without ".md" -> real path
  byBase: Map<string, string[]> // folded file name without ".md" -> real paths
}

export function buildLinkIndex(files: string[]): LinkIndex {
  const byPath = new Map<string, string>()
  const byBase = new Map<string, string[]>()
  for (const p of files) byPath.set(key(p), p)
  for (const p of files) {
    if (isMarkdown(p)) {
      const k = key(stripMd(p))
      if (!byPath.has(k)) byPath.set(k, p)
    }
    const b = key(noteTitle(p))
    const list = byBase.get(b)
    if (list) list.push(p)
    else byBase.set(b, [p])
  }
  return { byPath, byBase }
}

const depth = (p: string) => p.split('/').length

/** Resolves a link target written in `source` to a file path, or null.
 *
 *  Order, following Obsidian: an exact path from the vault root; a path
 *  relative to the linking note's folder; then any file whose path ends with
 *  the target. Among several candidates: the one in the linking note's
 *  folder, then the one closest to the root, then alphabetical. */
export function resolveLink(index: LinkIndex, target: string, source: string): string | null {
  let t = target.trim().replace(/\\/g, '/')
  if (t === '') return source
  if (t.startsWith('/')) t = t.slice(1)
  while (t.startsWith('./')) t = t.slice(2)
  const exact = index.byPath.get(key(t))
  if (exact) return exact
  const here = dirName(source)
  if (here) {
    const rel = index.byPath.get(key(here + '/' + t))
    if (rel) return rel
  }
  let candidates = index.byBase.get(key(noteTitle(t))) ?? []
  if (t.includes('/')) {
    const suffix = '/' + key(stripMd(t))
    candidates = candidates.filter((p) => ('/' + key(stripMd(p))).endsWith(suffix))
  } else if (!isMarkdown(t) && /\.[a-z0-9]+$/i.test(t)) {
    // "photo.jpg" must not match the note "photo.jpg.md" by accident.
    const exactName = candidates.filter((p) => key(baseName(p)) === key(t))
    if (exactName.length) candidates = exactName
  }
  if (candidates.length === 0) return null
  return [...candidates].sort((a, b) => {
    const sameA = dirName(a) === here ? 0 : 1
    const sameB = dirName(b) === here ? 0 : 1
    return sameA - sameB || depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0)
  })[0]!
}

/** The shortest link text that resolves to `path` from anywhere: the bare
 *  name if it is unique in the vault, the full path otherwise. */
export function shortestLink(index: LinkIndex, path: string): string {
  const name = isMarkdown(path) ? noteTitle(path) : baseName(path)
  const same = index.byBase.get(key(noteTitle(path))) ?? []
  return same.length <= 1 ? name : stripMd(path)
}

const WIKILINK = /(!?\[\[)([^[\]|#\\\n]*)((?:#[^[\]|\n]*)?(?:\\?\|[^[\]\n]*)?\]\])/g

/** Rewrites wikilink targets: `map` gets a target as written (trimmed) and
 *  returns the new one, or null to leave the link alone. Headings, aliases
 *  and the embed mark are kept; fenced code blocks and inline code are not
 *  touched. Every other byte stays as it is. */
export function rewriteLinks(text: string, map: (target: string) => string | null): { text: string; count: number } {
  let count = 0
  let fence: string | null = null
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const f = /^\s*(`{3,}|~{3,})/.exec(line)
    if (f) {
      if (fence === null) fence = f[1]![0]!
      else if (f[1]![0] === fence) fence = null
      continue
    }
    if (fence !== null || !line.includes('[[')) continue
    lines[i] = line.replace(WIKILINK, (whole, open: string, target: string, rest: string, offset: number) => {
      // Inside inline code: an odd number of backticks before the link.
      let ticks = 0
      for (let k = 0; k < offset; k++) if (line.charCodeAt(k) === 96) ticks++
      if (ticks % 2 === 1) return whole
      const next = map(target.trim())
      if (next === null || next === target.trim()) return whole
      count++
      return open + next + rest
    })
  }
  return { text: lines.join('\n'), count }
}

/** After files moved (`moved`: old path -> new path), finds the links that
 *  no longer lead where they led and says what to write instead.
 *
 *  `notes` lists every note's link targets as they were before the move.
 *  The result maps a note (by its new path) to { old target -> new target }. */
export function planLinkRepair(
  notes: { path: string; targets: string[] }[],
  before: LinkIndex,
  after: LinkIndex,
  moved: Map<string, string>,
): Map<string, Map<string, string>> {
  const plan = new Map<string, Map<string, string>>()
  for (const note of notes) {
    const source = moved.get(note.path) ?? note.path
    for (const target of note.targets) {
      const was = resolveLink(before, target, note.path)
      if (was === null || was === note.path) continue
      const want = moved.get(was) ?? was
      if (resolveLink(after, target, source) === want) continue
      let next = shortestLink(after, want)
      if (resolveLink(after, next, source) !== want) next = isMarkdown(want) ? stripMd(want) : want
      if (resolveLink(after, next, source) !== want) continue // cannot be expressed; leave it
      let fixes = plan.get(source)
      if (!fixes) plan.set(source, (fixes = new Map()))
      fixes.set(target, next)
    }
  }
  return plan
}
