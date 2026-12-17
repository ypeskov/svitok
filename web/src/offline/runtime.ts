/** The offline mode as the rest of the app sees it: one place that owns
 *  the copy of the vault, the outbox and the decision when to sync. */
import { api, ApiError, type ChangeEvent, type Entry, type FileDTO } from '../api'
import { baseName, dirName } from '../lib/links'
import { useStore } from '../store'
import { Database } from './idb'
import type { Table } from './store'
import { LEADER_LOCK, WebLocks } from './locks'
import { Mirror, type FileRec, type SyncNet } from './mirror'
import { Outbox, type OutboxEntry } from './outbox'
import * as shell from './shell'
import { runOnce } from './sync'
import { nameTaken, overlayTree } from './tree'

// The copy can always be fetched again, so a new layout simply starts
// empty. The outbox holds the only copy of unsent text: its layout is
// migrated, never dropped.
const mirrorDb = new Database('svitok-mirror', 1, ['files', 'meta'], (db) => {
  for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name)
})
const outboxDb = new Database('svitok-outbox', 1, ['entries'])

/** Whether this tab may store anything of the vault right now. It may
 *  from the moment the app is on screen with somebody signed in (start)
 *  until the copy is removed here or elsewhere: a sign-out, a 401, the
 *  switch turned off. The switch is read from the device, so that it
 *  counts at once in every tab. */
let keeping = false
const mayKeep = () => keeping && shell.isOn() && useStore.getState().auth === 'in'

/** A table of the copy that stores nothing while that is not allowed.
 *  Every write goes through here, whoever asks for it and whenever the
 *  answer it carries was asked for: an answer that arrives after a
 *  sign-out must not put the note back on the device. */
function kept<T>(t: Table<T>): Table<T> {
  const undo = (key: string) => t.delete(key).catch(() => {})
  return {
    ...t,
    async put(key, value) {
      if (!mayKeep()) return
      await t.put(key, value)
      if (!mayKeep()) await undo(key)
    },
    async update(key, fn) {
      if (!mayKeep()) return false
      const wrote = await t.update(key, fn)
      if (!mayKeep()) await undo(key)
      return wrote
    },
  }
}

export const mirror = new Mirror(kept(mirrorDb.table<FileRec>('files')), kept(mirrorDb.table<unknown>('meta')))
export const outbox = new Outbox(outboxDb.table<OutboxEntry>('entries'))
export const locks = new WebLocks()

const st = useStore.getState

/** The server did not answer, as opposed to answering with a refusal. */
export function unreachable(e: unknown): boolean {
  return !(e instanceof ApiError) || e.status === 0 || (e.status >= 502 && e.status <= 504)
}

export const active = () => st().offlineOn

/** Bumped whenever everything on the device is removed. What was started
 *  before (the draft of a note that is still open) must not store again. */
let epoch = 0
/** Returns a check that holds until the next removal or switch-off. */
export function aliveCheck(): () => boolean {
  const mine = epoch
  return () => active() && epoch === mine
}

/** A request that hangs on a dead connection counts as no answer. */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ApiError(0, 'network', 'timeout')), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/** The switch as the device has it now: turned off in another tab, it
 *  stops a sync that is running here before that tab's message does. */
function stillOn() {
  if (!shell.isOn()) throw new ApiError(0, 'network', 'switched off')
}

const net: SyncNet = {
  async treeHashes() {
    stillOn()
    return api.treeHashes()
  },
  async read(path) {
    stillOn()
    return api.read(path)
  },
  async fetchRaw(path) {
    stillOn()
    // Through the service worker, which keeps the answer as it is.
    let res: Response
    try {
      res = await fetch(api.rawUrl(path), { credentials: 'same-origin' })
    } catch {
      throw new ApiError(0, 'network', 'network error')
    }
    await res.arrayBuffer().catch(() => {})
    if (!res.ok) throw new ApiError(res.status, 'http_' + res.status, res.statusText)
  },
  async pruneRaw(keep) {
    const cache = await shell.openRaw()
    if (!cache) return
    for (const req of await cache.keys()) {
      const url = new URL(req.url)
      if (url.pathname === shell.RAW_MARK) continue
      // A copy named with a version was stored by a worker of an earlier
      // build and is never read again.
      const path = url.searchParams.get('path')
      if (path === null || !keep.has(path) || url.searchParams.has('v')) await cache.delete(req)
    }
  },
}

// --- what other tabs did -----------------------------------------------------

const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('svitok-offline')
let refreshTree: () => Promise<void> = async () => {}
/** events.ts owns the file list; it hands over the way to rebuild it. */
export function setTreeRefresher(fn: () => Promise<void>) {
  refreshTree = fn
}

async function showOutbox() {
  if (!active()) {
    st().setPending([])
    return
  }
  try {
    const entries = await outbox.all()
    entries.sort((a, b) => a.path.localeCompare(b.path))
    st().setPending(entries.map(({ path, kind, state, error }) => ({ path, kind, state, error })))
  } catch {
    /* storage unavailable: nothing to show */
  }
}

let outboxTimer: ReturnType<typeof setTimeout> | null = null
function outboxChanged(local: boolean) {
  if (local) channel?.postMessage('outbox')
  if (outboxTimer) clearTimeout(outboxTimer)
  outboxTimer = setTimeout(() => {
    outboxTimer = null
    void showOutbox()
    void refreshTree()
    kick()
  }, 300)
}
outbox.subscribe(() => outboxChanged(true))
channel?.addEventListener('message', (e) => {
  if (e.data === 'outbox') outboxChanged(false)
  // The switch belongs to the device, not to a tab.
  if (e.data === 'on' && !active()) {
    st().setOfflineOn(true)
    start()
  }
  if (e.data === 'signout') {
    // Signed out in another tab: this one holds the same session and the
    // same copy, so it goes too. A sync that is running here stops and
    // this tab stores nothing more; the other tab removed the copy.
    // Nothing is removed here: a tab that did not run for a while can
    // hear this late, when somebody has signed in again.
    epoch++
    keeping = false
    mirror.halt()
    st().setPending([])
    st().setAuth('out')
  }
  if (e.data === 'off' && active()) {
    mirror.halt()
    // A tab that did not run for a while can hear this late, after the
    // switch was turned on again: then only its own sync stops.
    if (shell.isOn()) return
    epoch++
    // Switched off in another tab, which removes everything. This tab
    // lets go of the databases, so that they can be removed, and removes
    // them too in case it wrote last.
    keeping = false
    st().setOfflineOn(false)
    st().setCopy({ state: 'off', done: 0, total: 0 })
    st().setPending([])
    void Promise.all([mirrorDb.destroy(), outboxDb.destroy(), shell.clearRaw()]).catch(() => {})
    void refreshTree()
  }
})

// --- syncing -----------------------------------------------------------------

let leader = false
let leaderAsked = false
let running: Promise<void> | null = null
let again = false
let fullPass = false

/** Asks for a sync: the outbox goes out, and with `full` the copy is
 *  compared with the server. Only one tab does it (the leader); a note
 *  open in an editor is handled by that editor wherever it is. */
export function kick(full = false) {
  if (full) fullPass = true
  if (!active() || !leader || st().auth !== 'in') return
  if (running) {
    again = true
    return
  }
  running = (async () => {
    do {
      again = false
      await pass()
    } while (again && active() && st().auth === 'in')
  })().finally(() => {
    running = null
  })
}

async function pass() {
  const full = fullPass
  fullPass = false
  const t = st().t
  // Known to be down: the reconnect asks again. Trying anyway would only
  // hold the lock of each note in turn while a request times out.
  if (!st().online) {
    fullPass ||= full
    return
  }
  try {
    const r = await runOnce({
      api: {
        save: (p, c, b) => within(api.save(p, c, b), 20_000),
        remove: (p, b) => within(api.remove(p, b), 20_000),
        mkdir: (p) => within(api.mkdir(p), 20_000),
      },
      outbox,
      locks,
      stored: (f: FileDTO) => mirror.put(f),
      removed: (p: string) => mirror.drop(p),
    })
    if (r.merged.length) st().toast(t.syncMerged(r.merged.map(baseName).join(', ')))
    if (r.deleteRefused.length) st().toast(t.syncDeleteRefused(r.deleteRefused.map(baseName).join(', ')), 'error')
    if (r.conflicts.length + r.rejected.length) st().toast(t.syncAttention(r.conflicts.length + r.rejected.length), 'error')
    if (r.sent.length + r.merged.length + r.deleted.length + r.deleteRefused.length) void refreshTree()
    if (r.stopped) {
      fullPass ||= full
      return
    }
  } catch {
    fullPass ||= full
    return // storage trouble; the next kick tries again
  }
  if (!full) return
  // The attachments of this pass are kept only in a cache the page made
  // (keepRaw); a sign-out or a 401 removed it. Not after everything was
  // removed again meanwhile.
  if (!mayKeep()) return
  await shell.keepRaw()
  if (!mayKeep()) {
    await shell.clearRaw()
    return
  }
  st().setCopy({ state: 'syncing', done: 0, total: 0 })
  const ok = await mirror.sync(net, (p) => st().setCopy({ state: 'syncing', ...p })).catch(() => false)
  if (!active()) return
  st().setCopy({ state: ok ? 'ready' : 'failed', done: 0, total: 0 })
  if (!ok) fullPass = true
}

/** The event stream (re)connected: anything may have changed meanwhile. */
export function onHello() {
  kick(true)
}

/** One file changed on the server. */
export function onChange(ev: ChangeEvent) {
  if (!active() || !leader) return
  void mirror.apply(ev, net).catch(() => {})
}

/** Called once the user is signed in and the app is on screen. */
export function start() {
  if (!active()) return
  keeping = true
  // Also here, not only before a full pass: a device that starts without
  // the server, or a tab that does not do the syncing, must be able to
  // use the attachments it has (a cache left unmarked by an earlier
  // build) and keep the ones it shows. Not in a tab where nobody is
  // signed in, which gets here when the switch is turned on elsewhere.
  if (mayKeep()) void shell.keepRaw()
  void showOutbox()
  void mirror.complete().then(
    (c) => st().copy.state === 'off' && st().setCopy({ state: c ? 'ready' : 'failed', done: 0, total: 0 }),
    () => {},
  )
  if (!leaderAsked) {
    leaderAsked = true
    // Held for as long as this tab lives; the next tab in line takes over.
    void locks.acquire(LEADER_LOCK).then(() => {
      leader = true
      kick(true)
    })
    // Entries left waiting (a delete refused for a moment, a server that
    // was read-only) get another try without waiting for a reconnect.
    setInterval(() => {
      if (st().online && st().pending.some((e) => e.state === 'pending')) kick()
    }, 60_000)
  } else kick(true)
}

// --- the switch --------------------------------------------------------------

export async function enable(): Promise<void> {
  await shell.enable()
  st().setOfflineOn(true)
  channel?.postMessage('on')
  st().setCopy({ state: 'syncing', done: 0, total: 0 })
  start()
}

export async function pendingCount(): Promise<number> {
  if (!active()) return 0
  try {
    return (await outbox.all()).length
  } catch {
    return 0
  }
}

/** Removes everything this device keeps: the copy, attachments and unsent
 *  changes. */
export async function wipeAll(): Promise<void> {
  epoch++
  keeping = false
  await Promise.all([mirror.wipe().catch(() => {}), outbox.clear().catch(() => {}), shell.clearRaw()])
  st().setPending([])
}

export async function disable(): Promise<void> {
  epoch++
  keeping = false
  // Unsent changes first (the user was asked), then the switch: a tab
  // closed in between leaves a switch that is on and nothing unsent,
  // never unsent text behind a switch that is off.
  await outbox.clear().catch(() => {})
  shell.switchOff()
  mirror.halt()
  st().setOfflineOn(false)
  st().setCopy({ state: 'off', done: 0, total: 0 })
  channel?.postMessage('off')
  await wipeAll()
  await shell.disable()
  // The databases are empty by now; removing them waits for other tabs to
  // let go, and is not worth waiting for long.
  await Promise.race([Promise.all([mirrorDb.destroy(), outboxDb.destroy()]), new Promise((r) => setTimeout(r, 3000))])
  void refreshTree()
}

/** The server says this browser is not signed in: the copy goes. Unsent
 *  changes stay, because they exist nowhere else; they are sent after the
 *  next sign-in. */
export async function onUnauthorized(): Promise<void> {
  keeping = false
  if (!active()) {
    await forgetLeftovers()
    return
  }
  await Promise.all([mirror.wipe().catch(() => {}), shell.clearRaw()])
  st().setCopy({ state: 'failed', done: 0, total: 0 })
}

/** With the switch off there should be nothing of the vault on the
 *  device, and a sign-out makes sure of it (see sweep in shell.ts). */
export const forgetLeftovers = () => shell.sweep()

export function rememberLogout() {
  shell.setLogoutPending(true)
}

/** Tells the other tabs of this browser that the user signed out here. */
export function announceSignOut() {
  channel?.postMessage('signout')
}

/** Whether the app can start without the server. */
export async function canStartOffline(): Promise<boolean> {
  if (!active()) return false
  try {
    return (await mirror.tree()) !== null
  } catch {
    return false
  }
}

// --- changes made without the server -----------------------------------------

/** A new, empty note that exists only on this device for now. */
export async function createLocal(path: string): Promise<void> {
  const entries = st().entries ?? []
  const dir = dirName(path)
  if (dir && !entries.some((e) => e.dir && e.path === dir)) throw new ApiError(409, 'offline_folder', 'folders can only be created online')
  if (nameTaken(entries, path)) throw new ApiError(409, 'exists', 'exists')
  await outbox.put({ path, kind: 'create', text: '', base: { content: '', hash: '' }, updatedAt: Date.now(), state: 'pending' })
}

/** Deletes a note on this device; the server is asked when it can be,
 *  and refuses if the note is no longer the version named here. */
export async function deleteLocal(path: string, openBase: string | null): Promise<void> {
  const entry = await outbox.get(path)
  if (entry?.kind === 'create') {
    await outbox.remove(path) // never reached the server: nothing to delete there
    return
  }
  const hash = entry?.base.hash ?? openBase ?? (await mirror.get(path))?.hash
  if (!hash) throw new ApiError(0, 'network', 'network error')
  await outbox.put({ path, kind: 'delete', text: '', base: { content: '', hash }, updatedAt: Date.now(), state: 'pending' })
}

/** Drops an unsent change the user does not want any more. */
export async function discard(path: string): Promise<void> {
  await outbox.remove(path)
}

/** The server's file list as the user should see it. */
export async function overlay(entries: Entry[]): Promise<Entry[]> {
  if (!active()) return entries
  try {
    return overlayTree(entries, await outbox.all())
  } catch {
    return entries
  }
}
