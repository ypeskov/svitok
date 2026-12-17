/** Reads that work without the server. With the offline mode off every
 *  function here is the plain api call. With it on, the server is asked
 *  first and the copy on this device answers when the server cannot be
 *  reached; whatever the server does answer is written through to the
 *  copy. */
import { api, ApiError, type Backlink, type Entry, type FileDTO, type SearchHit } from '../api'
import type { DocApi } from '../doc'
import { useStore } from '../store'
import { active, mirror, outbox, overlay, unreachable, within } from './runtime'
import { backlinksLocal, searchLocal, type SearchFile } from './search'

const online = () => useStore.getState().online

const READ_MS = 10_000
const SAVE_MS = 20_000

async function fromCopy(path: string): Promise<FileDTO | null> {
  const rec = await mirror.get(path)
  if (!rec) return null
  if (rec.content === undefined) throw new ApiError(415, 'binary', 'not a text file')
  return { path, content: rec.content, version: { hash: rec.hash, mtimeNs: rec.mtimeNs, size: rec.size } }
}

async function read(path: string): Promise<FileDTO> {
  if (!active()) return api.read(path)
  if ((await outbox.get(path).catch(() => undefined))?.kind === 'delete') throw new ApiError(404, 'not_found', 'deleted on this device')
  if (!online()) {
    // Known to be down: do not make every page wait for a timeout.
    const f = await fromCopy(path).catch((e) => {
      if (e instanceof ApiError) throw e
      return null
    })
    if (f) return f
  }
  try {
    const f = await within(api.read(path), READ_MS)
    void mirror.put(f).catch(() => {})
    return f
  } catch (e) {
    if (!unreachable(e)) throw e
    const f = await fromCopy(path)
    if (f) return f
    if (await mirror.complete().catch(() => false)) throw new ApiError(404, 'not_found', 'not in the offline copy')
    throw e
  }
}

async function save(path: string, content: string, base: string, keepalive = false): Promise<Awaited<ReturnType<DocApi['save']>>> {
  if (!active()) return api.save(path, content, base, keepalive)
  try {
    const res = await within(api.save(path, content, base, keepalive), SAVE_MS)
    void mirror.put({ path: res.path, content, version: res.version }).catch(() => {})
    return res
  } catch (e) {
    if (e instanceof ApiError && e.current) void mirror.put(e.current).catch(() => {})
    // A proxy answering for a server that is down is no answer either.
    if (e instanceof ApiError && e.status >= 502 && e.status <= 504) throw new ApiError(0, 'network', 'server unreachable')
    throw e
  }
}

async function tree(): Promise<Entry[]> {
  if (!active()) return api.tree()
  let entries: Entry[] | null = null
  if (!online()) entries = await mirror.tree().catch(() => null)
  if (!entries) {
    try {
      entries = await within(api.tree(), READ_MS)
      void mirror.setTree(entries).catch(() => {})
    } catch (e) {
      if (!unreachable(e)) throw e
      entries = await mirror.tree()
      if (!entries) throw e
    }
  }
  return overlay(entries)
}

let filesMemo: { at: number; files: Promise<SearchFile[]> } | null = null
/** Everything the copy holds, for searching. Read once and kept for a few
 *  seconds: a search runs on every keystroke. */
function copyFiles(): Promise<SearchFile[]> {
  if (filesMemo && Date.now() - filesMemo.at < 5000) return filesMemo.files
  const files = (async () => {
    const [entries, recs, pending] = await Promise.all([mirror.tree(), mirror.all(), outbox.all()])
    const text = new Map(recs.map((r) => [r.path, r.content]))
    const out: SearchFile[] = (await overlay(entries ?? [])).filter((e) => !e.dir).map((e) => ({ path: e.path, size: e.size, content: text.get(e.path) }))
    // What was typed here and not sent yet is what the user would look for.
    const mine = new Map(pending.filter((e) => e.kind !== 'delete').map((e) => [e.path, e.text]))
    for (const f of out) if (mine.has(f.path)) f.content = mine.get(f.path)
    return out
  })()
  filesMemo = { at: Date.now(), files }
  files.catch(() => {
    filesMemo = null
  })
  return files
}

async function search(query: string, signal?: AbortSignal): Promise<SearchHit[]> {
  if (!active()) return api.search(query, signal)
  if (online()) {
    try {
      return await api.search(query, signal)
    } catch (e) {
      if (signal?.aborted || !unreachable(e)) throw e
    }
  }
  return searchLocal(await copyFiles(), query)
}

async function backlinks(path: string): Promise<Backlink[]> {
  if (!active()) return api.backlinks(path)
  if (online()) {
    try {
      return await within(api.backlinks(path), READ_MS)
    } catch (e) {
      if (!unreachable(e)) throw e
    }
  }
  return backlinksLocal(await copyFiles(), path)
}

export const vapi = { read, save, tree, search, backlinks }
