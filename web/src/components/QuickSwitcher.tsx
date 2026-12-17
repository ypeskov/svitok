import { useEffect, useMemo, useRef, useState } from 'react'
import type { EditorView } from '@codemirror/view'
import { insertText } from '../lib/format'
import { isMarkdown, noteTitle, shortestLink } from '../lib/links'
import { createNote, errorText } from '../ops'
import { navigate } from '../route'
import { openTab } from '../tabs'
import { useStore } from '../store'

const fold = (s: string) => s.normalize('NFC').toLowerCase()

/** Scores how well the words of the query match a path; higher is better,
 *  -1 is no match. Matches in the file name count more than in folders. */
function score(path: string, words: string[]): number {
  const p = fold(path)
  const name = fold(noteTitle(path))
  let total = 0
  for (const w of words) {
    const inName = name.indexOf(w)
    if (inName >= 0) total += inName === 0 ? 100 : /[\s\-_./(]/.test(name[inName - 1] ?? '') ? 60 : 40
    else if (p.includes(w)) total += 10
    else return -1
  }
  if (name === words.join(' ')) total += 200
  return total - Math.min(path.length, 100) / 100
}

/** The editor to insert a link into, set by the note view. */
let linkTarget: EditorView | null = null
export function setLinkTarget(view: EditorView | null) {
  linkTarget = view
}

export function QuickSwitcher() {
  const t = useStore((s) => s.t)
  const purpose = useStore((s) => s.switcher?.purpose)
  const entries = useStore((s) => s.entries)
  const links = useStore((s) => s.links)
  const close = useStore((s) => s.openSwitcher)
  const toast = useStore((s) => s.toast)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const list = useRef<HTMLUListElement>(null)

  const files = useMemo(() => (entries ?? []).filter((e) => !e.dir).map((e) => e.path), [entries])
  const results = useMemo(() => {
    const words = fold(query).split(/\s+/).filter(Boolean)
    if (words.length === 0) return files.filter(isMarkdown).slice(0, 50)
    return files
      .map((p) => [p, score(p, words)] as const)
      .filter(([, s]) => s >= 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50)
      .map(([p]) => p)
  }, [files, query])

  useEffect(() => setIndex(0), [query])
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: 'nearest' })
  }, [index])
  if (!purpose) return null

  const name = query.trim()
  const canCreate = purpose === 'open' && name !== '' && !results.some((p) => fold(noteTitle(p)) === fold(name))
  const count = results.length + (canCreate ? 1 : 0)

  const done = () => {
    setQuery('')
    close(null)
  }
  const choose = (i: number, inNewTab = false) => {
    const path = results[i]
    if (path) {
      if (purpose === 'link') {
        const text = shortestLink(links, path)
        if (linkTarget) insertText(linkTarget, `[[${text}]]`)
      } else {
        useStore.getState().setSidebar(false)
        void (inNewTab ? openTab(path) : navigate(path))
      }
    } else if (canCreate) {
      void createNote(isMarkdown(name) ? name : name + '.md').catch((e) => toast(errorText(e), 'error'))
    } else return
    done()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-3 pt-[max(1rem,8vh)]" onMouseDown={done}>
      <div role="dialog" aria-modal="true" aria-label={t.quickOpen} className="flex max-h-[70vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-line bg-bg shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t.switcherPlaceholder}
          aria-label={t.switcherPlaceholder}
          className="w-full border-b border-line bg-transparent px-4 py-3 outline-none"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setIndex((i) => Math.min(i + 1, count - 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setIndex((i) => Math.max(i - 1, 0))
            } else if (e.key === 'Enter') {
              e.preventDefault()
              choose(index, e.ctrlKey || e.metaKey) // with Ctrl or Cmd: in a new tab
            } else if (e.key === 'Escape') {
              e.preventDefault()
              done()
            }
          }}
        />
        <ul ref={list} className="min-h-0 flex-1 overflow-auto p-1.5" role="listbox">
          {results.map((p, i) => (
            <li
              key={p}
              role="option"
              aria-selected={i === index}
              onMouseMove={() => setIndex(i)}
              onClick={(e) => choose(i, e.ctrlKey || e.metaKey)}
              className={'cursor-pointer rounded-md px-3 py-2 ' + (i === index ? 'bg-accent-soft' : '')}
            >
              <div className="truncate text-sm font-medium">{isMarkdown(p) ? noteTitle(p) : p.slice(p.lastIndexOf('/') + 1)}</div>
              <div className="truncate text-xs text-muted">{p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '/'}</div>
            </li>
          ))}
          {canCreate && (
            <li
              role="option"
              aria-selected={index === results.length}
              onMouseMove={() => setIndex(results.length)}
              onClick={() => choose(results.length)}
              className={'cursor-pointer rounded-md px-3 py-2 text-sm ' + (index === results.length ? 'bg-accent-soft' : '')}
            >
              {t.switcherCreate(name)}
            </li>
          )}
          {count === 0 && <li className="px-3 py-2 text-sm text-muted">{t.switcherEmpty}</li>}
        </ul>
      </div>
    </div>
  )
}
