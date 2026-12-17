import { useEffect, useState } from 'react'
import { getActiveDoc } from '../active'
import { useStore } from '../store'
import { IconX } from './Icons'

export function DialogHost() {
  const t = useStore((s) => s.t)
  const dialog = useStore((s) => s.dialog)
  const close = useStore((s) => s.openDialog)
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setValue(dialog?.kind === 'prompt' ? dialog.initial : '')
    setError(null)
    setBusy(false)
  }, [dialog])
  if (!dialog) return null

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    const err = dialog.kind === 'prompt' ? await dialog.submit(value) : await dialog.submit()
    setBusy(false)
    if (err) setError(err)
    else close(null)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-3 pt-[max(1rem,12vh)]" onMouseDown={() => !busy && close(null)}>
      <form
        role="dialog"
        aria-modal="true"
        aria-label={dialog.title}
        onSubmit={(e) => void submit(e)}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === 'Escape' && !busy && close(null)}
        className="w-full max-w-md rounded-xl border border-line bg-bg p-4 shadow-2xl"
      >
        <h2 className="font-semibold break-words">{dialog.title}</h2>
        {dialog.kind === 'prompt' && (
          <label className="mt-3 block text-sm">
            <span className="text-muted">{dialog.label}</span>
            <input
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="off"
              autoCapitalize="sentences"
              className="mt-1 w-full rounded-lg border border-line bg-bg px-3 py-2 outline-none focus:border-accent"
            />
            {dialog.hint && <span className="mt-1 block text-xs text-muted">{dialog.hint}</span>}
          </label>
        )}
        {error && (
          <p className="mt-3 text-sm text-danger" role="alert">
            {error}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn" disabled={busy} onClick={() => close(null)}>
            {t.cancel}
          </button>
          <button type="submit" autoFocus={dialog.kind === 'confirm'} className={'btn ' + (dialog.kind === 'confirm' && dialog.danger ? 'btn-danger' : 'btn-primary')} disabled={busy}>
            {dialog.confirm}
          </button>
        </div>
      </form>
    </div>
  )
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts)
  const drop = useStore((s) => s.dropToast)
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-40 flex flex-col items-center gap-2 px-3" aria-live="polite">
      {toasts.map((x) => (
        <div
          key={x.id}
          role="status"
          onClick={() => drop(x.id)}
          className={'pointer-events-auto max-w-md rounded-lg border px-4 py-2 text-sm shadow-lg ' + (x.kind === 'error' ? 'border-danger bg-warn-soft' : 'border-line bg-panel')}
        >
          {x.text}
        </div>
      ))}
    </div>
  )
}

/** Late conflicts stay on screen until dismissed: they need a human. */
export function LateBanner() {
  const t = useStore((s) => s.t)
  const late = useStore((s) => s.late)
  const drop = useStore((s) => s.dropLate)
  if (late.length === 0) return null
  return (
    <div className="shrink-0 border-b border-warn bg-warn-soft text-sm" role="alert">
      {late.map((c) => (
        <div key={c.safetyId} className="flex items-start gap-2 px-4 py-2">
          <div className="min-w-0 flex-1">
            <b>{t.lateTitle}.</b> {t.lateText(c.path)} <code className="break-all">{c.safetyId}</code>.
          </div>
          <button type="button" className="icon-btn h-7! min-w-7!" aria-label={t.dismiss} title={t.dismiss} onClick={() => drop(c.safetyId)}>
            <IconX />
          </button>
        </div>
      ))}
    </div>
  )
}

/**
 * The server was upgraded since this page was loaded. It still accepts
 * saves of the open note from this page and refuses everything else, so
 * only a reload helps. The text can be copied first, in case a save did
 * not go through.
 */
export function StaleBanner() {
  const t = useStore((s) => s.t)
  const stale = useStore((s) => s.stale)
  const toast = useStore((s) => s.toast)
  if (!stale) return null
  const ready = () => {
    const doc = getActiveDoc()?.getState()
    return doc && doc.status === 'ready' ? doc.text : null
  }
  const note = ready() !== null
  const copy = async () => {
    const text = ready() // read again: it may have changed since the banner appeared
    try {
      if (text === null) throw new Error('no note')
      await navigator.clipboard.writeText(text)
      toast(t.staleCopied)
    } catch {
      toast(t.staleCopyFailed, 'error')
    }
  }
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-danger bg-warn-soft px-4 py-2 text-sm" role="alert" data-testid="stale-banner">
      <span className="min-w-0 flex-1 basis-64">
        <b>{t.staleTitle}.</b> {note ? t.staleTextNote : t.staleText}
      </span>
      {note && (
        <button type="button" className="btn" onClick={() => void copy()}>
          {t.staleCopy}
        </button>
      )}
      <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
        {t.staleReload}
      </button>
    </div>
  )
}
