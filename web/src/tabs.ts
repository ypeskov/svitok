/** Tabs: several notes kept open at once, the way Obsidian has them.
 *
 *  A tab is an address (a vault path) and nothing more. Only the active
 *  tab's note is loaded: the editor, its autosave and the leave guard deal
 *  with one note at a time, exactly as without tabs, and switching tabs is
 *  an ordinary navigation that saves the note being left first. The
 *  browser's address is always the active tab's.
 *
 *  Every history entry is marked with the tab it was made in, so Back and
 *  Forward return to that tab instead of dragging its page into the
 *  current one. The list is kept on this device (localStorage) and comes
 *  back after a reload. */
import { currentHistoryState, currentRoutePath, navigate, onRoute, remarkHistory, setHistoryState } from './route'
import { useStore, type Tab } from './store'
import { pruneTabViews } from './tabView'

const KEY = 'svitok.tabs'
export const MAX_TABS = 30

export interface TabSet {
  tabs: Tab[]
  active: number
  /** The id the next new tab gets; ids are never reused, because history
   *  entries of a closed tab still carry its id. */
  next: number
}

/** Reads what was stored; null for anything that is not a usable list. */
export function parseSaved(raw: string | null): TabSet | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as { tabs?: unknown; active?: unknown; next?: unknown }
    if (!Array.isArray(v.tabs)) return null
    const seen = new Set<number>()
    const tabs: Tab[] = []
    for (const x of v.tabs as { id?: unknown; path?: unknown }[]) {
      if (!x || typeof x.id !== 'number' || !Number.isInteger(x.id) || x.id < 1 || typeof x.path !== 'string' || seen.has(x.id)) continue
      seen.add(x.id)
      tabs.push({ id: x.id, path: x.path })
      if (tabs.length === MAX_TABS) break
    }
    if (tabs.length === 0) return null
    const active = typeof v.active === 'number' && seen.has(v.active) ? v.active : tabs[0]!.id
    const top = Math.max(...tabs.map((t) => t.id)) + 1
    return { tabs, active, next: typeof v.next === 'number' && Number.isInteger(v.next) && v.next > top ? v.next : top }
  } catch {
    return null
  }
}

export interface Arrival {
  path: string // the page the address names
  tab: number | null // the tab this history entry is marked with, if any
  /** The address is the bare start page of the installed app, which has no
   *  address bar: it means "open the app", not "show the vault root". */
  appStart: boolean
}

/** The tabs to start with: the stored ones, brought in line with the
 *  address the page was opened at. `goTo` is a page to move to at once. */
export function restore(saved: TabSet | null, at: Arrival): { set: TabSet; goTo: string | null } {
  if (!saved) return { set: { tabs: [{ id: 1, path: at.path }], active: 1, next: 2 }, goTo: null }
  const { tabs, next } = saved
  // A reload: the same tab, showing what the address says.
  if (at.tab !== null && tabs.some((t) => t.id === at.tab)) {
    return { set: { tabs: tabs.map((t) => (t.id === at.tab ? { ...t, path: at.path } : t)), active: at.tab, next }, goTo: null }
  }
  const active = tabs.find((t) => t.id === saved.active)!
  if (at.appStart) return { set: saved, goTo: active.path === at.path ? null : active.path }
  // An address from outside (a bookmark, a link): the tab that already
  // shows it, or a new one; the stored tabs are not overwritten.
  const shown = active.path === at.path ? active : tabs.find((t) => t.path === at.path)
  if (shown) return { set: { tabs, active: shown.id, next }, goTo: null }
  if (tabs.length >= MAX_TABS) {
    return { set: { tabs: tabs.map((t) => (t.id === active.id ? { ...t, path: at.path } : t)), active: active.id, next }, goTo: null }
  }
  return { set: { tabs: [...tabs, { id: next, path: at.path }], active: next, next: next + 1 }, goTo: null }
}

/** The tab to show when `id` is closed: the one to its right, else the one
 *  to its left; null when it is the only one. */
export function neighbour(tabs: Tab[], id: number): Tab | null {
  const i = tabs.findIndex((t) => t.id === id)
  return i < 0 ? null : (tabs[i + 1] ?? tabs[i - 1] ?? null)
}

/** Applies a rename or a delete to the tabs. `fn` gives a path's new
 *  path, null when it is gone, undefined when nothing happened to it. A
 *  tab whose page is gone is closed, except the active one, which the
 *  caller moves somewhere. */
export function remap(tabs: Tab[], active: number, fn: (path: string) => string | null | undefined): Tab[] {
  const out: Tab[] = []
  for (const t of tabs) {
    const to = fn(t.path)
    if (to === undefined) out.push(t)
    else if (to !== null) out.push({ ...t, path: to })
    else if (t.id === active) out.push(t)
  }
  return out
}

// ----- the tabs of this page -----

const st = useStore.getState
let next = 2
/** The tab a navigation in progress belongs to, when not the active one. */
let pending: number | null = null
/** One tab action at a time: each may wait for a save. */
let busy = false

function commit(tabs: Tab[], active: number) {
  st().setTabs(tabs, active)
  pruneTabViews(tabs.map((t) => t.id))
  if (st().auth === 'out') return // signed out: nothing of the vault is kept
  try {
    localStorage.setItem(KEY, JSON.stringify({ tabs, active, next } satisfies TabSet))
  } catch {
    /* storage unavailable */
  }
}

function historyTab(): number | null {
  const s = currentHistoryState() as { tab?: unknown } | null
  return s && typeof s === 'object' && typeof s.tab === 'number' ? s.tab : null
}

function onRouteChange() {
  const { tabs, activeTab } = st()
  const path = currentRoutePath()
  const tag = historyTab()
  if (tag !== null && tag === pending && !tabs.some((t) => t.id === tag)) {
    // A new tab, placed to the right of the one it was opened from.
    const i = tabs.findIndex((t) => t.id === activeTab)
    commit([...tabs.slice(0, i + 1), { id: tag, path }, ...tabs.slice(i + 1)], tag)
    return
  }
  // An entry of a tab that was closed since is shown in the current tab.
  const active = tag !== null && tabs.some((t) => t.id === tag) ? tag : activeTab
  if (active === activeTab && tabs.find((t) => t.id === active)?.path === path) return
  commit(tabs.map((t) => (t.id === active ? { ...t, path } : t)), active)
}

/** Call once, before the first render. */
export function initTabs() {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(KEY)
  } catch {
    /* storage unavailable */
  }
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
  const path = currentRoutePath()
  const r = restore(parseSaved(raw), { path, tab: historyTab(), appStart: standalone && path === '' && window.location.hash === '' })
  next = r.set.next
  commit(r.set.tabs, r.set.active)
  setHistoryState(() => ({ tab: pending ?? st().activeTab }))
  remarkHistory()
  onRoute(onRouteChange)
  if (r.goTo !== null) void navigate(r.goTo, { replace: true })
}

/** Navigates on behalf of tab `id`; true when that tab is now shown. */
async function go(id: number, path: string, heading?: string): Promise<boolean> {
  pending = id
  try {
    await navigate(path, { heading })
  } finally {
    pending = null
  }
  return st().activeTab === id
}

/** Shows another tab. The note being left is saved first; if that needs
 *  the user's attention, the current tab stays. */
export async function switchTab(id: number) {
  const tab = st().tabs.find((t) => t.id === id)
  if (busy || !tab || id === st().activeTab) return
  busy = true
  try {
    if (!(await go(id, tab.path)) && currentRoutePath() === tab.path) {
      // Both tabs show the same page: there was nowhere to navigate.
      commit(st().tabs, id)
      remarkHistory()
    }
  } finally {
    busy = false
  }
}

/** Opens a page in a new tab and shows it. */
export async function openTab(path: string, heading?: string) {
  if (busy) return
  if (st().tabs.length >= MAX_TABS) {
    await navigate(path, { heading })
    return
  }
  busy = true
  const id = next++
  try {
    if (!(await go(id, path, heading)) && currentRoutePath() === path) {
      const { tabs, activeTab } = st()
      const i = tabs.findIndex((t) => t.id === activeTab)
      commit([...tabs.slice(0, i + 1), { id, path }, ...tabs.slice(i + 1)], id)
      remarkHistory()
    }
  } finally {
    busy = false
  }
}

/** The "+" button: a new tab on the vault root, to pick a note from. */
export const newTab = () => openTab('')

/** Closes a tab. The last one is not removed: it goes back to the root. */
export async function closeTab(id: number) {
  const { tabs, activeTab } = st()
  if (busy || !tabs.some((t) => t.id === id)) return
  if (id !== activeTab) {
    commit(tabs.filter((t) => t.id !== id), activeTab)
    return
  }
  const to = neighbour(tabs, id)
  if (!to) {
    await navigate('')
    return
  }
  busy = true
  try {
    const moved = await go(to.id, to.path)
    if (moved || currentRoutePath() === to.path) {
      commit(st().tabs.filter((t) => t.id !== id), to.id)
      if (!moved) remarkHistory()
    }
  } finally {
    busy = false
  }
}

/** Files were renamed or deleted from this page: the tabs follow. */
export function remapTabs(fn: (path: string) => string | null | undefined) {
  const { tabs, activeTab } = st()
  const out = remap(tabs, activeTab, fn)
  if (out.length !== tabs.length || out.some((t, i) => t !== tabs[i])) commit(out, activeTab)
}

/** Signed out, or the session ended: the list of open notes goes too. */
export function forgetTabs() {
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* storage unavailable */
  }
  const id = next++
  st().setTabs([{ id, path: currentRoutePath() }], id)
  pruneTabViews([id])
  remarkHistory()
}
