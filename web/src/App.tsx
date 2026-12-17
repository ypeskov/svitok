import { useEffect, useRef } from 'react'
import { api, setStaleHandler, setUnauthorizedHandler } from './api'
import { FolderView } from './components/FolderView'
import { Login } from './components/Login'
import { Header, NoteView } from './components/NoteView'
import { DialogHost, LateBanner, StaleBanner, Toasts } from './components/Overlays'
import { QuickSwitcher } from './components/QuickSwitcher'
import { Sidebar } from './components/Sidebar'
import { TabBar } from './components/TabBar'
import { connectEvents, refreshTree } from './events'
import * as offline from './offline/runtime'
import { logoutPending, setLogoutPending } from './offline/shell'
import { useRoute } from './route'
import { SIDEBAR_DEFAULT, useStore } from './store'
import { forgetFolds } from './folds'
import { forgetTabs } from './tabs'

/** The product's name, for the window title (the manifest says the same). */
const PRODUCT = 'Svitok'

function Page() {
  const route = useRoute()
  const t = useStore((s) => s.t)
  const loaded = useStore((s) => s.entries !== null)
  const entry = useStore((s) => s.byPath.get(route.path))
  // A folder shows its index.md if it has one, its contents otherwise.
  const index = useStore((s) => {
    if (route.path !== '' && !s.byPath.get(route.path)?.dir) return null
    const kids = s.children.get(route.path) ?? []
    return kids.find((e) => !e.dir && e.path.slice(e.path.lastIndexOf('/') + 1).toLowerCase() === 'index.md')?.path ?? null
  })
  const expandTo = useStore((s) => s.expandTo)

  useEffect(() => {
    // Show where we are in the tree: open the folders above.
    if (route.path) expandTo(route.path)
  }, [route.path, expandTo])
  useEffect(() => {
    // The product's name, not the heading's: iOS offers the title as the
    // name of a home-screen app (see also apple-mobile-web-app-title).
    const name = route.path ? route.path.slice(route.path.lastIndexOf('/') + 1).replace(/\.md$/i, '') : ''
    document.title = name ? `${name} · ${PRODUCT}` : PRODUCT
  }, [route.path])

  if (!loaded) {
    return (
      <>
        <Header path={route.path} />
        <p className="p-6 text-center text-muted">{t.loading}</p>
      </>
    )
  }
  const isFolder = route.path === '' || entry?.dir
  if (isFolder) return index ? <NoteView path={index} heading={route.heading} /> : <FolderView path={route.path} />
  return <NoteView path={route.path} heading={route.heading} />
}

/** The right edge of the sidebar on wide screens: drag to resize, arrow
 *  keys to nudge, double-click to go back to the default. The width is
 *  stored on this device when the drag ends. */
function SidebarResizer() {
  const t = useStore((s) => s.t)
  const width = useStore((s) => s.sidebarWidth)
  const setWidth = useStore((s) => s.setSidebarWidth)
  const drag = useRef<{ x: number; w: number } | null>(null)
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t.resizeSidebar}
      title={t.resizeSidebar}
      aria-valuenow={width}
      tabIndex={0}
      data-testid="sidebar-resizer"
      className="absolute inset-y-0 -right-1 z-10 hidden w-2 cursor-col-resize touch-none select-none after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:bg-accent after:opacity-0 after:transition-opacity hover:after:opacity-60 focus-visible:after:opacity-60 md:block"
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, w: width }
        document.body.style.cursor = 'col-resize'
      }}
      onPointerMove={(e) => {
        if (drag.current) setWidth(drag.current.w + e.clientX - drag.current.x, false)
      }}
      onPointerUp={(e) => {
        if (!drag.current) return
        setWidth(drag.current.w + e.clientX - drag.current.x, true)
        drag.current = null
        document.body.style.cursor = ''
      }}
      onLostPointerCapture={() => {
        if (!drag.current) return
        setWidth(useStore.getState().sidebarWidth, true)
        drag.current = null
        document.body.style.cursor = ''
      }}
      onDoubleClick={() => setWidth(SIDEBAR_DEFAULT, true)}
      onKeyDown={(e) => {
        const by = e.key === 'ArrowLeft' ? -16 : e.key === 'ArrowRight' ? 16 : 0
        if (!by) return
        e.preventDefault()
        setWidth(width + by, true)
      }}
    />
  )
}

function Shell() {
  const route = useRoute()
  const sidebarOpen = useStore((s) => s.sidebarOpen)
  const setSidebar = useStore((s) => s.setSidebar)
  const openSwitcher = useStore((s) => s.openSwitcher)

  useEffect(() => {
    void refreshTree()
    offline.start()
    return connectEvents()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey
      if (mod && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'o' || e.key === 'л' || e.key === 'щ')) {
        e.preventDefault()
        openSwitcher('open')
      } else if (mod && e.shiftKey && (e.key === 'F' || e.key === 'f' || e.key === 'А' || e.key === 'а')) {
        e.preventDefault()
        setSidebar(true, 'search')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openSwitcher, setSidebar])

  return (
    <div className="flex h-dvh w-full overflow-hidden">
      {sidebarOpen && <div className="fixed inset-0 z-30 bg-black/40 md:hidden" onClick={() => setSidebar(false)} />}
      <aside
        className={
          'fixed inset-y-0 left-0 z-40 w-[min(20rem,88vw)] border-r border-line transition-transform md:relative md:z-auto md:w-(--sidebar-width) md:max-w-[60vw] md:shrink-0 md:translate-x-0 ' +
          (sidebarOpen ? 'translate-x-0' : '-translate-x-full')
        }
      >
        <Sidebar current={route.path} />
        <SidebarResizer />
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <TabBar />
        <StaleBanner />
        <LateBanner />
        <Page />
      </main>
      <QuickSwitcher />
      <DialogHost />
      <Toasts />
    </div>
  )
}

export function App() {
  const auth = useStore((s) => s.auth)
  const setAuth = useStore((s) => s.setAuth)
  const t = useStore((s) => s.t)

  useEffect(() => {
    setUnauthorizedHandler(() => {
      // Not signed in any more: the copy of the vault on this device goes.
      void offline.onUnauthorized()
      forgetTabs()
      forgetFolds()
      useStore.getState().setUnauthorized()
    })
    setStaleHandler(() => useStore.getState().setStale())
    const begin = () =>
      api.session().then(
        (r) => {
          useStore.getState().setPushOn(!!r.push)
          setAuth('in')
        },
        async (e) => {
          // No answer from the server: with the vault kept on this device
          // the app opens from that copy.
          if (offline.unreachable(e) && (await offline.canStartOffline())) {
            useStore.getState().setOnline(false)
            setAuth('in')
          } else if (useStore.getState().auth !== 'out') setAuth('out') // a 401 has said why already
        },
      )
    if (logoutPending()) {
      // The user signed out while the server could not be told.
      void api.logout().then(
        () => setLogoutPending(false),
        // Any answer settles it (a 401: the session is gone already); only
        // no answer leaves it for the next start.
        (e) => void (offline.unreachable(e) || setLogoutPending(false)),
      ).finally(begin)
    } else void begin()
  }, [setAuth])

  if (auth === 'in') return <Shell />
  // Before sign-in the page has no layout of its own to put the banner in.
  return (
    <div className="flex min-h-full flex-col">
      <StaleBanner />
      {auth === 'unknown' ? <p className="p-6 text-center text-muted">{t.loading}</p> : <Login />}
    </div>
  )
}
