/** Keeps the unsent text of the open note on this device.
 *
 *  A session belongs to one open note. It takes the lock on the note's
 *  path; whoever holds it owns the note's outbox entry, so two tabs (or a
 *  tab and the sync engine) never write the same entry. A session that
 *  does not get the lock does nothing, and the note behaves as it does
 *  without the offline mode. */
import type { DocApi, DocController, Snapshot } from '../doc'
import { docLock, type Locks } from './locks'
import { addTried, type Outbox, type OutboxEntry } from './outbox'

export interface DraftSession {
  /** What the DocController is given: the api plus the stored draft. */
  api: DocApi
  attach(ctrl: DocController): void
  /** Whether this session owns the note's unsent text. */
  owner(): Promise<boolean>
  /** Stores what there is to store; true if the editor's text is now
   *  either saved on the server or kept on this device. */
  settled(): Promise<boolean>
  /** The same, as far as it is known without waiting. */
  isSettled(): boolean
  /** The text last stored on this device, or null. For the status line. */
  storedText(): string | null
  subscribe(fn: () => void): () => void
  /** Stops storing, for a note that is being deleted. */
  abandon(): void
  release(): Promise<void>
}

export interface DraftDeps {
  api: DocApi
  outbox: Outbox
  locks: Locks
  delayMs?: number
  /** How long to wait for the note's lock. */
  lockWaitMs?: number
  /** False once the device was told to keep nothing (the switch was turned
   *  off, the user signed out): from then on nothing is stored. */
  alive?: () => boolean
}

/** Sessions of this tab that are still letting go of their note. */
const leaving = new Map<string, Promise<void>>()

export function openDraftSession(path: string, d: DraftDeps): DraftSession {
  const delay = d.delayMs ?? 150
  let ctrl: DocController | null = null
  let unsubscribe: (() => void) | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let abandoned = false
  let failed = false
  let stored: { text: string; base: string; state: OutboxEntry['state']; tried: string } | null = null
  /** Texts sent to the server whose fate is not known; see OutboxEntry. */
  let tried: string[] = []
  const sig = () => tried.length + ':' + tried.map((t) => t.length).join(',')
  let writing: Promise<void> = Promise.resolve()
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const fn of listeners) fn()
  }

  // A session of this tab for the same note may still be saving on its way
  // out; it releases the lock when done.
  // The sync engine holds the lock for the moment it sends this note, so
  // the lock is waited for, briefly. If it is still held then, another tab
  // has the note open and this session stays out of its way.
  const take = () => d.locks.acquireWithin(docLock(path), d.lockWaitMs ?? 2500)
  const lock: Promise<(() => void) | null> = (leaving.get(path) ?? Promise.resolve()).then(take, take)
  const alive = () => !abandoned && (d.alive?.() ?? true)
  const owner = () => lock.then((r) => r !== null && alive())

  const write = async () => {
    if (!ctrl || abandoned || !(await owner())) return
    const s = ctrl.getState()
    if (s.status === 'missing') {
      // Only an entry this session loaded or wrote. A note that reads as
      // missing because its delete is waiting in the outbox has an entry
      // too, and that one is not this session's to remove.
      if (stored) await d.outbox.remove(path)
      stored = null
      return
    }
    if (s.status !== 'ready' || !s.base) return
    if (!s.dirty) {
      if (s.saving) return
      if (stored) await d.outbox.remove(path)
      stored = null
      tried = []
      return
    }
    const state: OutboxEntry['state'] = s.conflict ? 'conflict' : 'pending'
    if (stored && stored.text === s.text && stored.base === s.base.hash && stored.state === state && stored.tried === sig()) return
    const base: Snapshot = { content: s.base.content, hash: s.base.hash }
    await d.outbox.put({ path, kind: base.hash === '' ? 'create' : 'edit', text: s.text, base, updatedAt: Date.now(), state, tried: tried.length ? [...tried] : undefined })
    stored = { text: s.text, base: base.hash, state, tried: sig() }
  }

  const flush = (): Promise<void> => {
    if (timer) clearTimeout(timer)
    timer = null
    writing = writing
      .then(write)
      .then(
        () => {
          failed = false
        },
        () => {
          failed = true // storage full or unavailable: the text is only in the editor
        },
      )
      .then(notify)
    return writing
  }

  const schedule = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void flush(), delay)
  }

  const isSettled = () => {
    const s = ctrl?.getState()
    if (!s || s.status !== 'ready' || !s.dirty) return true
    return !failed && alive() && stored !== null && stored.text === s.text
  }

  return {
    api: {
      read: d.api.read,
      async save(p: string, content: string, base: string, keepalive?: boolean) {
        if (!(await owner())) return d.api.save(p, content, base, keepalive)
        // Remembered before it is sent: if no answer comes, the next
        // attempt can tell this text on the server from somebody else's.
        tried = addTried(tried, content)
        schedule()
        const settle = (landed: boolean) => {
          tried = landed ? [] : tried.filter((t) => t !== content)
          schedule()
        }
        try {
          const res = await d.api.save(p, content, base, keepalive)
          settle(true)
          return res
        } catch (e) {
          // A refusal means it was not written; no answer means unknown.
          const status = (e as { status?: number }).status
          if (typeof status === 'number' && status >= 400 && status < 500) settle(false)
          throw e
        }
      },
      sentEarlier: (content: string) => alive() && tried.includes(content),
      draft: async (p: string) => {
        if (!(await owner())) return null
        const e = await d.outbox.get(p)
        if (!e || e.kind === 'delete') return null
        // The text itself may have been sent on the way out last time.
        tried = addTried(e.tried, e.text)
        stored = { text: e.text, base: e.base.hash, state: e.state, tried: '' }
        return { text: e.text, base: e.base }
      },
    },
    attach(c) {
      ctrl = c
      unsubscribe = c.subscribe(schedule)
    },
    owner,
    async settled() {
      await flush()
      return (await owner()) && isSettled()
    },
    isSettled,
    storedText: () => (failed || !alive() ? null : (stored?.text ?? null)),
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    abandon() {
      abandoned = true
      if (timer) clearTimeout(timer)
    },
    release() {
      const done = (async () => {
        await flush()
        unsubscribe?.()
        ;(await lock)?.()
      })()
      const tracked = done.finally(() => {
        if (leaving.get(path) === tracked) leaving.delete(path)
      })
      leaving.set(path, tracked)
      return tracked
    },
  }
}
