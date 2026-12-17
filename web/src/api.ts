/** HTTP client for the vault server. */
import type { PushState } from './lib/push'

export type { PushState }

export interface Version {
  hash: string
  mtimeNs: number
  size: number
}

export interface FileDTO {
  path: string
  content: string
  version: Version
  unstable?: boolean
}

export interface Entry {
  path: string
  dir: boolean
  size: number
  mtimeNs: number
}

export interface SearchHit {
  path: string
  nameMatch: boolean
  count: number
  snippets: { line: number; text: string }[]
}

export interface Backlink {
  path: string
  target: string
  line: number
  text: string
}

export interface ChangeEvent {
  type: 'created' | 'changed' | 'deleted'
  path: string
  hash?: string
}

export interface LateConflict {
  path: string
  safetyId: string
  reason: string
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly current?: FileDTO,
    readonly deleted?: boolean,
  ) {
    super(message)
  }
}

let onUnauthorized: () => void = () => {}
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn
}

let onUnreachable: () => void = () => {}
/** Called when a request got no answer at all. */
export function setUnreachableHandler(fn: () => void) {
  onUnreachable = fn
}

let onStale: () => void = () => {}
/** Called when the server says this page was loaded from another build. */
export function setStaleHandler(fn: () => void) {
  onStale = fn
}

/**
 * The build of the frontend this page was loaded from. The server writes it
 * into index.html and refuses requests that carry another one (409
 * stale_client): a tab left open across an upgrade. Empty under the Vite
 * dev server, which serves its own index.html; then nothing is sent.
 */
const build = typeof document === 'undefined' ? '' : (document.querySelector('meta[name="svitok-build"]')?.getAttribute('content') ?? '')
const buildHeader: Record<string, string> = build ? { 'X-Svitok-Build': build } : {}

async function call<T>(method: string, url: string, body?: unknown, keepalive = false): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      keepalive,
      headers: {
        'X-Requested-With': 'svitok',
        ...buildHeader,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    onUnreachable()
    throw new ApiError(0, 'network', 'network error')
  }
  // A save from a stale page is still accepted; the answer says it is stale.
  if (res.headers.get('X-Svitok-Stale')) onStale()
  if (res.status === 204) return undefined as T
  let data: unknown = null
  try {
    data = await res.json()
  } catch {
    /* not JSON */
  }
  if (res.ok) return data as T
  const err = (data ?? {}) as { error?: string; message?: string; current?: FileDTO; deleted?: boolean }
  if (res.status === 401 && url !== '/api/login') onUnauthorized()
  if (err.error === 'stale_client') onStale()
  throw new ApiError(res.status, err.error ?? 'http_' + res.status, err.message ?? res.statusText, err.current, err.deleted)
}

const q = (path: string) => encodeURIComponent(path)

export const api = {
  session: () => call<{ authenticated: boolean; push?: boolean }>('GET', '/api/session'),
  pushState: (path: string) => call<PushState>('GET', '/api/push-state?path=' + q(path)),
  methods: () => call<{ password: boolean; google: boolean; dev: boolean }>('GET', '/api/auth/methods'),
  login: (credentials: { token: string } | { password: string; code: string }) => call<void>('POST', '/api/login', credentials),
  logoutAll: () => call<void>('POST', '/api/logout-all', {}),
  logout: () => call<void>('POST', '/api/logout', {}),
  tree: () => call<{ entries: Entry[] }>('GET', '/api/tree').then((r) => r.entries),
  /** The tree with the content hash the server last saw for each file; a hint for what to fetch again, not a version. */
  treeHashes: () => call<{ entries: (Entry & { hash?: string })[] }>('GET', '/api/tree?hashes=1').then((r) => r.entries),
  read: (path: string) => call<FileDTO>('GET', '/api/file?path=' + q(path)),
  meta: (path: string) => call<{ path: string; version: Version }>('GET', '/api/file?meta=1&path=' + q(path)),
  save: (path: string, content: string, base: string, keepalive = false) =>
    call<{ path: string; version: Version }>('PUT', '/api/file', { path, content, base }, keepalive),
  remove: (path: string, base: string) => call<void>('DELETE', '/api/file', { path, base }),
  rename: (from: string, to: string, base: string) =>
    call<{ path: string; version?: Version; dir?: boolean }>('POST', '/api/rename', { from, to, base }),
  removeFolder: (path: string, entries: number) => call<void>('DELETE', '/api/folder', { path, entries }),
  links: () => call<{ notes: { path: string; targets: string[] }[] }>('GET', '/api/links').then((r) => r.notes),
  mkdir: (path: string) => call<void>('POST', '/api/mkdir', { path }),
  search: (query: string, signal?: AbortSignal) =>
    fetch('/api/search?q=' + q(query), { credentials: 'same-origin', signal, headers: buildHeader }).then(async (r) => {
      if (r.status === 401) onUnauthorized()
      if (r.status === 409) {
        onStale() // a search has no other reason to conflict
        throw new ApiError(409, 'stale_client', r.statusText)
      }
      if (!r.ok) throw new ApiError(r.status, 'http_' + r.status, r.statusText)
      return ((await r.json()) as { hits: SearchHit[] }).hits
    }),
  backlinks: (path: string) => call<{ links: Backlink[] }>('GET', '/api/backlinks?path=' + q(path)).then((r) => r.links),
  /** version (the store's rawVersions) is not read by the server: it makes the address new when the file is. */
  rawUrl: (path: string, download = false, version = '') =>
    '/api/raw?path=' + q(path) + (download ? '&download=1' : '') + (version ? '&v=' + q(version) : ''),
}
