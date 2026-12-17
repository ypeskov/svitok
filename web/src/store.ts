import { create } from 'zustand'
import type { ChangeEvent, Entry, LateConflict, PushState } from './api'
import { buildLinkIndex, isMarkdown, type LinkIndex } from './lib/links'
import { detectLang, dicts, type Dict, type Lang } from './i18n'
import { isOn as offlineIsOn } from './offline/shell'

export type Mode = 'edit' | 'live' | 'split' | 'preview'
export type Theme = 'auto' | 'light' | 'dark'

export interface Toast {
  id: number
  text: string
  kind: 'info' | 'error'
}

/** A change made on this device that the server has not accepted yet. */
export interface Pending {
  path: string
  kind: 'edit' | 'create' | 'delete'
  state: 'pending' | 'conflict' | 'rejected'
  error?: string
}

/** The copy of the vault on this device. */
export interface Copy {
  state: 'off' | 'syncing' | 'ready' | 'failed'
  done: number
  total: number
}

export type Dialog =
  | {
      kind: 'prompt'
      title: string
      label: string
      hint?: string
      initial: string
      confirm: string
      /** Returns an error message to show, or null when done. */
      submit(value: string): Promise<string | null>
    }
  | { kind: 'confirm'; title: string; confirm: string; danger?: boolean; submit(): Promise<string | null> }

/** Sizes of the note text, in percent of the default. */
export const TEXT_SIZES = ['85', '100', '115', '130', '150', '175'] as const
export type TextSize = (typeof TEXT_SIZES)[number]

/** Width of the sidebar on wide screens, in CSS pixels. */
export const SIDEBAR_DEFAULT = 288
const SIDEBAR_MIN = 200
const SIDEBAR_MAX = 640

/** Keeps the sidebar between its minimum and its maximum, and never wider
 *  than 60% of the window, so the note keeps room. */
export function clampSidebarWidth(px: number): number {
  const max = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.floor(window.innerWidth * 0.6)))
  return Math.round(Math.min(Math.max(px, SIDEBAR_MIN), max))
}

function loadSidebarWidth(): number {
  try {
    const v = Number(localStorage.getItem('svitok.sidebarWidth'))
    if (Number.isFinite(v) && v > 0) return v
  } catch {
    /* storage unavailable */
  }
  return SIDEBAR_DEFAULT
}

function pref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key)
    if (v && (allowed as readonly string[]).includes(v)) return v as T
  } catch {
    /* storage unavailable */
  }
  return fallback
}

function keep(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* storage unavailable */
  }
}

function loadExpanded(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem('svitok.expanded') ?? '[]') as unknown
    if (Array.isArray(v)) return new Set(v.filter((x): x is string => typeof x === 'string'))
  } catch {
    /* ignore */
  }
  return new Set()
}

/** Remembers across reloads that this browser was signed in, so that a
 *  401 later can be told apart from a first visit: the session ended by
 *  itself (unused for a week, or ended on the server). '1': signed in;
 *  'ended': the session ended and nobody has signed in since, so the
 *  sign-in screen keeps saying so however often the page is reloaded;
 *  absent: a first visit, or signed out on purpose. */
const SIGNED_IN = 'svitok.signedIn'
function signedInFlag(set?: '1' | 'ended' | null): string | null {
  try {
    const was = localStorage.getItem(SIGNED_IN)
    if (set === null) localStorage.removeItem(SIGNED_IN)
    else if (set !== undefined) localStorage.setItem(SIGNED_IN, set)
    return was
  } catch {
    return null
  }
}

/** One open tab: a note, a file or a folder ('' is the vault root). */
export interface Tab {
  id: number
  path: string
}

interface State {
  /** The open tabs, in the order of the tab bar; the logic is in tabs.ts. */
  tabs: Tab[]
  activeTab: number // id of the tab being shown
  /** The view (edit, live, read) each tab was last put in; a tab without
   *  one uses `mode`. In memory only. */
  tabModes: Map<number, Mode>
  auth: 'unknown' | 'in' | 'out'
  /** Signed out because the session ended by itself, not by signing out here. */
  sessionEnded: boolean
  entries: Entry[] | null
  byPath: Map<string, Entry>
  children: Map<string, Entry[]>
  links: LinkIndex
  /** For every file that is not a note: a token that is different whenever
   *  the file may have other content. It is part of the address a picture
   *  is fetched from (api.rawUrl), because a page keeps showing the picture
   *  it once loaded from an address, whatever the file has become. */
  rawVersions: Map<string, string>
  online: boolean
  lang: Lang
  t: Dict
  theme: Theme
  textSize: TextSize // of the note text, in percent; kept on this device
  sidebarWidth: number // on wide screens, in px; kept on this device
  mode: Mode
  fullWidth: boolean // text uses the whole window instead of a centred column
  expanded: Set<string>
  sidebarOpen: boolean // phone drawer
  sidebarTab: 'files' | 'search'
  /** A search asked for from outside the search box (a click on a tag). */
  searchRequest: { query: string; n: number } | null
  switcher: null | { purpose: 'open' | 'link' }
  dialog: Dialog | null
  toasts: Toast[]
  late: LateConflict[]
  stale: boolean // the server was upgraded since this page was loaded; only a reload helps
  pushOn: boolean // the server uploads saved notes to the cloud
  pushStates: Map<string, PushState> // by path; the latest known state
  offlineOn: boolean // this device keeps the vault for use without the server
  copy: Copy
  pending: Pending[]

  setTabs(tabs: Tab[], activeTab: number): void
  setAuth(a: State['auth']): void
  /** The server says this browser is not signed in (401). */
  setUnauthorized(): void
  setEntries(e: Entry[]): void
  setOnline(v: boolean): void
  setLang(l: Lang): void
  setTheme(t: Theme): void
  stepTextSize(by: 1 | -1): void
  /** Sets the sidebar width; `keep` also stores it (at the end of a drag). */
  setSidebarWidth(px: number, keep: boolean): void
  setMode(m: Mode): void
  setFullWidth(v: boolean): void
  toggleExpanded(path: string, open?: boolean): void
  expandTo(path: string): void
  setSidebar(open: boolean, tab?: State['sidebarTab']): void
  /** Opens the search tab with this query. */
  searchFor(query: string): void
  openSwitcher(purpose: 'open' | 'link' | null): void
  openDialog(d: Dialog | null): void
  toast(text: string, kind?: Toast['kind']): void
  dropToast(id: number): void
  addLate(c: LateConflict): void
  setStale(): void
  setPushOn(v: boolean): void
  setPushState(s: PushState): void
  dropLate(safetyId: string): void
  setOfflineOn(v: boolean): void
  setCopy(c: Copy): void
  setPending(p: Pending[]): void
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
let toastId = 0

/** What the server said about files changed while the page is open: the
 *  start of the content hash, or a number for a file too large to hash.
 *  It is not state by itself: it takes effect with the next listing
 *  (setEntries), so that one change moves a picture's address once. */
const changedFiles = new Map<string, string>()
let changeCount = 0
export function fileChanged(ev: ChangeEvent) {
  if (ev.type === 'deleted') changedFiles.delete(ev.path)
  else if (!isMarkdown(ev.path)) changedFiles.set(ev.path, ev.hash ? ev.hash.slice(0, 16) : 'n' + ++changeCount)
}

/** Files the service worker answered from its copy because the server
 *  gave no answer. The copy may be older than the file, and the page
 *  cannot see that from the answer. */
const fromCopy = new Set<string>()
export function servedFromCopy(path: string) {
  fromCopy.add(path)
}
/** The server answers again: what was shown from a copy counts as changed,
 *  and gets a new address with the listing that follows. */
export function serverBack() {
  for (const path of fromCopy) changedFiles.set(path, 'c' + ++changeCount)
  fromCopy.clear()
}

export const useStore = create<State>((set, get) => {
  const lang = pref<Lang>('svitok.lang', ['ru', 'uk', 'en'], detectLang())
  return {
    tabs: [{ id: 1, path: '' }],
    activeTab: 1,
    tabModes: new Map(),
    setTabs: (tabs, activeTab) => {
      const before = get().tabModes
      const tabModes = new Map([...before].filter(([id]) => tabs.some((t) => t.id === id)))
      set({ tabs, activeTab, tabModes: tabModes.size === before.size ? before : tabModes })
    },
    auth: 'unknown',
    sessionEnded: false,
    entries: null,
    byPath: new Map(),
    children: new Map(),
    links: buildLinkIndex([]),
    rawVersions: new Map(),
    online: true,
    lang,
    t: dicts[lang],
    theme: pref<Theme>('svitok.theme', ['auto', 'light', 'dark'], 'auto'),
    textSize: pref<TextSize>('svitok.textSize', TEXT_SIZES, '100'),
    sidebarWidth: loadSidebarWidth(),
    mode: pref<Mode>('svitok.mode', ['edit', 'live', 'split', 'preview'], 'preview'),
    fullWidth: pref('svitok.width', ['column', 'full'], 'column') === 'full',
    expanded: loadExpanded(),
    sidebarOpen: false,
    sidebarTab: 'files',
    searchRequest: null,
    switcher: null,
    dialog: null,
    toasts: [],
    late: [],
    stale: false,
    pushOn: false,
    pushStates: new Map(),
    offlineOn: offlineIsOn(),
    copy: { state: 'off', done: 0, total: 0 },
    pending: [],

    setOfflineOn: (offlineOn) => set({ offlineOn }),
    setCopy: (copy) => set({ copy }),
    setPending: (pending) => set({ pending }),
    setAuth: (auth) => {
      signedInFlag(auth === 'in' ? '1' : null)
      set({ auth, sessionEnded: false })
    },
    setUnauthorized: () => {
      // Several requests can be refused at once, and the page can be
      // reloaded after the first refusal: the notice stays until somebody
      // signs in or signs out on purpose (setAuth).
      const ended = signedInFlag() !== null || get().auth === 'in' || get().sessionEnded
      signedInFlag(ended ? 'ended' : null)
      set({ auth: 'out', sessionEnded: ended })
    },
    setEntries: (entries) => {
      const byPath = new Map<string, Entry>()
      const children = new Map<string, Entry[]>()
      for (const e of entries) {
        byPath.set(e.path, e)
        const parent = e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : ''
        const list = children.get(parent)
        if (list) list.push(e)
        else children.set(parent, [e])
      }
      for (const list of children.values()) {
        list.sort((a, b) => (a.dir === b.dir ? collator.compare(a.path, b.path) : a.dir ? -1 : 1))
      }
      // The listing says when a file was written and how long it is; a
      // change the server reported adds what the content hashes to, for a
      // file replaced by one of the same length and time.
      let rawVersions = new Map<string, string>()
      for (const e of entries) {
        if (e.dir || isMarkdown(e.path)) continue
        const seen = changedFiles.get(e.path)
        rawVersions.set(e.path, e.mtimeNs.toString(36) + '.' + e.size.toString(36) + (seen ? '.' + seen : ''))
      }
      const before = get().rawVersions
      if (before.size === rawVersions.size && [...rawVersions].every(([p, v]) => before.get(p) === v)) rawVersions = before
      set({ entries, byPath, children, rawVersions, links: buildLinkIndex(entries.filter((e) => !e.dir).map((e) => e.path)) })
    },
    setOnline: (online) => set({ online }),
    setStale: () => set({ stale: true }),
    setPushOn: (pushOn) => set({ pushOn }),
    setPushState: (s) => {
      if (!s.path) return
      const pushStates = new Map(get().pushStates)
      if (s.state) pushStates.set(s.path, s)
      else pushStates.delete(s.path)
      set({ pushStates })
    },
    setLang: (lang) => {
      keep('svitok.lang', lang)
      document.documentElement.lang = lang
      set({ lang, t: dicts[lang] })
    },
    setSidebarWidth: (px, store) => {
      const sidebarWidth = clampSidebarWidth(px)
      applySidebarWidth(sidebarWidth)
      if (store) keep('svitok.sidebarWidth', String(sidebarWidth))
      set({ sidebarWidth })
    },
    stepTextSize: (by) => {
      const textSize = TEXT_SIZES[TEXT_SIZES.indexOf(get().textSize) + by]
      if (!textSize) return
      keep('svitok.textSize', textSize)
      applyTextSize(textSize)
      set({ textSize })
    },
    setTheme: (theme) => {
      keep('svitok.theme', theme)
      applyTheme(theme)
      set({ theme })
    },
    setMode: (mode) => {
      // The choice is this tab's, and the default for tabs opened later.
      keep('svitok.mode', mode)
      set({ mode, tabModes: new Map(get().tabModes).set(get().activeTab, mode) })
    },
    setFullWidth: (fullWidth) => {
      keep('svitok.width', fullWidth ? 'full' : 'column')
      applyWidth(fullWidth)
      set({ fullWidth })
    },
    toggleExpanded: (path, open) => {
      const expanded = new Set(get().expanded)
      if (open ?? !expanded.has(path)) expanded.add(path)
      else expanded.delete(path)
      keep('svitok.expanded', JSON.stringify([...expanded].slice(-500)))
      set({ expanded })
    },
    expandTo: (path) => {
      const expanded = new Set(get().expanded)
      const parts = path.split('/')
      let changed = false
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/')
        if (!expanded.has(dir)) {
          expanded.add(dir)
          changed = true
        }
      }
      if (changed) {
        keep('svitok.expanded', JSON.stringify([...expanded].slice(-500)))
        set({ expanded })
      }
    },
    setSidebar: (sidebarOpen, tab) => set(tab ? { sidebarOpen, sidebarTab: tab } : { sidebarOpen }),
    searchFor: (query) =>
      set((s) => ({ sidebarOpen: true, sidebarTab: 'search', searchRequest: { query, n: (s.searchRequest?.n ?? 0) + 1 } })),
    openSwitcher: (purpose) => set({ switcher: purpose ? { purpose } : null }),
    openDialog: (dialog) => set({ dialog }),
    toast: (text, kind = 'info') => {
      const id = ++toastId
      set({ toasts: [...get().toasts.filter((x) => x.text !== text), { id, text, kind }] })
      setTimeout(() => get().dropToast(id), kind === 'error' ? 8000 : 4000)
    },
    dropToast: (id) => set({ toasts: get().toasts.filter((x) => x.id !== id) }),
    addLate: (c) => set({ late: [...get().late.filter((x) => x.safetyId !== c.safetyId), c] }),
    dropLate: (safetyId) => set({ late: get().late.filter((x) => x.safetyId !== safetyId) }),
  }
})

/** The view of the tab being shown. */
export const modeOf = (s: Pick<State, 'mode' | 'tabModes' | 'activeTab'>): Mode => s.tabModes.get(s.activeTab) ?? s.mode

export function applyTheme(theme: Theme) {
  if (theme === 'auto') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', theme)
}

export function applySidebarWidth(px: number) {
  document.documentElement.style.setProperty('--sidebar-width', clampSidebarWidth(px) + 'px')
}

export function applyTextSize(size: TextSize) {
  document.documentElement.style.setProperty('--text-scale', String(Number(size) / 100))
}

export function applyWidth(full: boolean) {
  if (full) document.documentElement.setAttribute('data-width', 'full')
  else document.documentElement.removeAttribute('data-width')
}

export const useT = () => useStore((s) => s.t)
