import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type FileDTO } from '../api'
import { DocController, type DocApi, type DocTimings } from '../doc'
import { openDraftSession } from './drafts'
import { docLock, MemoryLocks } from './locks'
import { Outbox, type OutboxEntry } from './outbox'
import { MemoryTable } from './store'
import { nameTaken, overlayTree } from './tree'

const T: DocTimings = { autosaveMs: 100, maxWaitMs: 400, soonMs: 10, retryMs: 300, unstableMs: 5 }
const hash = (s: string) => 'h:' + s
const file = (content: string): FileDTO => ({ path: 'n.md', content, version: { hash: hash(content), mtimeNs: 0, size: content.length } })

class Fake implements DocApi {
  offline = false
  saves: string[] = []
  constructor(public disk: string | null) {}
  read = async (): Promise<FileDTO> => {
    await Promise.resolve()
    if (this.offline) throw new ApiError(0, 'network', '')
    if (this.disk === null) throw new ApiError(404, 'not_found', '')
    return file(this.disk)
  }
  save = async (_p: string, content: string, base: string) => {
    await Promise.resolve()
    if (this.offline) throw new ApiError(0, 'network', '')
    if (this.disk === null ? base !== '' : base === '' || hash(this.disk) !== base) throw new ApiError(409, 'conflict', '', this.disk === null ? undefined : file(this.disk), this.disk === null)
    this.disk = content
    this.saves.push(content)
    return { path: 'n.md', version: file(content).version }
  }
}

const BASE = 'one\ntwo\nthree\n'
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)

function world(disk: string | null = BASE) {
  const fake = new Fake(disk)
  const table = new MemoryTable<OutboxEntry>()
  const outbox = new Outbox(table)
  const locks = new MemoryLocks()
  const open = async () => {
    const session = openDraftSession('n.md', { api: fake, outbox, locks, delayMs: 20 })
    const doc = new DocController('n.md', session.api, false, T)
    session.attach(doc)
    await tick(1)
    return { session, doc }
  }
  return { fake, table, outbox, locks, open }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('draft session', () => {
  it('stores nothing for a note that is only read', async () => {
    const w = world()
    const { session } = await w.open()
    await tick(100)
    expect(await w.outbox.all()).toEqual([])
    expect(session.isSettled()).toBe(true)
    expect(w.locks.isHeld(docLock('n.md'))).toBe(true)
    await session.release()
    expect(w.locks.isHeld(docLock('n.md'))).toBe(false)
  })

  it('keeps unsent text with the version it is based on, and drops it once the server has it', async () => {
    const w = world()
    w.fake.offline = false
    const { session, doc } = await w.open()
    w.fake.offline = true
    doc.edit(BASE + 'four\n')
    expect(session.isSettled()).toBe(false) // typed, not stored yet
    await tick(30)
    expect(await w.outbox.get('n.md')).toMatchObject({ kind: 'edit', text: BASE + 'four\n', base: { content: BASE, hash: hash(BASE) }, state: 'pending' })
    expect(session.isSettled()).toBe(true)
    expect(session.storedText()).toBe(BASE + 'four\n')
    await tick(200) // the save fails: no server
    expect(doc.getState().saveError).toBe('network')
    expect(await w.outbox.get('n.md')).toBeDefined()

    w.fake.offline = false
    await tick(T.retryMs + 50)
    expect(w.fake.disk).toBe(BASE + 'four\n')
    expect(await w.outbox.all()).toEqual([])
    expect(session.storedText()).toBeNull()
  })

  it('survives closing the note: the next session continues from the stored text', async () => {
    const w = world()
    const first = await w.open()
    w.fake.offline = true
    first.doc.edit(BASE + 'four\n')
    expect(await first.session.settled()).toBe(true) // what the leave guard asks
    void first.session.release()
    first.doc.dispose()

    const second = await w.open()
    expect(second.doc.getState()).toMatchObject({ status: 'ready', text: BASE + 'four\n', dirty: true })
    expect(await second.session.owner()).toBe(true)
    w.fake.offline = false
    await tick(T.retryMs + 50)
    expect(w.fake.disk).toBe(BASE + 'four\n')
    expect(await w.outbox.all()).toEqual([])
  })

  it('a second tab on the same note stores nothing and does not load the draft', async () => {
    const w = world()
    const first = await w.open()
    w.fake.offline = true
    first.doc.edit(BASE + 'first tab\n')
    await tick(30)
    w.fake.offline = false
    // Another tab: its own session table of leaving sessions, same locks.
    const session = openDraftSession('n.md', { api: w.fake, outbox: w.outbox, locks: w.locks, delayMs: 20, lockWaitMs: 50 })
    const doc = new DocController('n.md', session.api, false, T)
    session.attach(doc)
    await tick(60)
    expect(await session.owner()).toBe(false)
    expect(doc.getState()).toMatchObject({ text: BASE, dirty: false })
    w.fake.offline = true
    doc.edit(BASE + 'second tab\n')
    await tick(30)
    expect(await w.outbox.get('n.md')).toMatchObject({ text: BASE + 'first tab\n' })
    expect(await session.settled()).toBe(false) // so it warns before leaving, as without the offline mode
    await session.release()
    expect(w.locks.isHeld(docLock('n.md'))).toBe(true) // still the first tab's
  })

  it('says so when the text cannot be stored', async () => {
    const w = world()
    const { session, doc } = await w.open()
    w.fake.offline = true
    w.table.failWrites = true
    doc.edit(BASE + 'four\n')
    await tick(30)
    expect(session.isSettled()).toBe(false)
    expect(await session.settled()).toBe(false)
    expect(session.storedText()).toBeNull()
    w.table.failWrites = false
    doc.edit(BASE + 'four!\n')
    expect(await session.settled()).toBe(true)
  })

  it('marks an entry whose note is in conflict, keeping my text and its base', async () => {
    const w = world()
    const { doc } = await w.open()
    w.fake.offline = true
    doc.edit('one\nTWO (mine)\nthree\n')
    await tick(30)
    w.fake.disk = 'one\nTWO (theirs)\nthree\n'
    w.fake.offline = false
    await tick(T.retryMs + 50)
    expect(doc.getState().conflict).not.toBeNull()
    await tick(30)
    expect(await w.outbox.get('n.md')).toMatchObject({ text: 'one\nTWO (mine)\nthree\n', base: { hash: hash(BASE) }, state: 'conflict' })
    await doc.resolve('disk')
    await tick(30)
    expect(await w.outbox.all()).toEqual([])
  })

  it('a note created without the server is stored as a create until it exists', async () => {
    const w = world(null)
    await w.outbox.put({ path: 'n.md', kind: 'create', text: '', base: { content: '', hash: '' }, updatedAt: 1, state: 'pending' })
    w.fake.offline = true
    const { doc } = await w.open()
    expect(doc.getState()).toMatchObject({ status: 'ready', text: '', dirty: true })
    doc.edit('hello\n')
    await tick(30)
    expect(await w.outbox.get('n.md')).toMatchObject({ kind: 'create', text: 'hello\n', base: { hash: '' } })
    w.fake.offline = false
    await tick(T.retryMs + T.autosaveMs + 50)
    expect(w.fake.disk).toBe('hello\n')
    expect(await w.outbox.all()).toEqual([])
  })

  it('stops storing once abandoned, so a delete is not undone by the closing editor', async () => {
    const w = world()
    const { session, doc } = await w.open()
    w.fake.offline = true
    doc.edit(BASE + 'four\n')
    await tick(30)
    session.abandon()
    await w.outbox.put({ path: 'n.md', kind: 'delete', text: '', base: { content: '', hash: hash(BASE) }, updatedAt: 5, state: 'pending' })
    doc.edit(BASE + 'five\n')
    await tick(30)
    await session.release()
    expect(await w.outbox.get('n.md')).toMatchObject({ kind: 'delete' })
    expect(w.locks.isHeld(docLock('n.md'))).toBe(false)
  })

  it('leaves a pending delete alone when the deleted note is opened again', async () => {
    // Back button, bookmark: the note reads as missing without the server.
    const w = world()
    const del: OutboxEntry = { path: 'n.md', kind: 'delete', text: '', base: { content: '', hash: hash(BASE) }, updatedAt: 5, state: 'pending' }
    await w.outbox.put(del)
    w.fake.read = async () => {
      throw new ApiError(404, 'not_found', '')
    }
    const { session, doc } = await w.open()
    expect(doc.getState().status).toBe('missing')
    await tick(100)
    await session.release()
    expect(await w.outbox.get('n.md')).toEqual(del)
  })

  it('stores nothing once the device was told to keep nothing', async () => {
    // The switch was turned off, or the user signed out, with the note open.
    const w = world()
    let alive = true
    const session = openDraftSession('n.md', { api: w.fake, outbox: w.outbox, locks: w.locks, delayMs: 20, alive: () => alive })
    const doc = new DocController('n.md', session.api, false, T)
    session.attach(doc)
    await tick(1)
    w.fake.offline = true
    doc.edit(BASE + 'four\n')
    await tick(30)
    expect(await w.outbox.get('n.md')).toBeDefined()
    alive = false
    await w.outbox.clear()
    doc.edit(BASE + 'five\n')
    await tick(30)
    expect(await session.settled()).toBe(false) // so leaving asks, as without the offline mode
    await session.release()
    expect(await w.outbox.all()).toEqual([])
    expect(session.storedText()).toBeNull()
  })

  it('does not hand out a pending delete as a draft', async () => {
    const w = world()
    await w.outbox.put({ path: 'n.md', kind: 'delete', text: '', base: { content: '', hash: hash(BASE) }, updatedAt: 5, state: 'pending' })
    const { doc } = await w.open()
    expect(doc.getState()).toMatchObject({ text: BASE, dirty: false })
  })
})

describe('file list with unsent changes', () => {
  const entries = [
    { path: 'd', dir: true, size: 0, mtimeNs: 1 },
    { path: 'd/a.md', dir: false, size: 2, mtimeNs: 1 },
    { path: 'b.md', dir: false, size: 2, mtimeNs: 1 },
  ]
  const e = (path: string, kind: OutboxEntry['kind'], text = ''): OutboxEntry => ({ path, kind, text, base: { content: '', hash: '' }, updatedAt: 7, state: 'pending' })

  it('is the server list when nothing is waiting', () => {
    expect(overlayTree(entries, [])).toBe(entries)
  })
  it('shows created notes, hides deleted ones, leaves edited ones', () => {
    const out = overlayTree(entries, [e('d/new.md', 'create', 'héllo'), e('b.md', 'delete'), e('d/a.md', 'edit', 'x')])
    expect(out.map((x) => x.path).sort()).toEqual(['d', 'd/a.md', 'd/new.md'])
    expect(out.find((x) => x.path === 'd/new.md')).toMatchObject({ dir: false, size: 6 })
  })
  it('does not list a created note twice once the server has it', () => {
    expect(overlayTree(entries, [e('b.md', 'create')]).filter((x) => x.path === 'b.md')).toHaveLength(1)
  })
  it('compares names the way the server does', () => {
    expect(nameTaken(entries, 'B.MD')).toBe(true)
    expect(nameTaken(entries, 'D')).toBe(true)
    expect(nameTaken([{ path: 'Й.md'.normalize('NFD'), dir: false, size: 0, mtimeNs: 0 }], 'й.md'.normalize('NFC'))).toBe(true)
    expect(nameTaken(entries, 'c.md')).toBe(false)
  })
})

describe('draft session and the sync engine', () => {
  it('waits for the engine to let go of the note instead of giving it up', async () => {
    const w = world()
    await w.outbox.put({ path: 'n.md', kind: 'edit', text: BASE + 'unsent\n', base: { content: BASE, hash: hash(BASE) }, updatedAt: 1, state: 'pending' })
    w.fake.offline = true
    const engine = await w.locks.tryAcquire(docLock('n.md')) // the engine is sending this note right now
    const session = openDraftSession('n.md', { api: w.fake, outbox: w.outbox, locks: w.locks, delayMs: 20, lockWaitMs: 500 })
    const doc = new DocController('n.md', session.api, false, T)
    session.attach(doc)
    await tick(100)
    expect(doc.getState().status).toBe('loading')
    engine!()
    await tick(1)
    expect(await session.owner()).toBe(true)
    expect(doc.getState()).toMatchObject({ status: 'ready', text: BASE + 'unsent\n', dirty: true })
  })
})

describe('a save that arrived without its answer', () => {
  it('is recognised after a restart, also when more was typed into the same line', async () => {
    const w = world('one\ntwo\nlast')
    const first = await w.open()
    w.fake.offline = true
    first.doc.edit('one\ntwo\nlast typed offline')
    expect(await first.session.settled()).toBe(true)
    // The page closes; its last save reaches the server after all.
    w.fake.disk = 'one\ntwo\nlast typed offline'
    void first.session.release()
    first.doc.dispose()

    const second = await w.open()
    second.doc.edit('one\ntwo\nlast typed offline and more')
    w.fake.offline = false
    await tick(T.retryMs + T.autosaveMs + 50)
    expect(second.doc.getState()).toMatchObject({ conflict: null, dirty: false })
    expect(w.fake.disk).toBe('one\ntwo\nlast typed offline and more')
    expect(await w.outbox.all()).toEqual([])
  })

  it('is recognised within one session: the connection dropped after the save went out', async () => {
    const w = world('one\ntwo\nlast')
    const { doc } = await w.open()
    doc.edit('one\ntwo\nlast A')
    // The save is written, the answer is lost.
    const real = w.fake.save
    w.fake.save = async (p, content, base) => {
      await real(p, content, base)
      w.fake.save = real
      throw new ApiError(0, 'network', '')
    }
    await tick(T.autosaveMs + 20)
    expect(w.fake.disk).toBe('one\ntwo\nlast A')
    expect(doc.getState().saveError).toBe('network')
    doc.edit('one\ntwo\nlast AB')
    await tick(T.retryMs + T.autosaveMs + 50)
    expect(doc.getState()).toMatchObject({ conflict: null, dirty: false })
    expect(w.fake.disk).toBe('one\ntwo\nlast AB')
  })

  it('does not hide a change somebody else made', async () => {
    const w = world('one\ntwo\nlast')
    const { doc } = await w.open()
    w.fake.offline = true
    doc.edit('one\ntwo\nlast mine')
    await tick(T.autosaveMs + 20)
    w.fake.disk = 'one\ntwo\nlast theirs'
    w.fake.offline = false
    await tick(T.retryMs + 50)
    expect(doc.getState().conflict).toMatchObject({ kind: 'changed' })
    expect(w.fake.disk).toBe('one\ntwo\nlast theirs')
  })
})
