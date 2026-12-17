/** Sends the changes made on this device (the outbox) to the server.
 *
 *  Nothing here is a new way of writing. Every entry goes out as the save
 *  or delete the editor would have made, naming the version it was based
 *  on, and the server decides. When the note moved on meanwhile, the answer
 *  carries the current version and the same three-way merge the editor uses
 *  is applied; what cannot be merged stays in the outbox for the user.
 *
 *  A note that is open in an editor (in any tab) is left alone: its editor
 *  holds the lock on it and does all of this itself, with the user
 *  watching. */
import type { FileDTO, Version } from '../api'
import type { Snapshot } from '../doc'
import { merge3 } from '../lib/merge'
import { dirName } from '../lib/links'
import { docLock, type Locks } from './locks'
import { addTried, type Outbox, type OutboxEntry } from './outbox'

export interface SyncApi {
  save(path: string, content: string, base: string): Promise<{ path: string; version: Version }>
  remove(path: string, base: string): Promise<void>
  mkdir(path: string): Promise<void>
}

export interface SyncDeps {
  api: SyncApi
  outbox: Outbox
  locks: Locks
  /** Told what the server holds now, to keep the offline copy in step. */
  stored?(f: FileDTO): Promise<void> | void
  removed?(path: string): Promise<void> | void
}

export interface Report {
  /** Notes sent as they were. */
  sent: string[]
  /** Notes whose text was merged with a newer server version before sending. */
  merged: string[]
  /** Notes deleted on the server. */
  deleted: string[]
  /** Deletes that were not carried out because the note had changed. */
  deleteRefused: string[]
  /** Entries that now wait for the user. */
  conflicts: string[]
  rejected: string[]
  /** Why the run ended before the outbox was empty, if it did. */
  stopped: null | 'unreachable' | 'unauthorized' | 'stale' | 'read_only'
}

interface Failure {
  status: number
  code: string
  current?: FileDTO
  deleted?: boolean
}

const failure = (e: unknown): Failure => {
  const f = (typeof e === 'object' && e !== null ? e : {}) as Partial<Failure>
  return { status: typeof f.status === 'number' ? f.status : 0, code: typeof f.code === 'string' ? f.code : 'network', current: f.current, deleted: f.deleted }
}

/** Reasons that end the run: nothing else would get through either, and
 *  none of them says anything about the entry. */
function stopReason(f: Failure): Report['stopped'] {
  if (f.code === 'stale_client') return 'stale'
  if (f.code === 'read_only') return 'read_only'
  if (f.status === 401) return 'unauthorized'
  if (f.status === 0 || f.status >= 500 || f.status === 403 || f.status === 429) return 'unreachable'
  return null
}

const snap = (f: FileDTO): Snapshot => ({ content: f.content, hash: f.version.hash })

class Stop extends Error {
  constructor(readonly reason: NonNullable<Report['stopped']>) {
    super(reason)
  }
}

async function sendText(entry: OutboxEntry, d: SyncDeps, r: Report): Promise<void> {
  let cur = entry
  let merged = false
  let madeFolder = false
  // Each round is one version-checked save. A round is repeated only after
  // the server showed a newer version and the merge with it was clean.
  for (let round = 0; round < 4; round++) {
    try {
      // If the answer to this save is lost, a later run must be able to
      // recognise its text on the server; the text may change before then.
      const noted: OutboxEntry = { ...cur, tried: addTried(cur.tried, cur.text) }
      if (!(await d.outbox.replaceIf(cur, noted))) return
      cur = noted
      const res = await d.api.save(cur.path, cur.text, cur.base.hash)
      await d.stored?.({ path: cur.path, content: cur.text, version: res.version })
      if (await d.outbox.replaceIf(cur, null)) (merged ? r.merged : r.sent).push(cur.path)
      return
    } catch (e) {
      const f = failure(e)
      const stop = stopReason(f)
      if (stop) throw new Stop(stop)
      // Any other answer is a refusal: this text was not written.
      const refused: OutboxEntry = { ...cur, tried: cur.tried?.filter((t) => t !== cur.text) }
      if (!refused.tried?.length) delete refused.tried
      if (!(await d.outbox.replaceIf(cur, refused))) return
      cur = refused
      if (f.code === 'conflict' && f.current) {
        const theirs = snap(f.current)
        await d.stored?.(f.current)
        if (theirs.content === cur.text) {
          // Already there: an earlier attempt arrived without its answer.
          await d.outbox.replaceIf(cur, null)
          return
        }
        if (cur.tried?.includes(theirs.content)) {
          // The server holds an earlier text of this very change: a save
          // whose answer never came back. Mine continues it.
          const next: OutboxEntry = { ...cur, kind: 'edit', base: theirs, state: 'pending', error: undefined, tried: undefined }
          if (!(await d.outbox.replaceIf(cur, next))) return
          cur = next
          continue
        }
        const m = merge3(cur.text, cur.base.content, theirs.content)
        if (!m.clean) {
          if (await d.outbox.replaceIf(cur, { ...cur, state: 'conflict', error: undefined })) r.conflicts.push(cur.path)
          return
        }
        // Keep the progress: the entry is now my text on top of their version.
        const next: OutboxEntry = { ...cur, kind: 'edit', text: m.text, base: theirs, state: 'pending', error: undefined }
        if (!(await d.outbox.replaceIf(cur, next))) return // the user typed on; next run
        if (m.text === theirs.content) {
          await d.outbox.replaceIf(next, null)
          return
        }
        cur = next
        merged = true
        continue
      }
      if (f.code === 'conflict') {
        // Deleted on the server, or no longer text: the user decides.
        if (await d.outbox.replaceIf(cur, { ...cur, state: 'conflict', error: f.deleted ? 'deleted' : undefined })) r.conflicts.push(cur.path)
        return
      }
      if (f.status === 404 && cur.kind === 'create' && !madeFolder && dirName(cur.path)) {
        // The folder it was created in is gone; put it back once.
        madeFolder = true
        try {
          await d.api.mkdir(dirName(cur.path))
        } catch (e2) {
          const stop2 = stopReason(failure(e2))
          if (stop2) throw new Stop(stop2)
        }
        continue
      }
      if (await d.outbox.replaceIf(cur, { ...cur, state: 'rejected', error: f.code })) r.rejected.push(cur.path)
      return
    }
  }
  // The note keeps changing under us; try again on the next run.
}

async function sendDelete(entry: OutboxEntry, d: SyncDeps, r: Report): Promise<void> {
  try {
    await d.api.remove(entry.path, entry.base.hash)
  } catch (e) {
    const f = failure(e)
    const stop = stopReason(f)
    if (stop) throw new Stop(stop)
    if (f.status === 404 || (f.code === 'conflict' && f.deleted)) {
      await d.removed?.(entry.path)
      await d.outbox.replaceIf(entry, null)
      return
    }
    if (f.code === 'conflict' && f.current && f.current.version.hash === entry.base.hash) {
      return // refused only because the file was written an instant ago; next run
    }
    // The note is not what the user decided to delete: it stays.
    if (f.current) await d.stored?.(f.current)
    if (await d.outbox.replaceIf(entry, null)) r.deleteRefused.push(entry.path)
    return
  }
  await d.removed?.(entry.path)
  if (await d.outbox.replaceIf(entry, null)) r.deleted.push(entry.path)
}

/** One pass over the outbox. */
export async function runOnce(d: SyncDeps): Promise<Report> {
  const r: Report = { sent: [], merged: [], deleted: [], deleteRefused: [], conflicts: [], rejected: [], stopped: null }
  // Only what is waiting to be sent. An entry in conflict waits for the
  // user, who resolves it by opening the note.
  const entries = (await d.outbox.all()).filter((e) => e.state === 'pending').sort((a, b) => a.updatedAt - b.updatedAt)
  for (const seen of entries) {
    const release = await d.locks.tryAcquire(docLock(seen.path))
    if (!release) continue // open in an editor, which sends it itself
    try {
      const entry = await d.outbox.get(seen.path) // as it is now that we hold the lock
      if (!entry || entry.state !== 'pending') continue
      if (entry.kind === 'delete') await sendDelete(entry, d, r)
      else await sendText(entry, d, r)
    } catch (e) {
      if (e instanceof Stop) {
        r.stopped = e.reason
        return r
      }
      throw e
    } finally {
      release()
    }
  }
  return r
}
