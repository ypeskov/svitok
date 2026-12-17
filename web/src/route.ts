/** Addresses: "/" is the vault root, "/v/<path>" a note or a folder. */
import { useSyncExternalStore } from 'react'

export interface Route {
  path: string // vault path, '' for the root
  heading: string // from the URL fragment
}

export function noteHref(path: string, heading = ''): string {
  const p = path === '' ? '/' : '/v/' + path.split('/').map(encodeURIComponent).join('/')
  return heading ? p + '#' + encodeURIComponent(heading) : p
}

function parse(): Route {
  let path = ''
  const { pathname, hash } = window.location
  if (pathname.startsWith('/v/')) {
    try {
      path = pathname.slice(3).split('/').map(decodeURIComponent).join('/').replace(/\/+$/, '')
    } catch {
      path = ''
    }
  }
  let heading = ''
  try {
    heading = decodeURIComponent(hash.slice(1))
  } catch {
    /* ignore */
  }
  return { path, heading }
}

let current = parse()
let currentUrl = window.location.pathname + window.location.hash
let currentState: unknown = window.history.state
const listeners = new Set<() => void>()

/** What a new history entry is marked with (the tab it belongs to), so
 *  that Back and Forward can tell which tab they return to. */
let stateFor: (() => unknown) | null = null
export function setHistoryState(fn: (() => unknown) | null) {
  stateFor = fn
}
/** Marks the entry being shown again, without moving in the history. */
export function remarkHistory() {
  currentState = stateFor?.() ?? null
  history.replaceState(currentState, '', currentUrl)
}
/** The mark of the entry being shown. */
export const currentHistoryState = () => currentState

/** Asked before leaving the current page; false keeps the user here. */
let guard: (() => Promise<boolean>) | null = null
export function setLeaveGuard(fn: (() => Promise<boolean>) | null) {
  guard = fn
}

function apply() {
  current = parse()
  currentUrl = window.location.pathname + window.location.hash
  currentState = window.history.state
  for (const fn of listeners) fn()
}

export async function navigate(path: string, opts: { heading?: string; replace?: boolean; force?: boolean } = {}) {
  const url = noteHref(path, opts.heading)
  if (url === currentUrl) return
  const samePage = path === current.path
  if (!samePage && !opts.force && guard && !(await guard())) return
  const state = stateFor?.() ?? null
  if (opts.replace) history.replaceState(state, '', url)
  else history.pushState(state, '', url)
  apply()
}

window.addEventListener('popstate', () => {
  const target = window.location.pathname + window.location.hash
  if (parse().path === current.path || !guard) {
    apply()
    return
  }
  // Put the address back until the guard agrees.
  const targetState: unknown = window.history.state
  history.pushState(currentState, '', currentUrl)
  void guard().then((ok) => {
    if (ok) {
      history.replaceState(targetState, '', target)
      apply()
    }
  })
})

/** The vault path of the page being shown. */
export const currentRoutePath = () => current.path

/** Calls `fn` after every change of the page being shown. */
export function onRoute(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => current,
  )
}
