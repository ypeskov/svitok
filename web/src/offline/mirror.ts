/** The copy of the vault kept on this device while "Available offline" is
 *  on: the text of every note with its content hash, and the file list.
 *
 *  It is a cache and nothing more. The hash stored with a file is the one
 *  the server gave together with exactly that content (a read, a save, a
 *  conflict answer), so a save based on a copy names a version the server
 *  really had. The hashes of the listing (`GET /api/tree?hashes=1`) only
 *  decide what to fetch again. */
import type { Entry, FileDTO } from '../api'
import { isMarkdown } from '../lib/links'
import type { Table } from './store'

export interface HashedEntry extends Entry {
  hash?: string
}

export interface FileRec {
  path: string
  /** Text of the file; absent for a file kept only as an attachment. */
  content?: string
  /** The content hash; '' when the server gave none (an attachment whose
   *  listing carried no hash). */
  hash: string
  size: number
  mtimeNs: number
}

export interface SyncNet {
  treeHashes(): Promise<HashedEntry[]>
  read(path: string): Promise<FileDTO>
  /** Fetches an attachment so that the service worker keeps a copy. */
  fetchRaw(path: string): Promise<void>
  /** Forgets attachments that are no longer in the vault. */
  pruneRaw(keep: Set<string>): Promise<void>
}

export interface SyncProgress {
  done: number
  total: number
}

/** Files up to this size are tried as text; larger ones are text only if
 *  they are notes. The same limit the note view uses. */
const MAX_TEXT = 2 << 20
/** Larger attachments are not copied. */
export const MAX_ATTACHMENT = 16 << 20
const TREE_KEY = 'tree'

const isStatus = (e: unknown, ...codes: number[]) => typeof e === 'object' && e !== null && codes.includes((e as { status?: number }).status ?? -1)

export class Mirror {
  /** Bumped by wipe(): work that started before it must not write after. */
  private epoch = 0
  /** Per path, bumped by every write: a download that was on its way when
   *  something newer was stored does not overwrite it. */
  private gen = new Map<string, number>()
  private syncing: Promise<boolean> | null = null
  private again = false

  constructor(
    private files: Table<FileRec>,
    private meta: Table<unknown>,
  ) {}

  private bump(path: string): number {
    const g = (this.gen.get(path) ?? 0) + 1
    this.gen.set(path, g)
    return g
  }

  get(path: string) {
    return this.files.get(path)
  }
  all() {
    return this.files.all()
  }

  /** Stores what the server just returned for a file. */
  async put(f: FileDTO): Promise<void> {
    if (f.unstable) return // caught mid-write; the change event brings the real thing
    const epoch = this.epoch
    this.bump(f.path)
    const rec: FileRec = { path: f.path, content: f.content, hash: f.version.hash, size: f.version.size, mtimeNs: f.version.mtimeNs }
    if (epoch !== this.epoch) return
    await this.files.put(f.path, rec)
    if (epoch !== this.epoch) await this.files.delete(f.path)
  }

  async drop(path: string): Promise<void> {
    this.bump(path)
    await this.files.delete(path)
  }

  async tree(): Promise<Entry[] | null> {
    return ((await this.meta.get(TREE_KEY)) as Entry[] | undefined) ?? null
  }

  async setTree(entries: Entry[]): Promise<void> {
    const epoch = this.epoch
    await this.meta.put(TREE_KEY, entries.map(({ path, dir, size, mtimeNs }) => ({ path, dir, size, mtimeNs })))
    if (epoch !== this.epoch) await this.meta.delete(TREE_KEY)
  }

  /** Whether a full pass has completed since the copy was last emptied. */
  async complete(): Promise<boolean> {
    return (await this.meta.get('complete')) === true
  }

  /** Brings the copy in line with the server. Returns false if it could
   *  not finish (the server went away); what was fetched is kept. Calls
   *  made while a pass is running are folded into one more pass. */
  sync(net: SyncNet, progress?: (p: SyncProgress) => void): Promise<boolean> {
    if (this.syncing) {
      this.again = true
      return this.syncing
    }
    const run = async (): Promise<boolean> => {
      let ok: boolean
      do {
        this.again = false
        ok = await this.pass(net, progress)
      } while (this.again && ok)
      return ok
    }
    this.syncing = run().finally(() => {
      this.syncing = null
    })
    return this.syncing
  }

  private async pass(net: SyncNet, progress?: (p: SyncProgress) => void): Promise<boolean> {
    const epoch = this.epoch
    const live = () => epoch === this.epoch
    let entries: HashedEntry[]
    try {
      entries = await net.treeHashes()
    } catch {
      return false
    }
    if (!live()) return false
    await this.setTree(entries)
    const files = entries.filter((e) => !e.dir)
    const want = new Set(files.map((e) => e.path))
    for (const key of await this.files.keys()) {
      if (!want.has(key) && live()) await this.drop(key)
    }
    const have = new Map((await this.files.all()).map((r) => [r.path, r]))
    const todo = files.filter((e) => {
      const r = have.get(e.path)
      if (!r) return true
      return e.hash ? r.hash !== e.hash : r.size !== e.size || r.mtimeNs !== e.mtimeNs
    })
    let done = 0
    progress?.({ done, total: todo.length })
    let failed = false
    const next = async () => {
      for (;;) {
        const e = todo.shift()
        if (!e || failed || !live()) return
        try {
          await this.fetchOne(e, net, live)
        } catch (err) {
          // Gone or refused in the meantime: the next pass sees it. Anything
          // else means the server cannot be reached; stop here.
          if (!isStatus(err, 404, 413)) failed = true
        }
        progress?.({ done: ++done, total: done + todo.length })
      }
    }
    await Promise.all([next(), next(), next(), next()])
    if (failed || !live()) return false
    try {
      await net.pruneRaw(want)
    } catch {
      /* the attachment cache is best effort */
    }
    await this.meta.put('complete', true)
    if (!live()) await this.meta.delete('complete')
    return live()
  }

  private async fetchOne(e: HashedEntry, net: SyncNet, live: () => boolean): Promise<void> {
    const gen = this.gen.get(e.path) ?? 0
    const fresh = () => live() && (this.gen.get(e.path) ?? 0) === gen
    // Anything but a note may be shown as an image or offered as a
    // download, which is served from the bytes: keep those too. An SVG or a
    // text file is both.
    if (!isMarkdown(e.path) && e.size <= MAX_ATTACHMENT) await net.fetchRaw(e.path)
    if (isMarkdown(e.path) || e.size <= MAX_TEXT) {
      try {
        const f = await net.read(e.path)
        if (fresh()) await this.put(f)
        return
      } catch (err) {
        if (!isStatus(err, 415)) throw err // 415: not text, an attachment only
      }
    }
    if (fresh()) {
      this.bump(e.path)
      await this.files.put(e.path, { path: e.path, hash: e.hash ?? '', size: e.size, mtimeNs: e.mtimeNs })
    }
  }

  /** One file changed on the server (a watcher event). */
  async apply(ev: { type: string; path: string; hash?: string }, net: SyncNet): Promise<void> {
    if (ev.type === 'deleted') {
      await this.drop(ev.path)
      return
    }
    const rec = await this.files.get(ev.path)
    if (rec && ev.hash && rec.hash === ev.hash) return
    const epoch = this.epoch
    try {
      const f = await net.read(ev.path)
      if (epoch === this.epoch) await this.put(f)
    } catch (err) {
      if (isStatus(err, 404)) await this.drop(ev.path)
      // Binary or unreachable: left to the next full pass.
    }
  }

  /** Stops whatever is being fetched from storing anything more, without
   *  touching what is stored: for a tab that is told the copy is being
   *  removed elsewhere. */
  halt(): void {
    this.epoch++
    this.gen.clear()
  }

  /** Empties the copy. */
  async wipe(): Promise<void> {
    this.epoch++
    this.gen.clear()
    await Promise.all([this.files.clear(), this.meta.clear()])
  }
}
