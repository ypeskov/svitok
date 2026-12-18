import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { EditorView } from '@codemirror/view'
import { api } from '../api'
import { setActiveDoc, setActiveSession } from '../active'
import { DocController, type DocState } from '../doc'
import { baseName, dirName, isImage, isMarkdown, isPdf, noteTitle } from '../lib/links'
import { openDraftSession, type DraftSession } from '../offline/drafts'
import * as offline from '../offline/runtime'
import { vapi } from '../offline/vaultApi'
import { pushIndicator } from '../lib/push'
import { createNote, errorText, promptDelete, promptRename } from '../ops'
import { navigate, noteHref, setLeaveGuard } from '../route'
import { modeOf, useStore, type Mode } from '../store'
import { recall, remember } from '../tabView'
import { Backlinks } from './Backlinks'
import { ConflictView } from './ConflictView'
import { Editor } from './Editor'
import { IconMenu, IconMore, IconWidth } from './Icons'
import { Preview } from './Preview'
import { setLinkTarget } from './QuickSwitcher'
import { Toolbar } from './Toolbar'

const MAX_TEXT_VIEW = 2 << 20

// pdf.js is as large as the rest of the app: fetched when a PDF is opened.
const PdfView = lazy(() => import('./PdfView'))

function useWide(): boolean {
  const query = '(min-width: 900px)'
  return useSyncExternalStore(
    (fn) => {
      const m = window.matchMedia(query)
      m.addEventListener('change', fn)
      return () => m.removeEventListener('change', fn)
    },
    () => window.matchMedia(query).matches,
  )
}

export function Breadcrumbs({ path }: { path: string }) {
  const t = useStore((s) => s.t)
  const parts = path ? path.split('/') : []
  const go = (p: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    void navigate(p)
  }
  return (
    <nav aria-label="Path" className="flex min-w-0 items-center gap-1 overflow-hidden text-sm whitespace-nowrap text-muted">
      <a href="/" onClick={go('')} className="shrink-0 hover:text-fg">
        {t.appName}
      </a>
      {parts.map((name, i) => {
        const p = parts.slice(0, i + 1).join('/')
        const last = i === parts.length - 1
        return (
          <span key={p} className={'flex min-w-0 items-center gap-1 ' + (last ? 'shrink' : 'shrink-[3]')}>
            <span className="shrink-0">/</span>
            {last ? (
              <span className="truncate font-medium text-fg">{isMarkdown(name) ? noteTitle(name) : name}</span>
            ) : (
              <a href={noteHref(p)} onClick={go(p)} className="truncate hover:text-fg">
                {name}
              </a>
            )}
          </span>
        )
      })}
    </nav>
  )
}

const noSession = { subscribe: () => () => {}, text: () => null }

/** True while the editor's text is not on the server but is safely kept on
 *  this device, waiting for the connection (offline mode). */
function useKeptLocally(s: DocState, session: DraftSession | null): boolean {
  const online = useStore((x) => x.online)
  const stored = useSyncExternalStore(session?.subscribe ?? noSession.subscribe, session?.storedText ?? noSession.text)
  return !!session && s.dirty && !s.conflict && stored === s.text && (s.saveError === 'network' || !online)
}

function Status({ s, local }: { s: DocState; local: boolean }) {
  const t = useStore((x) => x.t)
  let text = t.saved
  let cls = 'text-muted'
  let state = 'saved'
  if (s.conflict) [text, cls, state] = [t.conflictShort, 'text-warn font-medium', 'conflict']
  else if (local) [text, cls, state] = [t.savedLocal, 'text-warn', 'local']
  else if (s.saveError) [text, cls, state] = [t.saveFailed, 'text-danger font-medium', 'error']
  else if (s.saving) [text, state] = [t.saving, 'saving']
  else if (s.dirty) [text, state] = [t.unsaved, 'dirty']
  return (
    <span className={'shrink-0 text-xs ' + cls} data-testid="save-status" data-state={state} title={local ? t.savedLocalHint : undefined}>
      {text}
    </span>
  )
}

const pushGlyph = { pending: '☁…', done: '☁✓', deferred: '☁⏸', failed: '☁!' } as const

/** Whether the saved version has reached the cloud; nothing when the server does not push. */
function CloudStatus({ s }: { s: DocState }) {
  const t = useStore((x) => x.t)
  const on = useStore((x) => x.pushOn)
  const known = useStore((x) => x.pushStates.get(s.path))
  const setPushState = useStore((x) => x.setPushState)
  useEffect(() => {
    if (!on) return
    let stale = false
    api.pushState(s.path).then(
      (st) => {
        if (!stale && st.path === s.path) setPushState(st)
      },
      () => {},
    )
    return () => {
      stale = true
    }
  }, [on, s.path, setPushState])
  const state = pushIndicator(on, known, { baseHash: s.base?.hash ?? null, dirty: s.dirty, saving: s.saving, conflict: !!s.conflict })
  if (!state) return null
  const label = { pending: t.pushPending, done: t.pushDone, deferred: t.pushDeferred, failed: t.pushFailed }[state]
  const hint = { pending: t.pushPendingHint, done: t.pushDoneHint, deferred: t.pushDeferredHint, failed: t.pushFailedHint }[state]
  return (
    <span className={'shrink-0 text-xs ' + (state === 'failed' ? 'text-warn' : 'text-muted')} data-testid="push-status" data-state={state} title={hint} aria-label={label}>
      <span aria-hidden="true">{pushGlyph[state]}</span>
      <span className="ml-1 hidden sm:inline">{label}</span>
    </span>
  )
}

function ModeSwitch({ mode, wide, onChange }: { mode: Mode; wide: boolean; onChange(m: Mode): void }) {
  const t = useStore((s) => s.t)
  const items: [Mode, string][] = wide
    ? [['edit', t.edit], ['live', t.live], ['split', t.split], ['preview', t.preview]]
    : [['edit', t.edit], ['live', t.live], ['preview', t.preview]]
  return (
    <div className="flex shrink-0 rounded-lg border border-line p-0.5 text-sm" role="group">
      {items.map(([m, label]) => (
        <button
          key={m}
          type="button"
          aria-pressed={mode === m}
          onClick={() => onChange(m)}
          className={'rounded-md px-2 py-1 sm:px-2.5 ' + (mode === m ? 'bg-accent text-accent-fg' : 'text-muted hover:text-fg')}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

export function ActionsMenu({ path, dir = false }: { path: string; dir?: boolean }) {
  const t = useStore((s) => s.t)
  const [open, setOpen] = useState(false)
  const item = 'block w-full px-3 py-2 text-left text-sm hover:bg-hover'
  return (
    <div className="relative shrink-0">
      <button type="button" className="icon-btn" aria-label={t.actions} title={t.actions} aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconMore />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} />
          <div role="menu" className="absolute right-0 z-30 mt-1 w-64 overflow-hidden rounded-lg border border-line bg-bg shadow-lg" onClick={() => setOpen(false)}>
            <button role="menuitem" className={item} onClick={() => promptRename(path)}>
              {t.rename}
            </button>
            {!dir && (
              <a role="menuitem" className={item} href={api.rawUrl(path, true)} download={baseName(path)}>
                {t.download}
              </a>
            )}
            <button role="menuitem" className={item + ' text-danger'} onClick={() => promptDelete(path)}>
              {t.delete}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

export function Header({ path, children }: { path: string; children?: React.ReactNode }) {
  const t = useStore((s) => s.t)
  const setSidebar = useStore((s) => s.setSidebar)
  const fullWidth = useStore((s) => s.fullWidth)
  const setFullWidth = useStore((s) => s.setFullWidth)
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-2 md:px-4">
      <button type="button" className="icon-btn md:hidden" data-testid="menu-button" aria-label={t.menu} onClick={() => setSidebar(true)}>
        <IconMenu />
      </button>
      <div className="min-w-0 flex-1">
        <Breadcrumbs path={path} />
      </div>
      {children}
      <button
        type="button"
        className="icon-btn hidden lg:inline-flex"
        aria-pressed={fullWidth}
        aria-label={t.fullWidth}
        title={t.fullWidth}
        onClick={() => setFullWidth(!fullWidth)}
      >
        <IconWidth wide={fullWidth} />
      </button>
    </header>
  )
}

function Message({ title, text, children }: { title: string; text?: string; children?: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-[40rem] p-6 text-center">
      <h1 className="text-lg font-semibold">{title}</h1>
      {text && <p className="mt-1 text-muted">{text}</p>}
      {children && <div className="mt-4 flex flex-wrap justify-center gap-2">{children}</div>}
    </div>
  )
}

/** A file that is shown but not edited as text: images, PDFs, anything binary.
 *  Mounted with the path as its key: what it holds of one file (a PDF on
 *  screen, a failure) must not be shown under the name of the next. */
export function FileView({ path, reason }: { path: string; reason: 'binary' | 'large' }) {
  const t = useStore((s) => s.t)
  // Its address names its version, which the file list brings: shown
  // before that, it would be fetched twice. Not for long: without a list
  // the picture is still there to be shown.
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), 3000)
    return () => clearTimeout(timer)
  }, [])
  const listed = useStore((s) => s.entries !== null) || waited
  const version = useStore((s) => s.rawVersions.get(path))
  const [pdfFailed, setPdfFailed] = useState(false)
  const download = (
    <a className="btn mt-4" href={api.rawUrl(path, true)} download={baseName(path)}>
      {t.download}
    </a>
  )
  if (isPdf(path)) {
    // The pages bring their own margins, and may be wider than the window.
    return (
      <>
        {listed && (
          <Suspense fallback={null}>
            <PdfView src={api.rawUrl(path, false, version)} onFail={setPdfFailed} />
          </Suspense>
        )}
        {pdfFailed && <p className="mt-10 px-4 text-center text-muted">{t.pdfFailed}</p>}
        <div className="px-4 pb-4 text-center">{download}</div>
      </>
    )
  }
  return (
    <div className="p-4 text-center">
      {!isImage(path) ? (
        <p className="mt-6 text-muted">{reason === 'large' ? t.tooLarge : t.notText}</p>
      ) : listed ? (
        <img src={api.rawUrl(path, false, version)} alt={baseName(path)} className="mx-auto max-h-[75vh] max-w-full rounded-lg" />
      ) : null}
      {download}
    </div>
  )
}

export function NoteView({ path, heading }: { path: string; heading: string }) {
  const t = useStore((s) => s.t)
  const storedMode = useStore(modeOf)
  const setMode = useStore((s) => s.setMode)
  const toast = useStore((s) => s.toast)
  const entry = useStore((s) => s.byPath.get(path))
  const wide = useWide()
  const md = isMarkdown(path)
  const tooLarge = !md && (entry?.size ?? 0) > MAX_TEXT_VIEW
  // Never read as text: too long for the editor, or a PDF, which is drawn
  // even when every byte of it happens to be text.
  const asFile = tooLarge || isPdf(path)

  const [ctrl, setCtrl] = useState<DocController | null>(null)
  const [session, setSession] = useState<DraftSession | null>(null)
  const [view, setView] = useState<EditorView | null>(null)
  const onView = useCallback((v: EditorView | null) => {
    setView(v)
    setLinkTarget(v)
  }, [])

  useEffect(() => {
    if (asFile) return
    // With the vault kept on this device, reads fall back to that copy and
    // unsent text of a note is stored there as it is typed.
    const docApi = { read: vapi.read, save: vapi.save }
    const sess = md && offline.active() ? openDraftSession(path, { api: docApi, outbox: offline.outbox, locks: offline.locks, alive: offline.aliveCheck() }) : null
    const c = new DocController(path, sess?.api ?? docApi, !md)
    sess?.attach(c)
    setCtrl(c)
    setSession(sess)
    setActiveDoc(c)
    setActiveSession(sess)
    // Leaving the note: save first; stay if that needs the user's attention.
    setLeaveGuard(async () => {
      await c.flush()
      const s = c.getState()
      if (s.conflict) return false
      if (s.dirty) return (await sess?.settled()) || window.confirm(useStore.getState().t.leaveUnsaved)
      return true
    })
    const onHide = () => {
      if (document.visibilityState !== 'hidden') return
      void c.save()
      // The tab may be gone before anything else runs: store the text now
      // rather than after the usual short wait.
      void sess?.settled()
    }
    const onExit = () => c.flushOnExit()
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (c.getState().dirty && !sess?.isSettled()) e.preventDefault()
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onExit)
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onExit)
      window.removeEventListener('beforeunload', onBeforeUnload)
      setLeaveGuard(null)
      setActiveDoc(null)
      setActiveSession(null)
      setCtrl(null)
      setSession(null)
      void c
        .flush()
        .then(() => sess?.release())
        .finally(() => c.dispose())
    }
  }, [path, md, asFile])

  if (asFile) {
    return (
      <>
        <Header path={path}>
          <ActionsMenu path={path} />
        </Header>
        <div className="min-h-0 flex-1 overflow-auto">
          <FileView key={path} path={path} reason={tooLarge ? 'large' : 'binary'} />
        </div>
      </>
    )
  }
  if (!ctrl || ctrl.getState().path !== path) return <Header path={path} />
  return <Loaded key={path} ctrl={ctrl} session={session} path={path} heading={heading} wide={wide} md={md} view={view} onView={onView} mode={storedMode} setMode={setMode} toast={toast} t={t} />
}

interface LoadedProps {
  ctrl: DocController
  session: DraftSession | null
  path: string
  heading: string
  wide: boolean
  md: boolean
  view: EditorView | null
  onView(v: EditorView | null): void
  mode: Mode
  setMode(m: Mode): void
  toast(text: string, kind?: 'info' | 'error'): void
  t: ReturnType<typeof useStore.getState>['t']
}

function Loaded({ ctrl, session, path, heading, wide, md, view, onView, mode: storedMode, setMode, toast, t }: LoadedProps) {
  const s = useSyncExternalStore(ctrl.subscribe, ctrl.getState)
  const mode: Mode = !md ? 'edit' : storedMode === 'split' && !wide ? 'preview' : storedMode
  const local = useKeptLocally(s, session)
  const ready = s.status === 'ready'
  const tab = useStore((x) => x.activeTab)

  // A tab comes back where it was left (see tabView.ts). The same note can
  // be open in two tabs, and then nothing here is mounted again when the
  // tab changes: both effects also run for a change of tab alone.
  const previewBox = useRef<HTMLDivElement>(null)
  /** Set while the reading view is being put back: its height grows as
   *  pictures and embedded notes arrive, and the offset is applied again
   *  until it fits, the user scrolls, or a few seconds have passed. */
  const restoring = useRef<number | null>(null)
  const showsPreview = ready && !s.conflict && (mode === 'split' || mode === 'preview')
  useLayoutEffect(() => {
    const el = previewBox.current
    const want = el ? recall(tab, path)?.previewTop : undefined
    if (!el || want === undefined) return
    restoring.current = want
    const put = () => {
      if (restoring.current !== null) el.scrollTop = restoring.current
    }
    const stop = () => {
      restoring.current = null
      observer?.disconnect()
      clearTimeout(timer)
      for (const ev of intents) el.removeEventListener(ev, stop)
    }
    const intents = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
    for (const ev of intents) el.addEventListener(ev, stop, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(put)
    if (el.firstElementChild) observer?.observe(el.firstElementChild)
    const timer = setTimeout(stop, 3000)
    put()
    return stop
  }, [tab, path, showsPreview])

  useEffect(() => {
    if (!view) return
    const v = recall(tab, path)
    if (v?.editorPos !== undefined) {
      const at = (pos: number | undefined) => Math.min(pos ?? 0, view.state.doc.length)
      view.dispatch({ selection: { anchor: at(v.anchor), head: at(v.head) }, effects: EditorView.scrollIntoView(at(v.editorPos), { y: 'start' }) })
      if (v.typing) view.focus()
    }
    const record = () => {
      if (!view.dom.isConnected) return
      const { anchor, head } = view.state.selection.main
      remember(tab, path, { editorPos: view.lineBlockAtHeight(view.scrollDOM.scrollTop).from, anchor, head })
    }
    view.scrollDOM.addEventListener('scroll', record, { passive: true })
    const used = () => {
      record()
      remember(tab, path, { typing: true })
    }
    view.dom.addEventListener('keyup', used)
    view.dom.addEventListener('pointerup', used)
    return () => {
      record()
      view.scrollDOM.removeEventListener('scroll', record)
      view.dom.removeEventListener('keyup', used)
      view.dom.removeEventListener('pointerup', used)
    }
  }, [view, tab, path])

  // Tell the user when the text under them was changed by someone else.
  const seen = useRef({ merges: 0, reloads: 0 })
  useEffect(() => {
    if (s.merges > seen.current.merges) toast(t.mergedNotice)
    else if (s.reloads > seen.current.reloads) toast(t.reloadedNotice)
    seen.current = { merges: s.merges, reloads: s.reloads }
  }, [s.merges, s.reloads, toast, t])

  let body: React.ReactNode
  if (s.status === 'loading') body = <p className="p-6 text-center text-muted">{t.loading}</p>
  else if (s.status === 'missing')
    body = (
      <Message title={t.missingTitle} text={t.missingText}>
        {md && (
          <button className="btn btn-primary" onClick={() => void createNote(path).catch((e) => toast(errorText(e), 'error'))}>
            {t.createIt}
          </button>
        )}
        <button className="btn" onClick={() => void navigate(dirName(path))}>
          {t.goHome}
        </button>
      </Message>
    )
  else if (s.status === 'error') body = <Message title={t.loadError} />
  else if (s.status === 'binary') body = <FileView key={path} path={path} reason="binary" />
  else if (s.conflict) body = <ConflictView ctrl={ctrl} conflict={s.conflict} busy={s.saving} />
  else {
    const editor = <Editor ctrl={ctrl} readOnly={!md} live={mode === 'live'} onView={onView} />
    const preview = (
      <div
        ref={previewBox}
        className="h-full overflow-auto"
        data-testid="preview"
        onScroll={(e) => {
          if (restoring.current === null) remember(tab, path, { previewTop: e.currentTarget.scrollTop })
        }}
      >
        <Preview ctrl={ctrl} path={path} text={s.text} heading={heading} canEdit={md} />
        <Backlinks path={path} />
      </div>
    )
    body = (
      <div className="flex h-full min-h-0 flex-col">
        {md && mode !== 'preview' && <Toolbar view={view} ctrl={ctrl} />}
        {s.saveError && !local && (
          <div className="flex items-center gap-3 border-b border-danger bg-warn-soft px-4 py-2 text-sm" role="alert">
            <span className="flex-1">{s.saveError === 'network' ? t.saveFailedNetwork : t.saveFailedOther(s.saveError)}</span>
            <button className="btn" onClick={() => void ctrl.save()}>
              {t.retry}
            </button>
          </div>
        )}
        <div className="flex min-h-0 flex-1">
          {mode !== 'preview' && <div className={'min-w-0 ' + (mode === 'split' ? 'w-1/2 border-r border-line' : 'w-full')}>{editor}</div>}
          {(mode === 'split' || mode === 'preview') && <div className={'min-w-0 ' + (mode === 'split' ? 'w-1/2' : 'w-full')}>{preview}</div>}
        </div>
      </div>
    )
  }

  return (
    <>
      <Header path={path}>
        {ready && md && <Status s={s} local={local} />}
        {ready && md && <CloudStatus s={s} />}
        {ready && !md && <span className="shrink-0 rounded bg-panel px-2 py-0.5 text-xs text-muted">{t.readOnly}</span>}
        {ready && md && !s.conflict && <ModeSwitch mode={mode} wide={wide} onChange={setMode} />}
        {(ready || s.status === 'binary') && <ActionsMenu path={path} />}
      </Header>
      <div className="min-h-0 flex-1 overflow-hidden">{s.status === 'ready' ? body : <div className="h-full overflow-auto">{body}</div>}</div>
    </>
  )
}
