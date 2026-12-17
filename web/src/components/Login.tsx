import { useEffect, useState } from 'react'
import { api, ApiError } from '../api'
import { LANGS, type Lang } from '../i18n'
import { pendingCount } from '../offline/runtime'
import { setLogoutPending } from '../offline/shell'
import { useStore } from '../store'

interface Methods {
  password: boolean
  google: boolean
  dev: boolean
}

/** The outcome of a Google sign-in comes back in the address: /?signin=denied */
function googleOutcome(): string | null {
  const v = new URLSearchParams(window.location.search).get('signin')
  if (v) history.replaceState(null, '', window.location.pathname)
  return v
}

const isStale = (err: unknown) => err instanceof ApiError && err.code === 'stale_client'

export function Login() {
  const t = useStore((s) => s.t)
  const lang = useStore((s) => s.lang)
  const setLang = useStore((s) => s.setLang)
  const setAuth = useStore((s) => s.setAuth)
  const [methods, setMethods] = useState<Methods | null>(null)
  const [token, setToken] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [outcome] = useState(googleOutcome)
  const [busy, setBusy] = useState(false)
  const [unsent, setUnsent] = useState(0)
  const sessionEnded = useStore((s) => s.sessionEnded)

  useEffect(() => {
    // A stale page is told so by the banner; it is not a failed connection.
    api.methods().then(setMethods, (err) => setError(isStale(err) ? null : t.loginFailed))
    // Changes made on this device before the session ended are still here.
    void pendingCount().then(setUnsent)
  }, [])

  const outcomeText =
    outcome === 'denied' ? t.loginDenied : outcome === 'cancelled' ? t.loginCancelled : outcome === 'limited' ? t.loginLimited : outcome ? t.loginGoogleFailed : null
  const notice = !error && !outcomeText && sessionEnded ? t.loginSessionEnded : null

  const submit = (credentials: Parameters<typeof api.login>[0], wrong: string) => async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api.login(credentials)
      setLogoutPending(false) // an earlier sign-out is not owed to this new session
      setAuth('in')
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0
      setError(isStale(err) ? null : status === 401 ? wrong : status === 429 ? t.loginLimited : t.loginFailed)
      setCode('')
    } finally {
      setBusy(false)
    }
  }

  const field = 'mt-1 w-full rounded-lg border border-line bg-bg px-3 py-2 outline-none focus:border-accent'
  const none = methods && !methods.password && !methods.google && !methods.dev

  return (
    <div className="flex flex-1 items-center justify-center bg-panel p-4">
      <div className="w-full max-w-sm rounded-xl border border-line bg-bg p-6 shadow-sm">
        <h1 className="text-xl font-semibold">{t.loginTitle}</h1>

        {(error ?? outcomeText) && (
          <p className="mt-3 text-sm text-danger" role="alert">
            {error ?? outcomeText}
          </p>
        )}
        {notice && (
          <p className="mt-3 text-sm text-muted" data-testid="login-session-ended">
            {notice}
          </p>
        )}
        {none && <p className="mt-3 text-sm text-muted">{t.loginNone}</p>}
        {unsent > 0 && (
          <p className="mt-3 text-sm text-muted" data-testid="login-unsent">
            {t.loginUnsent(unsent)}
          </p>
        )}

        {methods?.google && (
          // A plain link: the server redirects to Google and back.
          <a href="/auth/google/start" className="btn mt-4 w-full">
            {t.loginGoogle}
          </a>
        )}
        {methods?.google && methods.password && (
          <div className="mt-4 flex items-center gap-3 text-xs text-muted">
            <span className="h-px flex-1 bg-line" />
            {t.loginOr}
            <span className="h-px flex-1 bg-line" />
          </div>
        )}

        {methods?.password && (
          <form onSubmit={(e) => void submit({ password, code }, t.loginWrongPassword)(e)}>
            <label className="mt-4 block text-sm">
              <span className="text-muted">{t.loginPassword}</span>
              <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className={field} />
            </label>
            <label className="mt-3 block text-sm">
              <span className="text-muted">{t.loginCode}</span>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9 ]*"
                maxLength={7}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                className={field + ' tracking-widest'}
              />
            </label>
            <button type="submit" className="btn btn-primary mt-4 w-full" disabled={busy || password === '' || code.replace(/\s/g, '').length !== 6}>
              {t.loginSubmit}
            </button>
          </form>
        )}

        {methods?.dev && (
          <form onSubmit={(e) => void submit({ token }, t.loginWrong)(e)}>
            <label className="mt-4 block text-sm">
              <span className="text-muted">{t.loginToken}</span>
              <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} className={field} />
            </label>
            <button type="submit" className="btn btn-primary mt-4 w-full" disabled={busy || token === ''}>
              {t.loginSubmit}
            </button>
          </form>
        )}

        <select aria-label={t.language} className="mt-6 rounded-md border border-line bg-bg px-1.5 py-1 text-sm!" value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
          {LANGS.map((l) => (
            <option key={l.id} value={l.id}>
              {l.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  )
}
