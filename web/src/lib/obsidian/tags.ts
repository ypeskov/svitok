/** Obsidian tags: `#tag`, nested `#area/sub`, and the `tags` property.
 *
 *  A tag starts with `#` at the start of a line or after whitespace and
 *  runs up to whitespace or punctuation; letters of any script, digits,
 *  `_`, `-`, `/` and emoji belong to it. It must contain something other
 *  than digits: `#1984` is not a tag, `#y1984` is. Tags are compared
 *  without regard to case. Shared by the reading view and live preview, so
 *  that both see the same tags. */

// ASCII punctuation and symbols other than _ - /, and Unicode punctuation.
const STOP = /[\s!"#$%&'()*+,.:;<=>?@[\\\]^`{|}~\p{P}]/u
const KEEP = /[_\-/]/

/** Is `c` (one code point) part of a tag? */
function inTag(c: string): boolean {
  return KEEP.test(c) || !STOP.test(c)
}

/** The tag that starts at `pos` in `text` (where `text[pos]` is `#`), as
 *  its name without `#` and its length with it; null if there is none. */
export function tagAt(text: string, pos: number): { name: string; length: number } | null {
  if (text.charCodeAt(pos) !== 35) return null
  if (pos > 0 && !/\s/.test(text[pos - 1]!)) return null
  let end = pos + 1
  while (end < text.length) {
    const cp = text.codePointAt(end)!
    const c = String.fromCodePoint(cp)
    if (!inTag(c)) break
    end += c.length
  }
  const name = text.slice(pos + 1, end)
  if (!/[^\d/]/.test(name)) return null
  return { name, length: end - pos }
}

/** Every tag in a line of text, with its offset. */
export function tagsIn(line: string): { from: number; name: string; length: number }[] {
  const out: { from: number; name: string; length: number }[] = []
  for (let i = line.indexOf('#'); i >= 0; i = line.indexOf('#', i + 1)) {
    const t = tagAt(line, i)
    if (t) {
      out.push({ from: i, ...t })
      i += t.length - 1
    }
  }
  return out
}

/** The tags listed in the `tags` (or `tag`) property of a frontmatter
 *  block: `tags: [a, b]`, `tags: a, b`, `tags: a b`, or a YAML list on the
 *  lines below. A leading `#` and quotes are dropped. */
export function frontmatterTags(yaml: string): string[] {
  const lines = yaml.split(/\r?\n/)
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^(tags?)[ \t]*:[ \t]*(.*?)[ \t]*$/i.exec(lines[i]!)
    if (!m) continue
    let values: string[]
    const rest = m[2]!
    if (rest === '') {
      values = []
      for (let j = i + 1; j < lines.length; j++) {
        const item = /^[ \t]*-[ \t]*(.*?)[ \t]*$/.exec(lines[j]!)
        if (!item) break
        values.push(item[1]!)
      }
    } else if (rest.startsWith('[')) {
      values = rest.replace(/^\[|\]$/g, '').split(',')
    } else {
      values = rest.split(/[,\s]+/)
    }
    for (let v of values) {
      v = v.trim().replace(/^(["'])(.*)\1$/, '$2').trim().replace(/^#/, '')
      if (v !== '' && /[^\d/]/.test(v) && !out.includes(v)) out.push(v)
    }
  }
  return out
}
