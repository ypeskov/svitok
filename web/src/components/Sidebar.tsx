import { memo, useEffect, useRef, useState } from 'react'
import type { Entry, SearchHit } from '../api'
import { LANGS, type Lang } from '../i18n'
import { baseName, isMarkdown, noteTitle } from '../lib/links'
import { persisted, supported as offlineSupported } from '../offline/shell'
import { vapi } from '../offline/vaultApi'
import { promptDelete, promptDiscard, promptNewFolder, promptNewNote, promptRename, setOffline, signOut } from '../ops'
import { navigate, noteHref } from '../route'
import { TEXT_SIZES, useStore, type Theme } from '../store'
import { openTab } from '../tabs'
import { IconChevron, IconFile, IconFolder, IconFolderPlus, IconMore, IconPlus, IconSearch, IconX } from './Icons'

function go(path: string, inNewTab = false) {
  useStore.getState().setSidebar(false)
  void (inNewTab ? openTab(path) : navigate(path))
}

function RowMenu({ entry }: { entry: Entry }) {
  const t = useStore((s) => s.t)
  const [open, setOpen] = useState(false)
  const item = 'block w-full px-3 py-2 text-left text-sm hover:bg-hover'
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        aria-label={t.actions + ': ' + baseName(entry.path)}
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation()
          setOpen(!open)
        }}
        className={'icon-btn h-7! min-w-7! ' + (open ? '' : 'opacity-60 md:opacity-0 md:group-hover:opacity-100 md:focus:opacity-100')}
      >
        <IconMore />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} />
          <div role="menu" className="absolute right-0 z-30 w-60 overflow-hidden rounded-lg border border-line bg-bg shadow-lg" onClick={() => setOpen(false)}>
            <button role="menuitem" className={item} onClick={() => go(entry.path, true)}>
              {t.openInNewTab}
            </button>
            {entry.dir ? (
              <>
                <button role="menuitem" className={item} onClick={() => promptNewNote(entry.path)}>
                  {t.newNote}
                </button>
                <button role="menuitem" className={item} onClick={() => promptNewFolder(entry.path)}>
                  {t.newFolder}
                </button>
                <button role="menuitem" className={item} onClick={() => promptRename(entry.path)}>
                  {t.rename}
                </button>
                <button role="menuitem" className={item + ' text-danger'} onClick={() => promptDelete(entry.path)}>
                  {t.delete}
                </button>
              </>
            ) : (
              <>
                <button role="menuitem" className={item} onClick={() => promptRename(entry.path)}>
                  {t.rename}
                </button>
                <button role="menuitem" className={item + ' text-danger'} onClick={() => promptDelete(entry.path)}>
                  {t.delete}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}

const Row = memo(function Row({ entry, depth, current }: { entry: Entry; depth: number; current: string }) {
  const open = useStore((s) => entry.dir && s.expanded.has(entry.path))
  const kids = useStore((s) => (entry.dir ? s.children.get(entry.path) : undefined))
  const toggle = useStore((s) => s.toggleExpanded)
  const active = current === entry.path
  const name = entry.dir ? baseName(entry.path) : isMarkdown(entry.path) ? noteTitle(entry.path) : baseName(entry.path)
  return (
    <li>
      <div
        className={'group flex items-center rounded-md pr-1 ' + (active ? 'bg-accent-soft' : 'hover:bg-hover')}
        style={{ paddingLeft: depth * 14 + 4 }}
      >
        {entry.dir ? (
          <button type="button" className="flex h-8 w-6 shrink-0 items-center justify-center text-muted" aria-label={name} aria-expanded={open} onClick={() => toggle(entry.path)}>
            <IconChevron open={open} />
          </button>
        ) : (
          <span className="w-6 shrink-0" />
        )}
        <a
          href={noteHref(entry.path)}
          title={entry.path}
          aria-current={active ? 'page' : undefined}
          onClick={(e) => {
            if (e.shiftKey) return
            e.preventDefault()
            // Ctrl or Cmd: in a new tab, as in Obsidian.
            if (e.metaKey || e.ctrlKey) void openTab(entry.path)
            else if (entry.dir) {
              // A folder name works like its arrow, and also shows the
              // folder page. The phone drawer stays open for browsing.
              toggle(entry.path)
              void navigate(entry.path)
            } else go(entry.path)
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-sm"
        >
          <span className="shrink-0 text-muted">{entry.dir ? <IconFolder /> : <IconFile />}</span>
          <span className={'truncate ' + (entry.dir ? 'font-medium' : '')}>{name}</span>
        </a>
        <RowMenu entry={entry} />
      </div>
      {open && kids && (
        <ul>
          {kids.map((k) => (
            <Row key={k.path} entry={k} depth={depth + 1} current={current} />
          ))}
        </ul>
      )}
    </li>
  )
})

function Tree({ current }: { current: string }) {
  const t = useStore((s) => s.t)
  const loaded = useStore((s) => s.entries !== null)
  const roots = useStore((s) => s.children.get('')) ?? []
  if (!loaded) return <p className="p-3 text-sm text-muted">{t.loading}</p>
  if (roots.length === 0) return <p className="p-3 text-sm text-muted">{t.emptyVault}</p>
  return (
    <ul className="p-1.5" aria-label={t.files}>
      {roots.map((e) => (
        <Row key={e.path} entry={e} depth={0} current={current} />
      ))}
    </ul>
  )
}

function Search() {
  const t = useStore((s) => s.t)
  const request = useStore((s) => s.searchRequest)
  const [query, setQuery] = useState(() => request?.query ?? '')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => input.current?.focus(), [])
  // A click on a tag while the search tab is open.
  useEffect(() => {
    if (request) setQuery(request.query)
  }, [request])
  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) {
      setHits(null)
      return
    }
    const abort = new AbortController()
    const timer = setTimeout(() => {
      vapi.search(q, abort.signal).then(setHits, () => {})
    }, 250)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [query])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="p-2">
        <input
          ref={input}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t.searchPlaceholder}
          aria-label={t.search}
          className="w-full rounded-lg border border-line bg-bg px-3 py-2 outline-none focus:border-accent"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-4" data-testid="search-results">
        {hits === null && <p className="p-2 text-sm text-muted">{t.searchHint}</p>}
        {hits?.length === 0 && <p className="p-2 text-sm text-muted">{t.searchEmpty}</p>}
        {hits?.map((h) => (
          <a
            key={h.path}
            href={noteHref(h.path)}
            onClick={(e) => {
              if (e.shiftKey) return
              e.preventDefault()
              go(h.path, e.metaKey || e.ctrlKey)
            }}
            className="block rounded-md px-2 py-2 hover:bg-hover"
          >
            <div className="truncate text-sm font-medium">{isMarkdown(h.path) ? noteTitle(h.path) : baseName(h.path)}</div>
            <div className="truncate text-xs text-muted">
              {h.path.includes('/') ? h.path.slice(0, h.path.lastIndexOf('/')) : '/'}
              {h.count > 0 && ' · ' + t.matches(h.count)}
            </div>
            {h.snippets.map((sn) => (
              <div key={sn.line} className="mt-0.5 line-clamp-2 text-xs text-muted">
                {sn.text}
              </div>
            ))}
          </a>
        ))}
      </div>
    </div>
  )
}

/** Changes made on this device that the server does not have yet. Those
 *  that cannot be sent without a decision come first and say why. */
function PendingList() {
  const t = useStore((s) => s.t)
  const pending = useStore((s) => s.pending)
  if (pending.length === 0) return null
  const label = (p: (typeof pending)[number]) =>
    p.state === 'conflict' ? t.pendingConflict : p.state === 'rejected' ? t.pendingRejected(p.error ?? '?') : p.kind === 'delete' ? t.pendingDelete : p.kind === 'create' ? t.pendingCreate : t.pendingEdit
  const sorted = [...pending].sort((a, b) => Number(a.state === 'pending') - Number(b.state === 'pending'))
  return (
    <div className="mx-2 mt-2 shrink-0 rounded-lg border border-line bg-bg p-2 text-sm" data-testid="pending">
      <div className="text-xs font-medium text-muted">{t.unsent(pending.length)}</div>
      <ul className="mt-1 max-h-40 overflow-auto">
        {sorted.map((p) => (
          <li key={p.path} className="flex items-center gap-2 py-0.5" data-state={p.state} data-kind={p.kind}>
            {p.kind === 'delete' ? (
              <span className="min-w-0 flex-1 truncate" title={p.path}>
                {noteTitle(p.path)}
              </span>
            ) : (
              <a
                href={noteHref(p.path)}
                title={p.path}
                className="min-w-0 flex-1 truncate hover:underline"
                onClick={(e) => {
                  e.preventDefault()
                  go(p.path)
                }}
              >
                {noteTitle(p.path)}
              </a>
            )}
            <span className={'shrink-0 text-xs ' + (p.state === 'pending' ? 'text-muted' : 'text-warn')}>{label(p)}</span>
            <button type="button" className="shrink-0 text-xs text-muted hover:text-danger" aria-label={t.discard + ': ' + baseName(p.path)} title={t.discard} onClick={() => promptDiscard(p.path)}>
              <IconX />
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The "Available offline" switch of this device and the state of its copy. */
function OfflineSwitch() {
  const t = useStore((s) => s.t)
  const on = useStore((s) => s.offlineOn)
  const copy = useStore((s) => s.copy)
  // While the change is under way the box shows what was asked for.
  const [asked, setAsked] = useState<boolean | null>(null)
  const busy = asked !== null
  const [kept, setKept] = useState(true)
  useEffect(() => {
    if (on && copy.state === 'ready') void persisted().then(setKept)
  }, [on, copy.state])
  if (!offlineSupported()) return null
  const status = !on ? t.offlineHint : copy.state === 'syncing' ? (copy.total > 0 ? t.copySyncing(copy.done, copy.total) : t.copyChecking) : copy.state === 'ready' ? t.copyReady + (kept ? '' : ' ' + t.copyNotPersisted) : t.copyFailed
  return (
    <div className="w-full text-xs text-muted">
      <label className="flex items-center gap-2 text-sm text-fg">
        <input
          type="checkbox"
          checked={asked ?? on}
          disabled={busy}
          data-testid="offline-switch"
          onChange={(e) => {
            setAsked(e.target.checked)
            void setOffline(e.target.checked).finally(() => setAsked(null))
          }}
        />
        {t.offlineSwitch}
      </label>
      <p className="mt-1" data-testid="offline-status" data-state={on ? copy.state : 'off'}>
        {status}
      </p>
    </div>
  )
}

/** Size of the note text. Set once per device, so it lives down here with
 *  the language and the theme rather than in the header. */
function TextSizeControl() {
  const t = useStore((s) => s.t)
  const size = useStore((s) => s.textSize)
  const step = useStore((s) => s.stepTextSize)
  const at = TEXT_SIZES.indexOf(size)
  const btn = 'min-w-8 px-1.5 py-1 leading-none hover:bg-hover disabled:hover:bg-transparent'
  return (
    <div role="group" aria-label={t.textSize} title={t.textSize} className="flex items-center overflow-hidden rounded-md border border-line bg-bg">
      <button type="button" className={btn + ' text-xs'} aria-label={t.textSmaller} title={t.textSmaller} disabled={at === 0} onClick={() => step(-1)}>
        A
      </button>
      <span className="min-w-10 text-center text-xs text-muted tabular-nums" data-testid="text-size">
        {size}%
      </span>
      <button type="button" className={btn + ' text-base'} aria-label={t.textLarger} title={t.textLarger} disabled={at === TEXT_SIZES.length - 1} onClick={() => step(1)}>
        A
      </button>
    </div>
  )
}

export function Sidebar({ current }: { current: string }) {
  const t = useStore((s) => s.t)
  const tab = useStore((s) => s.sidebarTab)
  const setSidebar = useStore((s) => s.setSidebar)
  const openSwitcher = useStore((s) => s.openSwitcher)
  const lang = useStore((s) => s.lang)
  const setLang = useStore((s) => s.setLang)
  const theme = useStore((s) => s.theme)
  const setTheme = useStore((s) => s.setTheme)
  const online = useStore((s) => s.online)
  const currentDir = useStore((s) => {
    const e = s.byPath.get(current)
    if (!e) return ''
    return e.dir ? e.path : e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : ''
  })
  const tabCls = (on: boolean) => 'flex-1 rounded-md px-2 py-1.5 text-sm ' + (on ? 'bg-bg font-medium shadow-sm' : 'text-muted hover:text-fg')
  const select = 'rounded-md border border-line bg-bg px-1.5 py-1 text-sm!'

  return (
    <div className="flex h-full flex-col bg-panel pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <div className="flex h-12 shrink-0 items-center gap-1 px-2">
        <button type="button" className="btn min-w-0 flex-1 justify-start text-muted" onClick={() => openSwitcher('open')}>
          <IconSearch />
          <span className="truncate">{t.quickOpen}</span>
          <kbd className="ml-auto hidden text-xs whitespace-nowrap opacity-70 md:inline">Ctrl+K</kbd>
        </button>
        <button type="button" className="icon-btn" title={t.newNote} aria-label={t.newNote} onClick={() => promptNewNote(currentDir)}>
          <IconPlus />
        </button>
        <button type="button" className="icon-btn" title={t.newFolder} aria-label={t.newFolder} onClick={() => promptNewFolder(currentDir)}>
          <IconFolderPlus />
        </button>
        <button type="button" className="icon-btn md:hidden" aria-label={t.close} onClick={() => setSidebar(false)}>
          <IconX />
        </button>
      </div>
      <div className="mx-2 flex shrink-0 gap-1 rounded-lg bg-hover p-0.5" role="tablist">
        <button role="tab" aria-selected={tab === 'files'} className={tabCls(tab === 'files')} onClick={() => setSidebar(true, 'files')}>
          {t.files}
        </button>
        <button role="tab" aria-selected={tab === 'search'} className={tabCls(tab === 'search')} onClick={() => setSidebar(true, 'search')}>
          {t.search}
        </button>
      </div>
      <PendingList />
      {tab === 'files' ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <Tree current={current} />
        </div>
      ) : (
        <Search />
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line p-2 text-sm">
        <select aria-label={t.language} className={select} value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
          {LANGS.map((l) => (
            <option key={l.id} value={l.id}>
              {l.label}
            </option>
          ))}
        </select>
        <select aria-label={t.theme} className={select} value={theme} onChange={(e) => setTheme(e.target.value as Theme)}>
          <option value="auto">{t.themeAuto}</option>
          <option value="light">{t.themeLight}</option>
          <option value="dark">{t.themeDark}</option>
        </select>
        <TextSizeControl />
        {!online && (
          <span className="text-xs text-danger" role="status">
            {t.offline}
          </span>
        )}
        <button
          type="button"
          className="ml-auto text-muted hover:text-fg"
          onClick={() => void signOut(false)}
        >
          {t.logout}
        </button>
        <button
          type="button"
          className="w-full text-right text-xs text-muted hover:text-fg"
          onClick={() => void signOut(true)}
        >
          {t.logoutAll}
        </button>
        <OfflineSwitch />
      </div>
    </div>
  )
}
