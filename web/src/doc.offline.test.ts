import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type FileDTO } from './api'
import { DocController, type DocApi, type DocTimings, type Snapshot } from './doc'

/** What the DocController does with text that was typed without the server
 *  (offline mode): it continues from it and sends it the ordinary way. */

const T: DocTimings = { autosaveMs: 100, maxWaitMs: 400, soonMs: 10, retryMs: 300, unstableMs: 5 }
const hash = (s: string) => 'h:' + s
const file = (content: string): FileDTO => ({ path: 'n.md', content, version: { hash: hash(content), mtimeNs: 0, size: content.length } })
const snapOf = (content: string): Snapshot => ({ content, hash: hash(content) })
const NEW: Snapshot = { content: '', hash: '' }

/** A fake server holding one file, answering like the real one: a create
 *  onto an existing note is a conflict that carries the note. */
class Fake implements DocApi {
  saves: { content: string; base: string }[] = []
  reads = 0
  offline = false
  stored: { text: string; base: Snapshot } | null = null
  constructor(public disk: string | null) {}
  async read(): Promise<FileDTO> {
    await Promise.resolve()
    this.reads++
    if (this.offline) throw new ApiError(0, 'network', '')
    if (this.disk === null) throw new ApiError(404, 'not_found', '')
    return file(this.disk)
  }
  async save(_p: string, content: string, base: string) {
    await Promise.resolve()
    if (this.offline) throw new ApiError(0, 'network', '')
    this.saves.push({ content, base })
    if (this.disk === null) {
      if (base !== '') throw new ApiError(409, 'conflict', '', undefined, true)
    } else if (base === '' || hash(this.disk) !== base) throw new ApiError(409, 'conflict', '', file(this.disk))
    this.disk = content
    return { path: 'n.md', version: file(content).version }
  }
  async draft() {
    await Promise.resolve()
    return this.stored
  }
  /** Texts this device sent without getting an answer. */
  tried: string[] = []
  sentEarlier(content: string) {
    return this.tried.includes(content)
  }
}

const BASE = 'one\ntwo\nthree\nfour\nfive\n'
const MINE = 'one\ntwo\nthree\nfour\nfive\nsix (typed offline)\n'

async function open(disk: string | null, stored: Fake['stored'], offline = false) {
  const fake = new Fake(disk)
  fake.stored = stored
  fake.offline = offline
  const doc = new DocController('n.md', fake, false, T)
  await vi.advanceTimersByTimeAsync(1)
  return { fake, doc }
}
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('DocController with unsent text', () => {
  it('without a stored draft loads from the server as always', async () => {
    const { fake, doc } = await open(BASE, null)
    expect(doc.getState()).toMatchObject({ status: 'ready', text: BASE, dirty: false })
    expect(fake.reads).toBe(1)
  })

  it('continues from the draft and saves it against the version it was based on', async () => {
    const { fake, doc } = await open(BASE, { text: MINE, base: snapOf(BASE) })
    expect(doc.getState()).toMatchObject({ status: 'ready', text: MINE, dirty: true })
    expect(doc.getState().base).toEqual(snapOf(BASE))
    await tick(20)
    expect(fake.saves).toEqual([{ content: MINE, base: hash(BASE) }])
    expect(fake.disk).toBe(MINE)
    expect(doc.getState()).toMatchObject({ dirty: false, saveError: null, conflict: null })
  })

  it('shows the draft without the server and sends it when the server is back', async () => {
    const { fake, doc } = await open(BASE, { text: MINE, base: snapOf(BASE) }, true)
    expect(doc.getState()).toMatchObject({ status: 'ready', text: MINE, dirty: true })
    await tick(20)
    expect(doc.getState()).toMatchObject({ dirty: true, saveError: 'network' })
    expect(fake.disk).toBe(BASE)
    doc.edit(MINE + 'seven\n')
    fake.offline = false
    await tick(T.retryMs + 20)
    expect(fake.disk).toBe(MINE + 'seven\n')
    expect(doc.getState()).toMatchObject({ dirty: false, saveError: null })
  })

  it('merges the draft with a change made elsewhere in other lines', async () => {
    const theirs = 'ONE (changed elsewhere)\ntwo\nthree\nfour\nfive\n'
    const { fake, doc } = await open(theirs, { text: MINE, base: snapOf(BASE) })
    await tick(50)
    const merged = 'ONE (changed elsewhere)\ntwo\nthree\nfour\nfive\nsix (typed offline)\n'
    expect(fake.disk).toBe(merged)
    // The first save named the old version and was refused; the merged
    // text went out against the version the server showed.
    expect(fake.saves).toEqual([
      { content: MINE, base: hash(BASE) },
      { content: merged, base: hash(theirs) },
    ])
    expect(doc.getState()).toMatchObject({ text: merged, dirty: false, conflict: null, merges: 1 })
  })

  it('asks the user when the same lines were changed elsewhere, and writes nothing', async () => {
    const mine = 'one\ntwo\nthree (mine)\nfour\nfive\n'
    const theirs = 'one\ntwo\nthree (theirs)\nfour\nfive\n'
    const { fake, doc } = await open(theirs, { text: mine, base: snapOf(BASE) })
    await tick(50)
    expect(fake.disk).toBe(theirs)
    const s = doc.getState()
    expect(s.conflict).toMatchObject({ kind: 'changed', theirs: snapOf(theirs) })
    expect(s.text).toBe(mine)
    expect(s.base).toEqual(snapOf(BASE)) // still the version my text started from
    await doc.resolve('mine')
    expect(fake.disk).toBe(mine)
    expect(fake.saves.at(-1)).toEqual({ content: mine, base: hash(theirs) })
  })

  it('does nothing more when the server already has the draft', async () => {
    // The save reached the server last time, only its answer did not.
    const { fake, doc } = await open(MINE, { text: MINE, base: snapOf(BASE) })
    await tick(50)
    expect(fake.disk).toBe(MINE)
    expect(doc.getState()).toMatchObject({ dirty: false, conflict: null, text: MINE })
    expect(doc.getState().base).toEqual(snapOf(MINE))
  })

  it('offers to restore a note that was deleted elsewhere', async () => {
    const { fake, doc } = await open(null, { text: MINE, base: snapOf(BASE) })
    await tick(50)
    expect(doc.getState().conflict).toEqual({ kind: 'deleted' })
    expect(fake.disk).toBeNull()
    await doc.resolve('mine')
    expect(fake.disk).toBe(MINE)
  })
})

describe('DocController with a note created without the server', () => {
  it('creates the note, also when nothing was typed into it', async () => {
    const { fake, doc } = await open(null, { text: '', base: NEW })
    expect(doc.getState()).toMatchObject({ status: 'ready', text: '', dirty: true })
    await tick(20)
    expect(fake.saves).toEqual([{ content: '', base: '' }])
    expect(fake.disk).toBe('')
    expect(doc.getState()).toMatchObject({ dirty: false })
    expect(doc.getState().base).toEqual(snapOf(''))
  })

  it('stays unsaved while there is no server, whatever is typed', async () => {
    const { fake, doc } = await open(null, { text: '', base: NEW }, true)
    await tick(20)
    doc.edit('hello\n')
    expect(doc.getState().dirty).toBe(true)
    doc.edit('') // back to the empty text it started with: still not on the server
    expect(doc.getState().dirty).toBe(true)
    await tick(T.retryMs + T.autosaveMs + 20)
    expect(fake.saves).toEqual([])
    expect(doc.getState()).toMatchObject({ status: 'ready', dirty: true, conflict: null })
  })

  it('is not taken for a deleted note when the connection returns', async () => {
    const { fake, doc } = await open(null, { text: 'hello\n', base: NEW }, true)
    await tick(20)
    fake.offline = false
    await doc.refresh() // what the reconnect does to the open note
    await tick(20)
    expect(doc.getState()).toMatchObject({ status: 'ready', conflict: null, dirty: false })
    expect(fake.disk).toBe('hello\n')
    expect(fake.reads).toBe(0)
  })

  it('does not overwrite a note of the same name made elsewhere meanwhile', async () => {
    const { fake, doc } = await open('theirs\n', { text: 'mine\n', base: NEW })
    await tick(50)
    expect(fake.disk).toBe('theirs\n')
    const c = doc.getState().conflict
    expect(c).toMatchObject({ kind: 'changed', theirs: snapOf('theirs\n') })
    await doc.resolve('disk')
    expect(doc.getState()).toMatchObject({ text: 'theirs\n', dirty: false })
    expect(fake.disk).toBe('theirs\n')
  })

  it('takes the note made elsewhere when it has the same text', async () => {
    const { fake, doc } = await open('same\n', { text: 'same\n', base: NEW })
    await tick(50)
    expect(doc.getState()).toMatchObject({ dirty: false, conflict: null })
    expect(doc.getState().base).toEqual(snapOf('same\n'))
    expect(fake.disk).toBe('same\n')
  })
})

describe('DocController and a save whose answer was lost', () => {
  const SENT = 'one\ntwo\nlast typed'
  const MORE = 'one\ntwo\nlast typed and more'
  const START = 'one\ntwo\nlast'

  it('continues from that save instead of reporting a conflict with itself', async () => {
    // SENT reached the disk; the device only knows it tried.
    const { fake, doc } = await open(SENT, { text: MORE, base: snapOf(START) }, true)
    fake.tried = [SENT]
    fake.offline = false
    await doc.refresh() // the reconnect: the disk is compared with the editor
    await tick(20)
    expect(doc.getState()).toMatchObject({ conflict: null, dirty: false, text: MORE, merges: 0 })
    expect(fake.disk).toBe(MORE)
    expect(fake.saves.at(-1)).toEqual({ content: MORE, base: hash(SENT) })
  })

  it('does the same when the save, not the re-read, finds it out', async () => {
    const { fake, doc } = await open(SENT, { text: MORE, base: snapOf(START) })
    fake.tried = [SENT]
    await tick(50)
    expect(doc.getState()).toMatchObject({ conflict: null, dirty: false })
    expect(fake.saves).toEqual([
      { content: MORE, base: hash(START) },
      { content: MORE, base: hash(SENT) },
    ])
    expect(fake.disk).toBe(MORE)
  })

  it('still reports a conflict with anything else on the disk', async () => {
    const { fake, doc } = await open('one\ntwo\nlast by someone else', { text: MORE, base: snapOf(START) })
    fake.tried = [SENT]
    await tick(50)
    expect(doc.getState().conflict).toMatchObject({ kind: 'changed' })
    expect(fake.disk).toBe('one\ntwo\nlast by someone else')
  })
})
