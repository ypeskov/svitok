import { isMarkdown, noteTitle, baseName } from '../lib/links'
import { promptNewFolder, promptNewNote } from '../ops'
import { navigate, noteHref } from '../route'
import { openTab } from '../tabs'
import { useStore } from '../store'
import { IconFile, IconFolder } from './Icons'
import { ActionsMenu, Header } from './NoteView'

/** A folder without an index.md: its contents. */
export function FolderView({ path }: { path: string }) {
  const t = useStore((s) => s.t)
  const items = useStore((s) => s.children.get(path)) ?? []
  return (
    <>
      <Header path={path}>{path !== '' && <ActionsMenu path={path} dir />}</Header>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto max-w-(--text-width) p-4">
          <div className="mb-4 flex flex-wrap gap-2">
            <button className="btn" onClick={() => promptNewNote(path)}>
              {t.newNote}
            </button>
            <button className="btn" onClick={() => promptNewFolder(path)}>
              {t.newFolder}
            </button>
          </div>
          {items.length === 0 && <p className="text-muted">{t.folderEmpty}</p>}
          <ul className="divide-y divide-line rounded-lg border border-line empty:hidden">
            {items.map((e) => (
              <li key={e.path}>
                <a
                  href={noteHref(e.path)}
                  onClick={(ev) => {
                    if (ev.shiftKey) return
                    ev.preventDefault()
                    void (ev.metaKey || ev.ctrlKey ? openTab(e.path) : navigate(e.path))
                  }}
                  className="flex items-center gap-2 px-3 py-2.5 hover:bg-hover"
                >
                  <span className="shrink-0 text-muted">{e.dir ? <IconFolder /> : <IconFile />}</span>
                  <span className="truncate">{e.dir ? baseName(e.path) : isMarkdown(e.path) ? noteTitle(e.path) : baseName(e.path)}</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </>
  )
}
