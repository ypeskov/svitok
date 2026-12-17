/** "Available offline" for this device: the switch itself and the service
 *  worker that lets the app start without the server. Nothing here knows
 *  about notes. */

const FLAG = 'svitok.offline'
const LOGOUT_FLAG = 'svitok.logout-pending'
export const RAW_CACHE = 'svitok-raw'
/** An entry the page puts into the attachment cache and the worker looks
 *  for (KEPT in sw.template.js): a cache without it is not one the page
 *  made, and nothing is kept in it. */
export const RAW_MARK = '/svitok-raw-kept'
const MIRROR_DB = 'svitok-mirror'
/** Held while the switch and the attachment cache change together, so
 *  that a tab that is starting does not remove what another tab is
 *  setting up. */
const SWITCH_LOCK = 'svitok-switch'

/** Whether this browser can do it at all. Web Locks decide which tab owns
 *  what; without them two tabs would overwrite each other's unsent text. */
export function supported(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      window.isSecureContext &&
      'serviceWorker' in navigator &&
      'indexedDB' in window &&
      'caches' in window &&
      'locks' in navigator
    )
  } catch {
    return false
  }
}

function flag(name: string): boolean {
  try {
    return localStorage.getItem(name) === '1'
  } catch {
    return false
  }
}

function setFlag(name: string, on: boolean) {
  try {
    if (on) localStorage.setItem(name, '1')
    else localStorage.removeItem(name)
  } catch {
    /* storage unavailable */
  }
}

export const isOn = () => flag(FLAG) && supported()

/** A sign-out made without the server: the session is still valid there
 *  and has to be ended at the next start with a connection. */
export const logoutPending = () => flag(LOGOUT_FLAG)
export const setLogoutPending = (on: boolean) => setFlag(LOGOUT_FLAG, on)

/** Registers the worker and waits until it controls this page, so that
 *  what the page fetches from now on can be kept. */
async function register(): Promise<void> {
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })
  await navigator.serviceWorker.ready
  if (!navigator.serviceWorker.controller) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        navigator.serviceWorker.removeEventListener('controllerchange', done)
        resolve()
      }
      const timer = setTimeout(done, 5000)
      navigator.serviceWorker.addEventListener('controllerchange', done)
    })
  }
  void reg.update().catch(() => {})
}

/** At page start: keeps the worker registered and current while the
 *  switch is on. */
export function start(): void {
  if (!isOn()) {
    void sweep()
    return
  }
  void register().catch(() => {})
}

/** With the switch off nothing of the vault belongs on this device. It
 *  can be there all the same: left by a build whose worker, once switched
 *  off, went on keeping what the open page loaded, or by a tab that was
 *  in the middle of a sync when the switch was turned off in another.
 *  Unsent changes are not touched: they exist nowhere else. */
export async function sweep(): Promise<void> {
  const drop = async () => {
    if (isOn()) return
    await clearRaw()
    await new Promise<void>((done) => {
      const r = indexedDB.deleteDatabase(MIRROR_DB)
      r.onsuccess = r.onerror = r.onblocked = () => done()
      setTimeout(done, 3000) // the lock is not held for longer, whatever the browser does
    })
  }
  try {
    if (navigator.locks) await navigator.locks.request(SWITCH_LOCK, drop)
    else await drop()
  } catch {
    /* no storage here: nothing was kept */
  }
}

/** Lets the worker keep attachments. It keeps them only in a cache that
 *  carries the page's mark and never makes one (sw.template.js): the page
 *  makes it while the switch is on and somebody is signed in, and removes
 *  it at sign-out, at a 401 and at switch-off. */
export async function keepRaw(): Promise<void> {
  try {
    if (!isOn()) return
    const cache = await caches.open(RAW_CACHE)
    if (!(await cache.match(RAW_MARK))) await cache.put(RAW_MARK, new Response('1'))
  } catch {
    /* attachments are just not available offline */
  }
}

/** The attachment cache, if the page made one; never makes it. */
export async function openRaw(): Promise<Cache | null> {
  if (!(await caches.match(RAW_MARK, { cacheName: RAW_CACHE }))) return null
  const cache = await caches.open(RAW_CACHE)
  if (await cache.match(RAW_MARK)) return cache
  // Removed between the two looks, and made again by the second one.
  await caches.delete(RAW_CACHE)
  return null
}

/** Whether the browser promised not to evict this site's storage. */
export async function persisted(): Promise<boolean> {
  try {
    return (await navigator.storage?.persisted?.()) ?? false
  } catch {
    return false
  }
}

/** Turns the switch on. Throws if the worker cannot be installed. */
export async function enable(): Promise<void> {
  if (!supported()) throw new Error('unsupported')
  await register()
  await navigator.locks.request(SWITCH_LOCK, async () => {
    setFlag(FLAG, true)
    await keepRaw()
  })
  try {
    await navigator.storage?.persist?.()
  } catch {
    /* the answer is shown from persisted() */
  }
}

export async function clearRaw(): Promise<void> {
  try {
    await caches.delete(RAW_CACHE)
  } catch {
    /* nothing to clear */
  }
}

/** The switch itself, before anything is removed: what another tab is
 *  doing at that moment stops at its next look at it. */
export function switchOff(): void {
  setFlag(FLAG, false)
}

/** Turns the switch off and removes the worker and everything it kept. */
export async function disable(): Promise<void> {
  setFlag(FLAG, false)
  try {
    for (const reg of await navigator.serviceWorker.getRegistrations()) await reg.unregister()
    for (const name of await caches.keys()) if (name.startsWith('svitok-')) await caches.delete(name)
  } catch {
    /* best effort: the flag is off, nothing is used any more */
  }
}
