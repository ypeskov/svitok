/** Live updates from the server: tree changes, edits by other programs. */
import { api, setUnreachableHandler, type ChangeEvent, type LateConflict, type PushState } from './api'
import { getActiveDoc } from './active'
import * as offline from './offline/runtime'
import { vapi } from './offline/vaultApi'
import { isImage, isPdf } from './lib/links'
import { fileChanged, servedFromCopy, serverBack, useStore } from './store'

const changeListeners = new Set<() => void>()
/** Calls fn (debounced by the caller) whenever anything in the vault changed. */
export function onVaultChange(fn: () => void): () => void {
  changeListeners.add(fn)
  return () => changeListeners.delete(fn)
}

let treeTimer: ReturnType<typeof setTimeout> | null = null
export function refreshTree(delay = 0): Promise<void> {
  if (treeTimer) clearTimeout(treeTimer)
  return new Promise((resolve) => {
    treeTimer = setTimeout(() => {
      treeTimer = null
      vapi
        .tree()
        .then((entries) => useStore.getState().setEntries(entries))
        .catch(() => {})
        .finally(resolve)
    }, delay)
  })
}

offline.setTreeRefresher(() => refreshTree())

export function connectEvents(): () => void {
  let es: EventSource | null = null
  let closed = false
  let retry: ReturnType<typeof setTimeout> | null = null
  const store = useStore.getState

  const open = () => {
    if (closed) return
    es = new EventSource('/api/events')
    es.addEventListener('hello', () => {
      // Also after every reconnect: anything may have changed meanwhile.
      store().setOnline(true)
      serverBack()
      void refreshTree()
      void getActiveDoc()?.refresh()
      offline.onHello()
      // Whether the server pushes saves to the cloud, and what became of
      // the open note's last save while the stream was down.
      api.session().then(
        (r) => {
          store().setPushOn(!!r.push)
          const path = getActiveDoc()?.getState().path
          if (r.push && path) api.pushState(path).then((s) => s.path === path && store().setPushState(s), () => {})
        },
        () => {},
      )
      for (const fn of changeListeners) fn()
    })
    es.addEventListener('change', (e) => {
      const ev = JSON.parse((e as MessageEvent<string>).data) as ChangeEvent
      // A changed file keeps its place in the tree. A changed picture or
      // PDF needs the listing again all the same: they are addressed by
      // what it says about their files (the store's rawVersions).
      fileChanged(ev)
      if (ev.type !== 'changed' || isImage(ev.path) || isPdf(ev.path)) void refreshTree(120)
      getActiveDoc()?.onRemote(ev)
      offline.onChange(ev)
      for (const fn of changeListeners) fn()
    })
    es.addEventListener('push-state', (e) => {
      store().setPushState(JSON.parse((e as MessageEvent<string>).data) as PushState)
    })
    es.addEventListener('session-ended', () => {
      // The server ended this session (signed out everywhere, or from the
      // server). Ask once: the 401 sends the app to the sign-in screen.
      es?.close()
      // Any other answer (a proxy error during a restart, a stale page):
      // keep trying, as after a broken stream.
      const again = () => {
        if (store().auth === 'in') retry = setTimeout(open, 3000)
      }
      api.session().then(again, again)
    })
    es.addEventListener('late-conflict', (e) => {
      store().addLate(JSON.parse((e as MessageEvent<string>).data) as LateConflict)
    })
    es.onerror = () => {
      store().setOnline(false)
      if (es?.readyState === EventSource.CLOSED) {
        // The browser gave up (for example the session ended); find out why.
        api.session().then(
          () => {
            retry = setTimeout(open, 3000)
          },
          () => {
            if (store().auth === 'in') retry = setTimeout(open, 5000)
          },
        )
      }
    }
  }
  open()
  // A phone that slept or lost its network can keep a stream that looks
  // open and never delivers anything again. When the page comes back, or
  // the system says the network is back, start a fresh one.
  const restart = () => {
    if (closed) return
    if (retry) clearTimeout(retry)
    es?.close()
    open()
  }
  const wake = () => {
    if (document.visibilityState === 'hidden') return
    if (store().online && es?.readyState === EventSource.OPEN) return
    restart()
  }
  // The system says the network is gone or back. A stream can look open
  // through both, so neither is left to the stream to notice.
  const lost = () => store().setOnline(false)
  // A request got no answer although the stream looks fine: believe the
  // request, and let a fresh stream say when the server is back.
  let doubt: ReturnType<typeof setTimeout> | null = null
  setUnreachableHandler(() => {
    if (closed) return
    store().setOnline(false)
    doubt ??= setTimeout(() => {
      doubt = null
      restart()
    }, 3000)
  })
  // The service worker answered a picture from its copy, which may be
  // older than the file. It is only noted: the picture is asked for again
  // after the next `hello`. Reconnecting for it would go round in circles
  // while the stream works and the picture's request does not.
  const fromWorker = (e: MessageEvent) => {
    const m = e.data as { type?: unknown; path?: unknown } | null
    if (m?.type === 'raw-copy' && typeof m.path === 'string') servedFromCopy(m.path)
  }
  navigator.serviceWorker?.addEventListener('message', fromWorker)
  window.addEventListener('online', restart)
  window.addEventListener('offline', lost)
  window.addEventListener('pageshow', wake)
  document.addEventListener('visibilitychange', wake)
  return () => {
    closed = true
    setUnreachableHandler(() => {})
    navigator.serviceWorker?.removeEventListener('message', fromWorker)
    if (doubt) clearTimeout(doubt)
    window.removeEventListener('online', restart)
    window.removeEventListener('offline', lost)
    window.removeEventListener('pageshow', wake)
    document.removeEventListener('visibilitychange', wake)
    if (retry) clearTimeout(retry)
    es?.close()
  }
}
