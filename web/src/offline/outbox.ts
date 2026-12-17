/** Changes made on this device that the server has not accepted yet: one
 *  entry per note. An entry holds everything needed to send the change the
 *  ordinary way, as a save or delete against the version it was based on. */
import type { Snapshot } from '../doc'
import type { Table } from './store'

export interface OutboxEntry {
  path: string
  /** edit: a changed note; create: a note the server does not have (its
   *  base hash is ''); delete: remove the note if it is still `base`. */
  kind: 'edit' | 'create' | 'delete'
  /** The user's text; '' for a delete. */
  text: string
  /** The server version the change started from. For a delete only the
   *  hash matters. */
  base: Snapshot
  updatedAt: number
  /** pending: to be sent. conflict: both sides changed the same lines, or
   *  the note is gone; the user decides in the conflict view. rejected: the
   *  server refuses this change for a reason that will not pass (`error`). */
  state: 'pending' | 'conflict' | 'rejected'
  error?: string
  /** Earlier texts of this change that were sent to the server without an
   *  answer coming back (the connection dropped, the page was closing). If
   *  the server turns out to hold one of them, that save did arrive: the
   *  present text was typed on top of it, so it is saved against that
   *  version instead of being treated as a conflict with somebody else. */
  tried?: string[]
}

/** How many such texts are remembered per note. */
export const MAX_TRIED = 3

export function addTried(tried: string[] | undefined, text: string): string[] {
  return [...(tried ?? []).filter((t) => t !== text), text].slice(-MAX_TRIED)
}

export class Outbox {
  private listeners = new Set<() => void>()
  /** Writes of one path happen in the order they were asked for, so a late
   *  write cannot bring back an entry that was removed after it. */
  private chains = new Map<string, Promise<unknown>>()

  constructor(private table: Table<OutboxEntry>) {}

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  private changed() {
    for (const fn of this.listeners) fn()
  }

  private chain<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(path) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.catch(() => {})
    this.chains.set(path, tail)
    void tail.then(() => {
      if (this.chains.get(path) === tail) this.chains.delete(path)
    })
    return next
  }

  get(path: string) {
    return this.table.get(path)
  }
  all() {
    return this.table.all()
  }

  put(entry: OutboxEntry): Promise<void> {
    return this.chain(entry.path, async () => {
      await this.table.put(entry.path, entry)
      this.changed()
    })
  }

  remove(path: string): Promise<void> {
    return this.chain(path, async () => {
      await this.table.delete(path)
      this.changed()
    })
  }

  /** Changes the entry only if it is still the one the caller looked at:
   *  the user may have typed on, or discarded it in another tab, while a
   *  request was on its way. Returns whether it was. `next` null removes
   *  the entry. The look and the write are one step of the storage. A
   *  replacement that changes nothing is not written and not announced. */
  replaceIf(seen: OutboxEntry, next: OutboxEntry | null): Promise<boolean> {
    return this.chain(seen.path, async () => {
      let same = false
      const wrote = await this.table.update(seen.path, (cur) => {
        same = !!cur && JSON.stringify(cur) === JSON.stringify(seen)
        if (!same) return undefined
        if (next && JSON.stringify(next) === JSON.stringify(seen)) return undefined
        return next
      })
      if (wrote) this.changed()
      return same
    })
  }

  async clear() {
    await this.table.clear()
    this.changed()
  }
}
