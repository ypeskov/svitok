import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type FileDTO } from './api'
import { DocController, type DocApi, type DocTimings } from './doc'

const T: DocTimings = { autosaveMs: 100, maxWaitMs: 400, soonMs: 10, retryMs: 300, unstableMs: 5 }
const hash = (s: string) => 'h:' + s
const file = (content: string, unstable = false): FileDTO => ({ path: 'n.md', content, unstable, version: { hash: hash(content), mtimeNs: 0, size: content.length } })

/** A fake server holding one file. `disk = null` means the file is gone. */
class Fake implements DocApi {
  disk: string | null
  saves: { content: string; base: string }[] = []
  failNext: ApiError | null = null
  beforeSave: (() => void) | null = null
  unstableReads = 0
  constructor(content: string | null) {
    this.disk = content
  }
  async read(): Promise<FileDTO> {
    await Promise.resolve()
    if (this.disk === null) throw new ApiError(404, 'not_found', '')
    if (this.unstableReads > 0) {
      this.unstableReads--
      return file('', true)
    }
    return file(this.disk)
  }
  async save(_p: string, content: string, base: string) {
    await Promise.resolve()
    this.beforeSave?.()
    this.beforeSave = null
    if (this.failNext) {
      const e = this.failNext
      this.failNext = null
      throw e
    }
    this.saves.push({ content, base })
    if (base === '') {
      if (this.disk !== null) throw new ApiError(409, 'exists', '')
    } else if (this.disk === null) throw new ApiError(409, 'conflict', '', undefined, true)
    else if (hash(this.disk) !== base) throw new ApiError(409, 'conflict', '', file(this.disk))
    this.disk = content
    return { path: 'n.md', version: file(content).version }
  }
}

const BASE = 'one\ntwo\nthree\nfour\nfive\n'

async function open(content: string | null = BASE) {
  const fake = new Fake(content)
  const doc = new DocController('n.md', fake, false, T)
  await vi.advanceTimersByTimeAsync(1)
  return { fake, doc }
}
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const changed = (doc: DocController, content: string) => doc.onRemote({ type: 'changed', path: 'n.md', hash: hash(content) })

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('DocController', () => {
  it('loads and autosaves after a quiet period, with the base version', async () => {
    const { fake, doc } = await open()
    expect(doc.getState()).toMatchObject({ status: 'ready', text: BASE, dirty: false })
    doc.edit(BASE + 'six\n')
    expect(doc.getState().dirty).toBe(true)
    await tick(50)
    doc.edit(BASE + 'six!\n')
    await tick(99)
    expect(fake.saves.length).toBe(0)
    await tick(5)
    expect(fake.saves).toEqual([{ content: BASE + 'six!\n', base: hash(BASE) }])
    expect(doc.getState()).toMatchObject({ dirty: false, saving: false })
    expect(doc.getState().base!.hash).toBe(hash(BASE + 'six!\n'))
  })

  it('saves at least every maxWait while typing continuously', async () => {
    const { fake, doc } = await open()
    for (let i = 0; i < 12; i++) {
      doc.edit(BASE + 'x'.repeat(i + 1))
      await tick(50)
    }
    expect(fake.saves.length).toBeGreaterThanOrEqual(1)
  })

  it('does not save when the text returns to the base', async () => {
    const { fake, doc } = await open()
    doc.edit(BASE + 'x')
    doc.edit(BASE)
    await tick(500)
    expect(fake.saves.length).toBe(0)
  })

  it('saves again if the text changed while a save was in flight', async () => {
    const { fake, doc } = await open()
    doc.edit('a')
    fake.beforeSave = () => doc.edit('ab')
    await tick(150)
    await tick(150)
    expect(fake.saves.map((s) => s.content)).toEqual(['a', 'ab'])
    expect(fake.saves[1]!.base).toBe(hash('a'))
    expect(doc.getState().dirty).toBe(false)
  })

  it('reloads silently when the disk changes and there are no local edits', async () => {
    const { fake, doc } = await open()
    fake.disk = BASE + 'remote\n'
    changed(doc, fake.disk)
    await tick(1)
    expect(doc.getState()).toMatchObject({ text: BASE + 'remote\n', dirty: false, reloads: 1, conflict: null })
    expect(fake.saves.length).toBe(0)
  })

  it('ignores the echo of its own save', async () => {
    const { fake, doc } = await open()
    doc.edit('mine')
    await tick(150)
    const rev = doc.getState().externalRev
    const spy = vi.spyOn(fake, 'read')
    changed(doc, 'mine')
    await tick(10)
    expect(spy).not.toHaveBeenCalled()
    expect(doc.getState().externalRev).toBe(rev)
  })

  it('merges a remote change into local edits and saves the result', async () => {
    const { fake, doc } = await open()
    doc.edit('ONE\ntwo\nthree\nfour\nfive\n')
    fake.disk = BASE + 'six\n'
    changed(doc, fake.disk)
    await tick(1)
    expect(doc.getState()).toMatchObject({ text: 'ONE\ntwo\nthree\nfour\nfive\nsix\n', merges: 1, conflict: null, dirty: true })
    await tick(150)
    expect(fake.disk).toBe('ONE\ntwo\nthree\nfour\nfive\nsix\n')
    expect(fake.saves.at(-1)!.base).toBe(hash(BASE + 'six\n'))
    expect(doc.getState().dirty).toBe(false)
  })

  it('merges when the save itself is rejected', async () => {
    const { fake, doc } = await open()
    doc.edit('ONE\ntwo\nthree\nfour\nfive\n')
    fake.disk = BASE + 'six\n' // no watcher event yet
    await tick(150)
    await tick(50)
    expect(fake.disk).toBe('ONE\ntwo\nthree\nfour\nfive\nsix\n')
    expect(doc.getState()).toMatchObject({ merges: 1, dirty: false, conflict: null })
  })

  it('raises a conflict when both sides changed the same line, and never saves over it', async () => {
    const { fake, doc } = await open()
    doc.edit('one\nMINE\nthree\nfour\nfive\n')
    fake.disk = 'one\nTHEIRS\nthree\nfour\nFIVE\n'
    await tick(150)
    const c = doc.getState().conflict
    expect(c).toMatchObject({ kind: 'changed', conflicts: 1, merged: 'one\nMINE\nthree\nfour\nFIVE\n' })
    expect(doc.getState().text).toBe('one\nMINE\nthree\nfour\nfive\n')
    doc.edit('ignored while in conflict')
    await tick(1000)
    expect(fake.disk).toBe('one\nTHEIRS\nthree\nfour\nFIVE\n')
  })

  it('resolves a conflict three ways', async () => {
    const setup = async () => {
      const r = await open()
      r.doc.edit('one\nMINE\nthree\nfour\nfive\n')
      r.fake.disk = 'one\nTHEIRS\nthree\nfour\nfive\n'
      await tick(150)
      expect(r.doc.getState().conflict).not.toBeNull()
      return r
    }
    let { fake, doc } = await setup()
    await doc.resolve('disk')
    expect(doc.getState()).toMatchObject({ text: 'one\nTHEIRS\nthree\nfour\nfive\n', dirty: false, conflict: null })
    expect(fake.disk).toBe('one\nTHEIRS\nthree\nfour\nfive\n')

    ;({ fake, doc } = await setup())
    await doc.resolve('mine')
    expect(fake.disk).toBe('one\nMINE\nthree\nfour\nfive\n')
    expect(fake.saves.at(-1)!.base).toBe(hash('one\nTHEIRS\nthree\nfour\nfive\n'))
    expect(doc.getState()).toMatchObject({ dirty: false, conflict: null })

    ;({ fake, doc } = await setup())
    await doc.resolve('merged', 'one\nBOTH\nthree\nfour\nfive\n')
    expect(fake.disk).toBe('one\nBOTH\nthree\nfour\nfive\n')
    expect(doc.getState().text).toBe('one\nBOTH\nthree\nfour\nfive\n')
  })

  it('"keep mine" conflicts again if the disk moved after the view was shown', async () => {
    const { fake, doc } = await open()
    doc.edit('one\nMINE\nthree\nfour\nfive\n')
    fake.disk = 'one\nTHEIRS\nthree\nfour\nfive\n'
    await tick(150)
    fake.disk = 'one\nTHEIRS 2\nthree\nfour\nfive\n'
    await doc.resolve('mine')
    expect(fake.disk).toBe('one\nTHEIRS 2\nthree\nfour\nfive\n')
    expect(doc.getState().conflict).toMatchObject({ kind: 'changed', theirs: { content: 'one\nTHEIRS 2\nthree\nfour\nfive\n' } })
  })

  it('updates an open conflict when the disk changes again, and drops it if the disk comes back', async () => {
    const { fake, doc } = await open()
    doc.edit('one\nMINE\nthree\nfour\nfive\n')
    fake.disk = ''
    changed(doc, '') // a writer truncated the file and is still writing
    await tick(1)
    expect(doc.getState().conflict).not.toBeNull()
    fake.disk = BASE + 'six\n'
    changed(doc, fake.disk)
    await tick(1)
    expect(doc.getState()).toMatchObject({ conflict: null, text: 'one\nMINE\nthree\nfour\nfive\nsix\n', merges: 1 })

    const b = await open()
    b.doc.edit('one\nMINE\nthree\nfour\nfive\n')
    b.fake.disk = 'one\nX\nthree\nfour\nfive\n'
    changed(b.doc, b.fake.disk)
    await tick(1)
    expect(b.doc.getState().conflict).not.toBeNull()
    b.fake.disk = BASE
    changed(b.doc, BASE)
    await tick(50)
    expect(b.doc.getState().conflict).toBeNull()
    expect(b.fake.disk).toBe('one\nMINE\nthree\nfour\nfive\n')
  })

  it('waits out a half-written file', async () => {
    const { fake, doc } = await open()
    fake.disk = BASE + 'remote\n'
    fake.unstableReads = 2
    changed(doc, fake.disk)
    await tick(30)
    expect(doc.getState().text).toBe(BASE + 'remote\n')
  })

  it('handles deletion on disk: clean note closes, edited note asks', async () => {
    const a = await open()
    a.fake.disk = null
    a.doc.onRemote({ type: 'deleted', path: 'n.md' })
    await tick(1)
    expect(a.doc.getState().status).toBe('missing')
    a.fake.disk = 'back'
    a.doc.onRemote({ type: 'created', path: 'n.md', hash: hash('back') })
    await tick(1)
    expect(a.doc.getState()).toMatchObject({ status: 'ready', text: 'back' })

    const b = await open()
    b.doc.edit('my text')
    b.fake.disk = null
    await tick(150)
    expect(b.doc.getState().conflict).toEqual({ kind: 'deleted' })
    await b.doc.resolve('mine')
    expect(b.fake.disk).toBe('my text')
    expect(b.fake.saves.at(-1)!.base).toBe('')
    expect(b.doc.getState()).toMatchObject({ conflict: null, dirty: false, status: 'ready' })

    const c = await open()
    c.doc.edit('my text')
    c.fake.disk = null
    await tick(150)
    await c.doc.resolve('disk')
    expect(c.doc.getState().status).toBe('missing')
    expect(c.fake.disk).toBeNull()
  })

  it('restoring a deleted note does not overwrite one that reappeared', async () => {
    const { fake, doc } = await open()
    doc.edit('my text')
    fake.disk = null
    await tick(150)
    fake.disk = 'recreated by someone'
    await doc.resolve('mine')
    expect(fake.disk).toBe('recreated by someone')
    expect(doc.getState().conflict).toMatchObject({ kind: 'changed', theirs: { content: 'recreated by someone' } })
  })

  it('defers a remote change that arrives during a save', async () => {
    const { fake, doc } = await open()
    doc.edit('ONE\ntwo\nthree\nfour\nfive\n')
    fake.beforeSave = () => changed(doc, 'whatever')
    await tick(150)
    // Save succeeded; an external writer then appends.
    expect(fake.disk).toBe('ONE\ntwo\nthree\nfour\nfive\n')
    expect(doc.getState().dirty).toBe(false)
  })

  it('keeps the text and retries after a network error', async () => {
    const { fake, doc } = await open()
    fake.failNext = new ApiError(0, 'network', '')
    doc.edit('mine')
    await tick(150)
    expect(doc.getState()).toMatchObject({ saveError: 'network', dirty: true, text: 'mine' })
    await tick(350)
    expect(fake.disk).toBe('mine')
    expect(doc.getState()).toMatchObject({ saveError: null, dirty: false })
  })

  it('flush saves immediately; read-only documents never save', async () => {
    const { fake, doc } = await open()
    doc.edit('now')
    await doc.flush()
    expect(fake.disk).toBe('now')

    const ro = new DocController('n.md', fake, true, T)
    await tick(1)
    ro.edit('nope')
    await tick(500)
    expect(fake.disk).toBe('now')
  })

  it('reports missing and binary files', async () => {
    const a = await open(null)
    expect(a.doc.getState().status).toBe('missing')
    const fake = new Fake('x')
    fake.read = async () => {
      throw new ApiError(415, 'binary', '')
    }
    const doc = new DocController('p.jpg', fake, true, T)
    await tick(1)
    expect(doc.getState().status).toBe('binary')
  })
})
