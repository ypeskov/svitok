// The service worker of svitok. It exists for one purpose: to let the app
// start with no network once "Available offline" was switched on (the page
// registers it only then; see src/offline/shell.ts).
//
// This file is a template: the build (vite.config.ts) fills in the list of
// built files and writes the result to dist/sw.js.
//
// What it answers itself:
//   - page loads: from the network; from the cached page only when the
//     server cannot be reached (so an upgraded server always delivers its
//     own page, and the build-id check in the API keeps working);
//   - the app's own scripts, styles and icons: from the cache;
//   - GET /api/raw (attachments): from the network, keeping a copy; from
//     the copy only when the server cannot be reached.
// Every other /api/ request and /auth/ is left to the browser untouched.
// Notes are not kept here: they live in IndexedDB (src/offline/mirror.ts).

const VERSION = '__VERSION__'
const SHELL = 'svitok-shell-' + VERSION
const RAW = 'svitok-raw'
// The page's mark in that cache (RAW_MARK in src/offline/shell.ts).
const KEPT = '/svitok-raw-kept'
const FILES = __FILES__
// The script the cached page has to load; a page that names another one
// belongs to another build and must not be cached next to these files.
const ENTRY = '__ENTRY__'
const PAGE_TIMEOUT_MS = 3000

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL)
      const page = await fetch('/', { cache: 'no-store', credentials: 'same-origin' })
      if (!page.ok) throw new Error('page: HTTP ' + page.status)
      if (!(await page.clone().text()).includes(ENTRY)) throw new Error('page belongs to another build')
      await cache.put('/', page)
      await cache.addAll(FILES.map((f) => new Request(f, { cache: 'no-store' })))
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith('svitok-shell-') && name !== SHELL) await caches.delete(name)
      }
      await self.clients.claim()
    })(),
  )
})

const unreachable = (res) => res.status === 502 || res.status === 503 || res.status === 504

async function page(request) {
  const cached = () => caches.open(SHELL).then((c) => c.match('/'))
  let timer
  const slow = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), PAGE_TIMEOUT_MS)
  })
  const net = fetch(request).then(
    (res) => (unreachable(res) ? null : res),
    () => null,
  )
  const first = await Promise.race([net, slow])
  clearTimeout(timer)
  if (first) return first
  const copy = await cached()
  if (copy) return copy
  // Nothing cached (should not happen once installed): whatever the network says.
  return (await net) ?? fetch(request)
}

async function file(request) {
  const cache = await caches.open(SHELL)
  return (await cache.match(request, { ignoreSearch: true, ignoreVary: true })) ?? fetch(request)
}

async function raw(request, clientId) {
  // Whether files are kept is for the page to say: it makes this cache
  // and puts its mark in while the switch is on and somebody is signed
  // in, and removes it at sign-out, at a 401 and at switch-off (keepRaw
  // in src/offline/shell.ts). The worker keeps nothing in a cache
  // without the mark. A worker that was switched off goes on answering
  // the page that is still open, and what it kept then nobody would
  // remove.
  if (!(await caches.match(KEPT, { cacheName: RAW }))) return fetch(request)
  const cache = await caches.open(RAW)
  if (!(await cache.match(KEPT))) {
    // Removed between the two looks, and made again by the second one.
    await caches.delete(RAW)
    return fetch(request)
  }
  // `v` in an address only tells the page that the file changed (rawUrl
  // in src/api.ts): it is not part of the copy's name, so there is one
  // copy of a file whatever version was asked for. A download is the
  // same file as the one shown; the link that asks for it names the file
  // itself, so the copy made for showing serves a download that has no
  // copy of its own. Both are cut out of the text, so that the rest
  // stays written the way it is in an address without them.
  const named = request.url.replace(/&v=[^&#]*/, '')
  const shown = named.replace(/&download=1(?=&|#|$)/, '')
  const copy = async () => {
    const c = (await cache.match(named, { ignoreVary: true })) ?? (await cache.match(shown, { ignoreVary: true }))
    // The copy may be older than the file. A page that shows it is told,
    // and asks again when the server is back (connectEvents in
    // src/events.ts).
    if (c && clientId && request.destination) {
      try {
        const page = await self.clients.get(clientId)
        page?.postMessage({ type: 'raw-copy', path: new URL(request.url).searchParams.get('path') })
      } catch {
        /* the page is gone; the copy is still the answer */
      }
    }
    return c
  }
  let res
  try {
    res = await fetch(request)
  } catch (e) {
    const c = await copy()
    if (c) return c
    throw e
  }
  if (unreachable(res)) return (await copy()) ?? res
  // A whole answer only: the copy keeps the server's headers, among them
  // the sandbox policy every file from the vault is served with.
  if (res.status === 200 && !request.headers.has('range')) {
    try {
      await cache.put(named, res.clone())
    } catch {
      /* quota: the file is just not available offline */
    }
  } else if (res.status === 404 || res.status === 401) {
    await cache.delete(named, { ignoreVary: true })
    await cache.delete(shown, { ignoreVary: true })
  }
  return res
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname === '/api/raw') {
    event.respondWith(raw(request, event.clientId))
    return
  }
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return
  if (request.mode === 'navigate') {
    event.respondWith(page(request))
    return
  }
  if (FILES.includes(url.pathname)) event.respondWith(file(request))
})
