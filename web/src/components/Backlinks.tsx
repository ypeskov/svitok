import { useEffect, useState } from 'react'
import type { Backlink } from '../api'
import { vapi } from '../offline/vaultApi'
import { onVaultChange } from '../events'
import { noteTitle, resolveLink } from '../lib/links'
import { navigate, noteHref } from '../route'
import { openTab } from '../tabs'
import { useStore } from '../store'

export function Backlinks({ path }: { path: string }) {
  const t = useStore((s) => s.t)
  const links = useStore((s) => s.links)
  const [found, setFound] = useState<Backlink[] | null>(null)

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const load = () =>
      vapi.backlinks(path).then(
        (l) => alive && setFound(l),
        () => {},
      )
    setFound(null)
    void load()
    const off = onVaultChange(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(load, 1500)
    })
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      off()
    }
  }, [path])

  if (!found) return null
  // The server matches by file name; the exact rule is applied here.
  const real = found.filter((l) => resolveLink(links, l.target, l.path) === path)
  const groups = new Map<string, Backlink[]>()
  for (const l of real) groups.set(l.path, [...(groups.get(l.path) ?? []), l])

  return (
    <section className="mx-auto max-w-(--text-width) border-t border-line px-4 pt-4 pb-10 text-sm">
      <h2 className="mb-2 font-semibold text-muted">
        {t.backlinks} {groups.size > 0 && <span className="font-normal">· {groups.size}</span>}
      </h2>
      {groups.size === 0 && <p className="text-muted">{t.noBacklinks}</p>}
      <ul className="space-y-2">
        {[...groups].map(([src, items]) => (
          <li key={src}>
            <a
              href={noteHref(src)}
              onClick={(e) => {
                if (e.shiftKey) return
                e.preventDefault()
                void (e.metaKey || e.ctrlKey ? openTab(src) : navigate(src))
              }}
              className="font-medium text-accent"
            >
              {noteTitle(src)}
            </a>
            <span className="ml-2 text-xs text-muted">{src.includes('/') ? src.slice(0, src.lastIndexOf('/')) : ''}</span>
            {items.slice(0, 3).map((l) => (
              <div key={l.line + ':' + l.target} className="truncate pl-3 text-muted">
                {l.text}
              </div>
            ))}
          </li>
        ))}
      </ul>
    </section>
  )
}
