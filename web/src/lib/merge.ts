import { diff3Merge } from 'node-diff3'

/** Splits text into lines, each keeping its own terminator, so that joining
 *  the pieces gives back the text byte for byte (CRLF, mixed endings and a
 *  missing final newline all survive). */
export function splitLines(text: string): string[] {
  const out: string[] = []
  let start = 0
  for (;;) {
    const nl = text.indexOf('\n', start)
    if (nl < 0) break
    out.push(text.slice(start, nl + 1))
    start = nl + 1
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

export interface Merge {
  /** True if the two sides changed different lines. */
  clean: boolean
  /** The merged text. Where both sides changed the same lines, "mine" is kept. */
  text: string
  /** Number of regions changed by both sides. */
  conflicts: number
}

/** Three-way line merge of two descendants of `base`. */
export function merge3(mine: string, base: string, theirs: string): Merge {
  if (mine === theirs || theirs === base) return { clean: true, text: mine, conflicts: 0 }
  if (mine === base) return { clean: true, text: theirs, conflicts: 0 }
  const regions = diff3Merge(splitLines(mine), splitLines(base), splitLines(theirs), {
    excludeFalseConflicts: true,
  })
  const out: string[] = []
  let conflicts = 0
  for (const r of regions) {
    if (r.ok) out.push(...r.ok)
    else if (r.conflict) {
      conflicts++
      out.push(...r.conflict.a)
    }
  }
  return { clean: conflicts === 0, text: out.join(''), conflicts }
}

/** The smallest single replacement that turns `from` into `to`. */
export function minimalChange(from: string, to: string): { from: number; to: number; insert: string } | null {
  if (from === to) return null
  const max = Math.min(from.length, to.length)
  let start = 0
  while (start < max && from.charCodeAt(start) === to.charCodeAt(start)) start++
  let endFrom = from.length
  let endTo = to.length
  while (endFrom > start && endTo > start && from.charCodeAt(endFrom - 1) === to.charCodeAt(endTo - 1)) {
    endFrom--
    endTo--
  }
  return { from: start, to: endFrom, insert: to.slice(start, endTo) }
}
