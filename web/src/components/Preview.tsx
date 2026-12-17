import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import type { DocController } from '../doc'
import { toggleTask } from '../lib/checkbox'
import { onVaultChange } from '../events'
import { isMarkdown, noteTitle, resolveLink } from '../lib/links'
import { extractSection, renderMarkdown } from '../lib/markdown'
import { promptCreateFromLink } from '../ops'
import { navigate, noteHref } from '../route'
import { openTab } from '../tabs'
import { useStore } from '../store'
import { openFolds, setFold } from '../folds'
import { vapi } from '../offline/vaultApi'

/** Text of notes shown as embeds, fetched once until the vault changes. */
const embedCache = new Map<string, Promise<string | null>>()
function embedText(path: string): Promise<string | null> {
  let p = embedCache.get(path)
  if (!p) {
    p = vapi.read(path).then(
      (f) => f.content,
      () => null,
    )
    embedCache.set(path, p)
  }
  return p
}

interface Props {
  ctrl: DocController
  path: string
  text: string
  heading: string
  canEdit: boolean
}

export function Preview({ ctrl, path, text, heading, canEdit }: Props) {
  const links = useStore((s) => s.links)
  const rawVersions = useStore((s) => s.rawVersions)
  const t = useStore((s) => s.t)
  const deferred = useDeferredValue(text)
  const box = useRef<HTMLDivElement>(null)

  // Checked tasks are folded into one row per list; which rows are open is
  // kept on the device (folds.ts) and read again after each click on one.
  const [foldRev, setFoldRev] = useState(0)
  const html = useMemo(
    () =>
      renderMarkdown(deferred, {
        resolve: (target) => resolveLink(links, target, path),
        noteHref: (p) => noteHref(p),
        rawHref: (p) => api.rawUrl(p, false, rawVersions.get(p)),
        labels: { properties: t.properties, embedded: t.embedded },
        fold: { open: openFolds(path), label: t.tasksChecked },
      }),
    // foldRev stands for the stored state.
    [deferred, links, rawVersions, path, t, foldRev],
  )

  // ![[Note]]: put the note's text in place of the link. One level deep:
  // embeds inside an embedded note stay links.
  const [vaultRev, setVaultRev] = useState(0)
  useEffect(
    () =>
      onVaultChange(() => {
        embedCache.clear()
        setVaultRev((n) => n + 1)
      }),
    [],
  )
  useEffect(() => {
    const root = box.current
    if (!root) return
    let alive = true
    // The link stays in the page (hidden) under the embedded text, so that
    // the embed can be rebuilt when the other note changes.
    const stale = [...root.querySelectorAll('.embed-note')]
    const pending: Promise<unknown>[] = []
    for (const a of root.querySelectorAll<HTMLAnchorElement>('a.wikilink.embed[data-path]')) {
      const target = a.dataset.path!
      if (!isMarkdown(target) || target === path) continue
      const heading = a.dataset.heading ?? ''
      const block = a.dataset.block === '1'
      const done = embedText(target).then((content) => {
        if (!alive || !a.isConnected) return
        const part = content === null ? null : extractSection(content, heading, block)
        if (part === null) {
          a.hidden = false
          return
        }
        const wrap = document.createElement('div')
        wrap.className = 'embed-note'
        const title = document.createElement('a')
        title.className = 'embed-title'
        title.href = noteHref(target, block ? '' : heading)
        title.dataset.path = target
        if (heading && !block) title.dataset.heading = heading
        title.textContent = noteTitle(target) + (heading && !block ? ' › ' + heading : '')
        const body = document.createElement('div')
        // Sanitised by renderMarkdown, like the note itself.
        body.innerHTML = renderMarkdown(part, {
          resolve: (t2) => resolveLink(links, t2, target),
          noteHref: (p) => noteHref(p),
          rawHref: (p) => api.rawUrl(p, false, rawVersions.get(p)),
          labels: { properties: t.properties, embedded: t.embedded },
          embedded: true,
        })
        wrap.append(title, body)
        a.hidden = true
        a.after(wrap)
      })
      pending.push(done)
    }
    // Drop the previous embeds once the new ones are in, to avoid a flash.
    void Promise.all(pending).then(() => stale.forEach((el) => el.remove()))
    return () => {
      alive = false
    }
  }, [html, links, rawVersions, path, t, vaultRev])

  // [[Note#Heading]]: scroll to the heading with that text.
  useEffect(() => {
    if (!heading || !box.current) return
    const want = heading.trim().toLowerCase()
    for (const h of box.current.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
      if (h.textContent?.trim().toLowerCase() === want) {
        h.scrollIntoView({ block: 'start' })
        break
      }
    }
  }, [heading, html])

  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement
    if (el instanceof HTMLInputElement && el.classList.contains('task')) {
      // The checkbox is drawn from the text; change the text, not the box.
      e.preventDefault()
      if (!canEdit) return
      const r = toggleTask(ctrl.getState().text, Number(el.dataset.line))
      if (r) ctrl.edit(r.text, true)
      return
    }
    const fold = el.closest<HTMLElement>('button.task-fold-toggle')
    if (fold) {
      setFold(path, fold.dataset.fold ?? '', fold.getAttribute('aria-expanded') !== 'true')
      setFoldRev((n) => n + 1)
      return
    }
    const a = el.closest('a')
    if (!a || e.shiftKey || e.button !== 0) return
    if (e.metaKey || e.ctrlKey) {
      // Ctrl or Cmd on a link to a note: in a new tab, as in Obsidian.
      if (!a.dataset.path) return
      e.preventDefault()
      void openTab(a.dataset.path, a.dataset.heading)
      return
    }
    if (a.dataset.footnote || a.dataset.footnoteBack) {
      // To the footnote and back, within the same note (an embedded note
      // numbers its own footnotes).
      e.preventDefault()
      const scope = a.closest('.embed-note')
      const sel = a.dataset.footnote ? `[data-footnote-def="${a.dataset.footnote}"]` : `[data-footnote-ref="${a.dataset.footnoteBack}"]`
      const to = [...(box.current?.querySelectorAll<HTMLElement>(sel) ?? [])].find((x) => x.closest('.embed-note') === scope)
      to?.scrollIntoView({ block: 'center' })
    } else if (a.dataset.tag !== undefined) {
      e.preventDefault()
      useStore.getState().searchFor('#' + a.dataset.tag)
    } else if (a.dataset.path) {
      e.preventDefault()
      void navigate(a.dataset.path, { heading: a.dataset.heading })
    } else if (a.dataset.create) {
      e.preventDefault()
      promptCreateFromLink(a.dataset.create, path)
    } else if (a.getAttribute('href')?.startsWith('#')) {
      e.preventDefault()
    }
  }

  // The HTML comes out of DOMPurify (see lib/markdown.ts).
  return <div ref={box} className="md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
}
