/** The file list the user sees while changes wait to be sent: the server's
 *  list with notes created on this device added and deleted ones hidden. */
import type { Entry } from '../api'
import type { OutboxEntry } from './outbox'

export function overlayTree(entries: Entry[], outbox: OutboxEntry[]): Entry[] {
  if (outbox.length === 0) return entries
  const hidden = new Set(outbox.filter((e) => e.kind === 'delete').map((e) => e.path))
  const out = entries.filter((e) => e.dir || !hidden.has(e.path))
  const have = new Set(out.map((e) => e.path))
  for (const e of outbox) {
    if (e.kind !== 'create' || have.has(e.path)) continue
    out.push({ path: e.path, dir: false, size: new TextEncoder().encode(e.text).length, mtimeNs: e.updatedAt * 1e6 })
    have.add(e.path)
  }
  return out
}

/** Whether a new name would collide with an existing one the way the
 *  server compares names: ignoring case and Unicode normalization. */
export function nameTaken(entries: Entry[], path: string): boolean {
  const key = (p: string) => p.normalize('NFC').toLowerCase()
  const want = key(path)
  return entries.some((e) => key(e.path) === want)
}
