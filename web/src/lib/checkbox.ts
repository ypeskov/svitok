import { commentRanges } from './obsidian/comments'
import { splitLines } from './merge'

// Any one character in the brackets makes a task (Obsidian's custom statuses).
const ITEM = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)(\[([^\][\n\r\t])\])?/

interface Line {
  raw: string // with terminator
  indent: number // visual width of the leading whitespace
  blank: boolean
  bullet: string // '' if not a list item
  check: ' ' | 'x' | null // any status other than a space counts as 'x'
}

function width(ws: string): number {
  let w = 0
  for (const c of ws) w += c === '\t' ? 4 - (w % 4) : 1
  return w
}

function parse(raw: string): Line {
  const body = raw.replace(/\r?\n$/, '')
  const m = ITEM.exec(body)
  const lead = /^[ \t]*/.exec(body)![0]
  return {
    raw,
    indent: width(lead),
    blank: body.trim() === '',
    bullet: m ? m[2]! : '',
    check: m && m[4] ? (m[5] === ' ' ? ' ' : 'x') : null,
  }
}

/** Index after the last line belonging to the list item that starts at `i`:
 *  the item line, deeper-indented lines, and blank lines followed by a
 *  deeper-indented line. */
function blockEnd(lines: Line[], i: number): number {
  const indent = lines[i]!.indent
  let end = i + 1
  let j = i + 1
  while (j < lines.length) {
    const l = lines[j]!
    if (l.blank) {
      j++
      continue
    }
    if (l.indent <= indent) break
    j++
    end = j
  }
  return end
}

export interface Toggle {
  text: string
  /** Line (0-based) where the toggled item ended up. */
  line: number
}

/** Toggles the task on `lineNo` (0-based). With `sink`, a task that becomes
 *  checked moves to the top of the checked siblings (to the end of the list
 *  if none is checked), and one that becomes unchecked moves above the first
 *  checked sibling. Only that item (with its nested lines)
 *  moves; nothing else is reordered. Numbered lists are never reordered,
 *  nor is a list that a %%comment%% opens or closes inside. */
export function toggleTask(text: string, lineNo: number, sink = true): Toggle | null {
  const raws = splitLines(text)
  const lines = raws.map(parse)
  const item = lines[lineNo]
  if (!item || item.check === null) return null

  const done = item.check === ' '
  item.raw = item.raw.replace(ITEM, (_m, lead: string, bullet: string, gap: string) => `${lead}${bullet}${gap}[${done ? 'x' : ' '}]`)
  item.check = done ? 'x' : ' '
  const result = (at: number): Toggle => ({ text: lines.map((l) => l.raw).join(''), line: at })
  if (!sink || /\d/.test(item.bullet)) return result(lineNo)

  // Siblings: consecutive item blocks with the same indent, not separated
  // by a blank line or by other content.
  const starts: number[] = [lineNo]
  for (let i = lineNo - 1; i >= 0; i--) {
    const l = lines[i]!
    if (l.blank || l.indent < item.indent) break
    if (l.indent > item.indent) continue
    if (!l.bullet) break
    starts.unshift(i)
  }
  for (let i = blockEnd(lines, lineNo); i < lines.length; i = blockEnd(lines, i)) {
    const l = lines[i]!
    if (l.blank || l.indent !== item.indent || !l.bullet) break
    starts.push(i)
  }
  const first = starts[0]!
  const last = blockEnd(lines, starts[starts.length - 1]!)
  // A comment that runs across a line break of this list: the reading view
  // hides part of the list, and moving an item could carry it into the
  // comment, out of sight, or a hidden one out of it. Toggle in place.
  let from = 0
  for (let i = 0; i < first; i++) from += raws[i]!.length
  let to = from
  for (let i = first; i < last; i++) to += raws[i]!.length
  if (commentRanges(text).some((c) => c.from < to && c.to > from && text.slice(c.from, c.to).includes('\n'))) return result(lineNo)
  const blocks = starts.map((s) => lines.slice(s, blockEnd(lines, s)))
  const pos = starts.indexOf(lineNo)
  const me = blocks[pos]!

  // Where the item goes among its siblings (index in the list without it):
  // a newly checked item to the top of the checked ones, or to the end if
  // there are none; a newly unchecked item up to just above the checked
  // ones, if it was below any.
  const others = blocks.filter((_b, i) => i !== pos)
  const firstDone = others.findIndex((b) => b[0]!.check === 'x')
  let dest: number
  if (done) dest = firstDone >= 0 ? firstDone : others.length
  else dest = firstDone >= 0 && firstDone < pos ? firstDone : pos
  if (dest === pos) return result(lineNo)

  // The last line of the file may lack a terminator; keep that property on
  // whichever line ends up last.
  const tail = lines[last - 1]!
  const eol = /\r\n$/.test(lines[first]!.raw) ? '\r\n' : '\n'
  const unterminated = !tail.raw.endsWith('\n')
  if (unterminated) tail.raw += eol

  blocks.splice(pos, 1)
  blocks.splice(dest, 0, me)
  const reordered = blocks.flat()
  if (unterminated) {
    const end = reordered[reordered.length - 1]!
    end.raw = end.raw.replace(/\r?\n$/, '')
  }
  lines.splice(first, last - first, ...reordered)
  return result(lines.indexOf(item))
}
