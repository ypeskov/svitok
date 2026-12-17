import { describe, expect, it } from 'vitest'
import { ApiError, type FileDTO } from '../api'
import { MAX_ATTACHMENT, Mirror, type FileRec, type HashedEntry, type SyncNet } from './mirror'
import { MemoryTable } from './store'

const hash = (s: string) => 'h:' + s

/** A server holding files; binary ones are refused as text. */
class Net implements SyncNet {
  files = new Map<string, { content: string; binary?: boolean; size?: number; noHash?: boolean; mtimeNs?: number }>()
  dirs: string[] = []
  reads: string[] = []
  raws: string[] = []
  pruned: string[][] = []
  down = false
  /** Runs when a read of this path is answered, before the answer is used. */
  onRead = new Map<string, () => Promise<void> | void>()
  failRead = new Map<string, ApiError>()

  set(path: string, content: string, extra: Partial<{ binary: boolean; size: number; noHash: boolean; mtimeNs: number }> = {}) {
    this.files.set(path, { content, ...extra })
  }
  async treeHashes(): Promise<HashedEntry[]> {
    if (this.down) throw new ApiError(0, 'network', '')
    const out: HashedEntry[] = this.dirs.map((path) => ({ path, dir: true, size: 0, mtimeNs: 1 }))
    for (const [path, f] of this.files) out.push({ path, dir: false, size: f.size ?? f.content.length, mtimeNs: f.mtimeNs ?? 5, ...(f.noHash ? {} : { hash: hash(f.content) }) })
    return out
  }
  async read(path: string): Promise<FileDTO> {
    this.reads.push(path)
    if (this.down) throw new ApiError(0, 'network', '')
    const err = this.failRead.get(path)
    if (err) throw err
    const f = this.files.get(path)
    if (!f) throw new ApiError(404, 'not_found', '')
    if (f.binary) throw new ApiError(415, 'binary', '')
    const dto: FileDTO = { path, content: f.content, version: { hash: hash(f.content), mtimeNs: f.mtimeNs ?? 5, size: f.content.length } }
    await this.onRead.get(path)?.()
    return dto
  }
  async fetchRaw(path: string) {
    if (this.down) throw new ApiError(0, 'network', '')
    this.raws.push(path)
  }
  async pruneRaw(keep: Set<string>) {
    this.pruned.push([...keep].sort())
  }
}

function setup() {
  const files = new MemoryTable<FileRec>()
  const meta = new MemoryTable<unknown>()
  return { net: new Net(), files, meta, mirror: new Mirror(files, meta) }
}

describe('offline copy', () => {
  it('fetches every note once and nothing again while nothing changes', async () => {
    const x = setup()
    x.net.dirs = ['d']
    x.net.set('a.md', 'A\n')
    x.net.set('d/b.md', 'B\n')
    const progress: string[] = []
    expect(await x.mirror.sync(x.net, (p) => progress.push(`${p.done}/${p.total}`))).toBe(true)
    expect(await x.mirror.get('a.md')).toMatchObject({ content: 'A\n', hash: hash('A\n') })
    expect(await x.mirror.get('d/b.md')).toMatchObject({ content: 'B\n', hash: hash('B\n') })
    expect((await x.mirror.tree())?.map((e) => e.path).sort()).toEqual(['a.md', 'd', 'd/b.md'])
    expect(await x.mirror.complete()).toBe(true)
    expect(progress.at(-1)).toBe('2/2')

    x.net.reads = []
    expect(await x.mirror.sync(x.net)).toBe(true)
    expect(x.net.reads).toEqual([])
  })

  it('fetches again what has another hash, and forgets what is gone', async () => {
    const x = setup()
    x.net.set('a.md', 'A\n')
    x.net.set('b.md', 'B\n')
    x.net.set('c.md', 'C\n')
    await x.mirror.sync(x.net)
    x.net.reads = []
    x.net.set('a.md', 'A2\n')
    x.net.files.delete('b.md')
    expect(await x.mirror.sync(x.net)).toBe(true)
    expect(x.net.reads).toEqual(['a.md'])
    expect(await x.mirror.get('a.md')).toMatchObject({ content: 'A2\n', hash: hash('A2\n') })
    expect(await x.mirror.get('b.md')).toBeUndefined()
    expect((await x.mirror.tree())?.map((e) => e.path).sort()).toEqual(['a.md', 'c.md'])
  })

  it('stores a hash only together with the content the server gave with it', async () => {
    // The listing is behind: it still names the hash of the old content.
    const x = setup()
    x.net.set('a.md', 'old\n')
    const listed = await x.net.treeHashes()
    x.net.set('a.md', 'new\n')
    x.net.treeHashes = async () => listed
    await x.mirror.sync(x.net)
    expect(await x.mirror.get('a.md')).toMatchObject({ content: 'new\n', hash: hash('new\n') })
  })

  it('compares by size and time where the listing has no hash', async () => {
    const x = setup()
    x.net.set('big.md', 'big\n', { noHash: true, mtimeNs: 5 })
    await x.mirror.sync(x.net)
    x.net.reads = []
    await x.mirror.sync(x.net)
    expect(x.net.reads).toEqual([])
    x.net.set('big.md', 'BIG\n', { noHash: true, mtimeNs: 6 })
    await x.mirror.sync(x.net)
    expect(x.net.reads).toEqual(['big.md'])
    expect(await x.mirror.get('big.md')).toMatchObject({ content: 'BIG\n' })
  })

  it('keeps attachments through the raw cache, not as text', async () => {
    const x = setup()
    x.net.set('a.md', 'A\n')
    x.net.set('pic.png', 'PNG', { binary: true })
    x.net.set('huge.bin', 'x', { binary: true, size: MAX_ATTACHMENT + 1 })
    x.net.set('big.pdf', 'x', { binary: true, size: 3 << 20 })
    expect(await x.mirror.sync(x.net)).toBe(true)
    x.net.set('drawing.svg', '<svg/>')
    x.net.set('notes.txt', 'plain\n')
    expect(await x.mirror.sync(x.net)).toBe(true)
    // Text that is not a note is kept both ways: as text and as bytes.
    expect(x.net.raws.sort()).toEqual(['big.pdf', 'drawing.svg', 'notes.txt', 'pic.png'])
    expect(await x.mirror.get('drawing.svg')).toMatchObject({ content: '<svg/>' })
    expect(x.net.raws).not.toContain('a.md')
    expect(x.net.reads).not.toContain('big.pdf') // too large to be tried as text
    expect(x.net.reads).not.toContain('huge.bin')
    const pic = await x.mirror.get('pic.png')
    expect(pic).toMatchObject({ hash: hash('PNG') })
    expect(pic!.content).toBeUndefined()
    // Attachments that left the vault are dropped from the cache.
    expect(x.net.pruned.at(-1)).toEqual(['a.md', 'big.pdf', 'drawing.svg', 'huge.bin', 'notes.txt', 'pic.png'])
    x.net.raws = []
    await x.mirror.sync(x.net)
    expect(x.net.raws).toEqual([])
  })

  it('stops when the server goes away, keeps what it has, and finishes later', async () => {
    const x = setup()
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) x.net.set(n + '.md', n)
    x.net.onRead.set('a.md', () => void (x.net.down = true))
    expect(await x.mirror.sync(x.net)).toBe(false)
    expect(await x.mirror.complete()).toBe(false)
    expect(await x.mirror.get('a.md')).toMatchObject({ content: 'a' })
    x.net.down = false
    x.net.onRead.clear()
    expect(await x.mirror.sync(x.net)).toBe(true)
    expect((await x.mirror.all()).length).toBe(8)
    expect(await x.mirror.complete()).toBe(true)
  })

  it('a file that vanished or is refused during the pass does not stop it', async () => {
    const x = setup()
    x.net.set('a.md', 'A\n')
    x.net.set('b.md', 'B\n')
    x.net.failRead.set('a.md', new ApiError(404, 'not_found', ''))
    expect(await x.mirror.sync(x.net)).toBe(true)
    expect(await x.mirror.get('b.md')).toBeDefined()
    expect(await x.mirror.get('a.md')).toBeUndefined()
  })

  it('does not let a slow download overwrite something newer', async () => {
    const x = setup()
    x.net.set('a.md', 'old\n')
    // While the old content is on its way, a save from this device succeeds.
    x.net.onRead.set('a.md', () => x.mirror.put({ path: 'a.md', content: 'saved here\n', version: { hash: hash('saved here\n'), mtimeNs: 9, size: 11 } }))
    await x.mirror.sync(x.net)
    expect(await x.mirror.get('a.md')).toMatchObject({ content: 'saved here\n', hash: hash('saved here\n') })
  })

  it('stays empty when it is wiped in the middle of a pass', async () => {
    const x = setup()
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) x.net.set(n + '.md', n)
    x.net.onRead.set('b.md', () => x.mirror.wipe())
    expect(await x.mirror.sync(x.net)).toBe(false)
    expect(await x.mirror.all()).toEqual([])
    expect(await x.mirror.tree()).toBeNull()
    expect(await x.mirror.complete()).toBe(false)
    expect(x.files.map.size).toBe(0)
    expect(x.meta.map.size).toBe(0)
  })

  it('does not store a file caught in the middle of a write', async () => {
    const x = setup()
    await x.mirror.put({ path: 'a.md', content: '', unstable: true, version: { hash: hash(''), mtimeNs: 1, size: 0 } })
    expect(await x.mirror.get('a.md')).toBeUndefined()
  })

  it('stops storing once it is told the copy is being removed elsewhere', async () => {
    const x = setup()
    x.net.set('a.md', 'A\n')
    x.net.set('b.md', 'B\n')
    x.net.set('pic.png', 'PNG', { binary: true })
    // Another tab turns the switch off while this pass reads its first file.
    x.net.onRead.set('a.md', () => x.mirror.halt())
    x.net.onRead.set('b.md', () => x.mirror.halt())
    expect(await x.mirror.sync(x.net)).toBe(false)
    expect(await x.files.keys()).toEqual([])
    expect(await x.mirror.complete()).toBe(false)
    expect(x.net.pruned).toEqual([])
    // A single change that was on its way is not stored either.
    x.net.onRead.clear()
    x.net.onRead.set('a.md', () => x.mirror.halt())
    await x.mirror.apply({ type: 'changed', path: 'a.md', hash: hash('A\n') }, x.net)
    expect(await x.files.keys()).toEqual([])
  })

  it('follows single change events', async () => {
    const x = setup()
    x.net.set('a.md', 'A\n')
    await x.mirror.sync(x.net)
    x.net.reads = []
    await x.mirror.apply({ type: 'changed', path: 'a.md', hash: hash('A\n') }, x.net) // our own save, already stored
    expect(x.net.reads).toEqual([])
    x.net.set('a.md', 'A2\n')
    await x.mirror.apply({ type: 'changed', path: 'a.md', hash: hash('A2\n') }, x.net)
    expect(await x.mirror.get('a.md')).toMatchObject({ content: 'A2\n' })
    x.net.set('n.md', 'N\n')
    await x.mirror.apply({ type: 'created', path: 'n.md', hash: hash('N\n') }, x.net)
    expect(await x.mirror.get('n.md')).toMatchObject({ content: 'N\n' })
    await x.mirror.apply({ type: 'deleted', path: 'a.md' }, x.net)
    expect(await x.mirror.get('a.md')).toBeUndefined()
    // Unreachable: what is there stays.
    x.net.down = true
    await x.mirror.apply({ type: 'changed', path: 'n.md', hash: 'other' }, x.net)
    expect(await x.mirror.get('n.md')).toMatchObject({ content: 'N\n' })
  })
})
