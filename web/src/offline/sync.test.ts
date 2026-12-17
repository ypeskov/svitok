import { describe, expect, it } from 'vitest'
import { ApiError, type FileDTO } from '../api'
import type { Snapshot } from '../doc'
import { docLock, MemoryLocks } from './locks'
import { Outbox, type OutboxEntry } from './outbox'
import { MemoryTable } from './store'
import { runOnce, type SyncApi } from './sync'

const hash = (s: string) => 'h:' + s
const snapOf = (content: string): Snapshot => ({ content, hash: hash(content) })
const dto = (path: string, content: string): FileDTO => ({ path, content, version: { hash: hash(content), mtimeNs: 0, size: content.length } })

/** A server with the rules of the real one: every write names the version
 *  it replaces and is refused, with the current version, if that is not
 *  what is there. */
class Server implements SyncApi {
  files = new Map<string, string>()
  dirs = new Set<string>([''])
  calls: string[] = []
  fail: ApiError | null = null
  /** Runs once before the next write is looked at (another writer). */
  before: (() => void) | null = null
  /** The write happens but its answer is lost. */
  dropAnswer = false
  hot = new Set<string>()

  private gate(what: string) {
    this.calls.push(what)
    this.before?.()
    this.before = null
    if (this.fail) throw this.fail
  }
  async save(path: string, content: string, base: string) {
    this.gate(`save ${path} ${base}`)
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    const cur = this.files.get(path)
    if (cur === undefined) {
      if (base !== '') throw new ApiError(409, 'conflict', '', undefined, true)
      if (!this.dirs.has(dir)) throw new ApiError(404, 'not_found', '')
    } else if (base === '' || hash(cur) !== base) throw new ApiError(409, 'conflict', '', dto(path, cur))
    this.files.set(path, content)
    if (this.dropAnswer) {
      this.dropAnswer = false
      throw new ApiError(0, 'network', '')
    }
    return { path, version: dto(path, content).version }
  }
  async remove(path: string, base: string) {
    this.gate(`remove ${path} ${base}`)
    const cur = this.files.get(path)
    if (cur === undefined) throw new ApiError(404, 'not_found', '')
    if (this.hot.delete(path)) throw new ApiError(409, 'conflict', '', dto(path, cur)) // written an instant ago
    if (hash(cur) !== base) throw new ApiError(409, 'conflict', '', dto(path, cur))
    this.files.delete(path)
  }
  async mkdir(path: string) {
    this.gate(`mkdir ${path}`)
    this.dirs.add(path)
  }
}

let clock = 1000
const entry = (path: string, kind: OutboxEntry['kind'], text: string, base: Snapshot, state: OutboxEntry['state'] = 'pending'): OutboxEntry => ({
  path, kind, text, base, updatedAt: clock++, state,
})

function setup(files: Record<string, string> = {}) {
  const server = new Server()
  for (const [p, c] of Object.entries(files)) server.files.set(p, c)
  const table = new MemoryTable<OutboxEntry>()
  const outbox = new Outbox(table)
  const locks = new MemoryLocks()
  const stored: FileDTO[] = []
  const removed: string[] = []
  const run = () => runOnce({ api: server, outbox, locks, stored: (f) => void stored.push(f), removed: (p) => void removed.push(p) })
  return { server, outbox, locks, stored, removed, run, table }
}

const BASE = 'one\ntwo\nthree\nfour\nfive\n'
const MINE = BASE + 'six (offline)\n'

describe('sync engine: edits', () => {
  it('sends an edit against the version it was based on and empties the outbox', async () => {
    const x = setup({ 'a.md': BASE })
    await x.outbox.put(entry('a.md', 'edit', MINE, snapOf(BASE)))
    const r = await x.run()
    expect(x.server.calls).toEqual([`save a.md ${hash(BASE)}`])
    expect(x.server.files.get('a.md')).toBe(MINE)
    expect(r).toMatchObject({ sent: ['a.md'], merged: [], conflicts: [], stopped: null })
    expect(await x.outbox.all()).toEqual([])
    expect(x.stored.at(-1)).toEqual(dto('a.md', MINE))
  })

  it('merges with a change made elsewhere in other lines and saves against that version', async () => {
    const theirs = 'ONE\ntwo\nthree\nfour\nfive\n'
    const x = setup({ 'a.md': theirs })
    await x.outbox.put(entry('a.md', 'edit', MINE, snapOf(BASE)))
    const r = await x.run()
    expect(x.server.calls).toEqual([`save a.md ${hash(BASE)}`, `save a.md ${hash(theirs)}`])
    expect(x.server.files.get('a.md')).toBe('ONE\ntwo\nthree\nfour\nfive\nsix (offline)\n')
    expect(r).toMatchObject({ sent: [], merged: ['a.md'], conflicts: [] })
    expect(await x.outbox.all()).toEqual([])
  })

  it('keeps my text and writes nothing when the same lines changed elsewhere', async () => {
    const mine = 'one\ntwo\nthree (mine)\nfour\nfive\n'
    const theirs = 'one\ntwo\nthree (theirs)\nfour\nfive\n'
    const x = setup({ 'a.md': theirs })
    await x.outbox.put(entry('a.md', 'edit', mine, snapOf(BASE)))
    const r = await x.run()
    expect(x.server.files.get('a.md')).toBe(theirs)
    expect(r).toMatchObject({ sent: [], merged: [], conflicts: ['a.md'] })
    // The entry is untouched apart from its state: the editor will show the
    // conflict from my text and the version it started from.
    expect(await x.outbox.get('a.md')).toMatchObject({ text: mine, base: snapOf(BASE), state: 'conflict' })
    expect((await x.outbox.get('a.md'))!.tried).toBeUndefined() // a refusal: it was not written
    // It now waits for the user: later runs do not send it again.
    x.server.calls = []
    await x.run()
    expect(x.server.calls).toEqual([])
    expect(await x.outbox.get('a.md')).toMatchObject({ text: mine, state: 'conflict' })
  })

  it('keeps the entry for the user when the note was deleted elsewhere', async () => {
    const x = setup()
    await x.outbox.put(entry('a.md', 'edit', MINE, snapOf(BASE)))
    const r = await x.run()
    expect(r.conflicts).toEqual(['a.md'])
    expect(x.server.files.has('a.md')).toBe(false) // not re-created behind the user's back
    expect(await x.outbox.get('a.md')).toMatchObject({ text: MINE, state: 'conflict', error: 'deleted' })
  })

  it('drops an entry whose text is already on the server', async () => {
    // The save arrived on an earlier attempt; only the answer was lost.
    const x = setup({ 'a.md': BASE })
    await x.outbox.put(entry('a.md', 'edit', MINE, snapOf(BASE)))
    x.server.dropAnswer = true
    expect((await x.run()).stopped).toBe('unreachable')
    expect(x.server.files.get('a.md')).toBe(MINE)
    expect(await x.outbox.get('a.md')).toMatchObject({ text: MINE, state: 'pending', tried: [MINE] })
    const r = await x.run()
    expect(r).toMatchObject({ sent: [], merged: [], conflicts: [], stopped: null })
    expect(await x.outbox.all()).toEqual([])
    expect(x.server.files.get('a.md')).toBe(MINE)
  })

  it('does not drop an entry that was replaced while its save was on its way', async () => {
    // The user deleted the note on this device in that moment: the entry
    // the engine looked at is gone, another one stands in its place.
    const x = setup({ 'a.md': BASE })
    const e = entry('a.md', 'edit', MINE, snapOf(BASE))
    await x.outbox.put(e)
    const del = entry('a.md', 'delete', '', snapOf(BASE))
    x.server.before = () => void x.table.map.set('a.md', del)
    const r = await x.run()
    expect(r.sent).toEqual([]) // it was sent, but that is not the end of it
    expect(await x.outbox.get('a.md')).toEqual(del)
    // The delete names the version before the save that just went through,
    // so the server refuses it and the note stays.
    const r2 = await x.run()
    expect(r2.deleteRefused).toEqual(['a.md'])
    expect(x.server.files.get('a.md')).toBe(MINE)
    expect(await x.outbox.all()).toEqual([])
  })

  it('continues from its own earlier save whose answer was lost, also after more was typed', async () => {
    const x = setup({ 'a.md': BASE })
    await x.outbox.put(entry('a.md', 'edit', MINE, snapOf(BASE)))
    x.server.dropAnswer = true
    await x.run() // MINE is on the server now; the device does not know
    // More is typed into the same line before the next run.
    const cur = (await x.outbox.get('a.md'))!
    const more = MINE.slice(0, -1) + ' and more\n'
    await x.outbox.put({ ...cur, text: more, updatedAt: cur.updatedAt + 1 })
    const r = await x.run()
    expect(r).toMatchObject({ sent: ['a.md'], conflicts: [], merged: [] })
    expect(x.server.files.get('a.md')).toBe(more)
    expect(await x.outbox.all()).toEqual([])
  })

  it('still asks when the text on the server is not one this device sent', async () => {
    const x = setup({ 'a.md': BASE })
    await x.outbox.put({ ...entry('a.md', 'edit', MINE.slice(0, -1) + ' and more\n', snapOf(BASE)), tried: [MINE] })
    x.server.files.set('a.md', BASE + 'six (somebody else)\n')
    const r = await x.run()
    expect(r.conflicts).toEqual(['a.md'])
    expect(x.server.files.get('a.md')).toBe(BASE + 'six (somebody else)\n')
  })

  it('leaves a note alone while an editor has it open', async () => {
    const x = setup({ 'a.md': BASE, 'b.md': BASE })
    await x.outbox.put(entry('a.md', 'edit', MINE, snapOf(BASE)))
    await x.outbox.put(entry('b.md', 'edit', MINE, snapOf(BASE)))
    const release = await x.locks.tryAcquire(docLock('a.md'))
    const r = await x.run()
    expect(r.sent).toEqual(['b.md'])
    expect(x.server.files.get('a.md')).toBe(BASE)
    expect(await x.outbox.get('a.md')).toBeDefined()
    release!()
    expect((await x.run()).sent).toEqual(['a.md'])
    expect(x.locks.isHeld(docLock('a.md'))).toBe(false)
  })

  it('marks a change the server will never take, and does not send it again', async () => {
    const x = setup({ 'a.md': BASE })
    await x.outbox.put(entry('a.md', 'edit', MINE, snapOf(BASE)))
    x.server.fail = new ApiError(413, 'too_large', '')
    const r = await x.run()
    expect(r.rejected).toEqual(['a.md'])
    expect(await x.outbox.get('a.md')).toMatchObject({ text: MINE, state: 'rejected', error: 'too_large' })
    x.server.fail = null
    x.server.calls = []
    await x.run()
    expect(x.server.calls).toEqual([])
  })
})

describe('sync engine: when the server cannot take anything', () => {
  for (const [name, err, reason] of [
    ['no connection', new ApiError(0, 'network', ''), 'unreachable'],
    ['a proxy without its server', new ApiError(502, 'http_502', ''), 'unreachable'],
    ['an internal error', new ApiError(500, 'internal', ''), 'unreachable'],
    ['a page from another build', new ApiError(409, 'stale_client', ''), 'stale'],
    ['a read-only server', new ApiError(403, 'read_only', ''), 'read_only'],
    ['an ended session', new ApiError(401, 'unauthorized', ''), 'unauthorized'],
    ['a cross-site refusal', new ApiError(403, 'forbidden', ''), 'unreachable'],
  ] as const) {
    it(`${name}: stops and keeps every entry as it was`, async () => {
      const x = setup({ 'a.md': BASE, 'b.md': BASE })
      const a = entry('a.md', 'edit', MINE, snapOf(BASE))
      const b = entry('b.md', 'delete', '', snapOf(BASE))
      await x.outbox.put(a)
      await x.outbox.put(b)
      x.server.fail = err
      const r = await x.run()
      expect(r.stopped).toBe(reason)
      expect(x.server.calls).toHaveLength(1) // nothing else was tried
      expect(await x.outbox.all()).toEqual([{ ...a, tried: [MINE] }, b])
      expect(x.server.files.get('a.md')).toBe(BASE)
      expect(x.server.files.get('b.md')).toBe(BASE)
    })
  }
})

describe('sync engine: new notes', () => {
  const NEW: Snapshot = { content: '', hash: '' }

  it('creates the note', async () => {
    const x = setup()
    await x.outbox.put(entry('new.md', 'create', 'hello\n', NEW))
    const r = await x.run()
    expect(x.server.calls).toEqual(['save new.md '])
    expect(x.server.files.get('new.md')).toBe('hello\n')
    expect(r.sent).toEqual(['new.md'])
    expect(await x.outbox.all()).toEqual([])
  })

  it('does not replace a note of that name made elsewhere', async () => {
    const x = setup({ 'new.md': 'theirs\n' })
    await x.outbox.put(entry('new.md', 'create', 'mine\n', NEW))
    const r = await x.run()
    expect(x.server.files.get('new.md')).toBe('theirs\n')
    expect(r.conflicts).toEqual(['new.md'])
    expect(await x.outbox.get('new.md')).toMatchObject({ kind: 'create', text: 'mine\n', base: NEW, state: 'conflict' })
  })

  it('accepts a note of that name with the same text as done', async () => {
    const x = setup({ 'new.md': 'same\n' })
    await x.outbox.put(entry('new.md', 'create', 'same\n', NEW))
    const r = await x.run()
    expect(r.conflicts).toEqual([])
    expect(await x.outbox.all()).toEqual([])
    expect(x.server.calls).toHaveLength(1)
  })

  it('puts back the folder if it was removed meanwhile', async () => {
    const x = setup()
    await x.outbox.put(entry('dir/new.md', 'create', 'hello\n', NEW))
    const r = await x.run()
    expect(x.server.calls).toEqual(['save dir/new.md ', 'mkdir dir', 'save dir/new.md '])
    expect(x.server.files.get('dir/new.md')).toBe('hello\n')
    expect(r.sent).toEqual(['dir/new.md'])
  })

  it('marks a name the server refuses', async () => {
    const x = setup()
    await x.outbox.put(entry('New.md', 'create', 'hello\n', NEW))
    x.server.fail = new ApiError(409, 'exists', '') // differs from an existing name only by case
    const r = await x.run()
    expect(r.rejected).toEqual(['New.md'])
    expect(await x.outbox.get('New.md')).toMatchObject({ text: 'hello\n', state: 'rejected', error: 'exists' })
  })
})

describe('sync engine: deletes', () => {
  it('deletes a note that is still the version the user saw', async () => {
    const x = setup({ 'a.md': BASE })
    await x.outbox.put(entry('a.md', 'delete', '', snapOf(BASE)))
    const r = await x.run()
    expect(x.server.calls).toEqual([`remove a.md ${hash(BASE)}`])
    expect(x.server.files.has('a.md')).toBe(false)
    expect(r.deleted).toEqual(['a.md'])
    expect(x.removed).toEqual(['a.md'])
    expect(await x.outbox.all()).toEqual([])
  })

  it('does not delete a note that changed elsewhere; the delete is given up and reported', async () => {
    const x = setup({ 'a.md': BASE + 'more\n' })
    await x.outbox.put(entry('a.md', 'delete', '', snapOf(BASE)))
    const r = await x.run()
    expect(x.server.files.get('a.md')).toBe(BASE + 'more\n')
    expect(r).toMatchObject({ deleted: [], deleteRefused: ['a.md'] })
    expect(await x.outbox.all()).toEqual([])
    expect(x.stored.at(-1)).toEqual(dto('a.md', BASE + 'more\n')) // the copy gets the note back
    expect(x.removed).toEqual([])
  })

  it('is done when the note is already gone', async () => {
    const x = setup()
    await x.outbox.put(entry('a.md', 'delete', '', snapOf(BASE)))
    const r = await x.run()
    expect(r).toMatchObject({ deleted: [], deleteRefused: [], stopped: null })
    expect(await x.outbox.all()).toEqual([])
  })

  it('tries again later when refused only because the file was just written', async () => {
    const x = setup({ 'a.md': BASE })
    await x.outbox.put(entry('a.md', 'delete', '', snapOf(BASE)))
    x.server.hot.add('a.md')
    const r = await x.run()
    expect(r).toMatchObject({ deleted: [], deleteRefused: [] })
    expect(x.server.files.has('a.md')).toBe(true)
    expect(await x.outbox.get('a.md')).toMatchObject({ kind: 'delete', state: 'pending' })
    expect((await x.run()).deleted).toEqual(['a.md'])
  })
})

describe('sync engine driven by outbox changes, as the app drives it', () => {
  /** Runs the engine again whenever the outbox changed, like runtime.ts. */
  async function settle(x: ReturnType<typeof setup>, limit = 20) {
    let dirty = true
    x.outbox.subscribe(() => void (dirty = true))
    let runs = 0
    while (dirty && runs < limit) {
      dirty = false
      runs++
      await x.run()
    }
    return runs
  }

  it('comes to rest on a conflict instead of sending it over and over', async () => {
    const x = setup({ 'a.md': 'one\ntwo\nthree (theirs)\nfour\nfive\n' })
    await x.outbox.put(entry('a.md', 'edit', 'one\ntwo\nthree (mine)\nfour\nfive\n', snapOf(BASE)))
    expect(await settle(x)).toBeLessThanOrEqual(2)
    expect(x.server.calls).toHaveLength(1)
  })

  it('comes to rest while the server takes nothing', async () => {
    const x = setup({ 'a.md': BASE })
    await x.outbox.put(entry('a.md', 'edit', MINE, snapOf(BASE)))
    x.server.fail = new ApiError(403, 'read_only', '')
    expect(await settle(x)).toBeLessThanOrEqual(2)
  })

  it('comes to rest on a delete that has to wait', async () => {
    const x = setup({ 'a.md': BASE })
    await x.outbox.put(entry('a.md', 'delete', '', snapOf(BASE)))
    x.server.hot.add('a.md')
    expect(await settle(x, 1)).toBe(1)
  })
})

describe('outbox', () => {
  it('replaces an entry only if it is still the one that was looked at', async () => {
    const x = setup()
    const e = entry('a.md', 'edit', MINE, snapOf(BASE))
    await x.outbox.put(e)
    await x.outbox.remove('a.md') // discarded elsewhere in the meantime
    expect(await x.outbox.replaceIf(e, { ...e, tried: [MINE] })).toBe(false)
    expect(await x.outbox.get('a.md')).toBeUndefined() // not brought back
  })

  it('decides and writes in one step of the storage', async () => {
    // Another tab has its own Outbox over the same storage; nothing may get
    // between the look and the write.
    const x = setup()
    const e = entry('a.md', 'edit', MINE, snapOf(BASE))
    await x.outbox.put(e)
    const updates: string[] = []
    const real = x.table.update.bind(x.table)
    x.table.update = (k, fn) => {
      updates.push(k)
      return real(k, fn)
    }
    const gets = x.table.get.bind(x.table)
    let read = 0
    x.table.get = (k) => {
      read++
      return gets(k)
    }
    expect(await x.outbox.replaceIf(e, null)).toBe(true)
    expect(updates).toEqual(['a.md'])
    expect(read).toBe(0)
  })
})
