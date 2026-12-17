/** Where the user was in each tab: how far the reading view and the editor
 *  are scrolled, and where the cursor is. A tab that is not shown has no
 *  editor (see tabs.ts); this is what lets it come back where it was left,
 *  so that one tab can stay at the top of a note while another edits its
 *  end. Kept in memory only: a reload starts every tab at the top. */

export interface TabView {
  /** The page this was recorded on; it means nothing on another one. */
  path: string
  /** Scroll offset of the reading view, in px. */
  previewTop?: number
  /** Position in the text of the first line the editor shows. */
  editorPos?: number
  /** The selection in the editor. */
  anchor?: number
  head?: number
  /** The user was working in the editor (typing, clicking in the text):
   *  it takes the keyboard again when the tab comes back. */
  typing?: boolean
}

const views = new Map<number, TabView>()

/** What is known about this tab, if it was recorded on this page. */
export function recall(tab: number, path: string): TabView | null {
  const v = views.get(tab)
  return v && v.path === path ? v : null
}

export function remember(tab: number, path: string, patch: Omit<TabView, 'path'>) {
  views.set(tab, { ...recall(tab, path), ...patch, path })
}

/** Forgets the tabs that are no longer open. */
export function pruneTabViews(open: Iterable<number>) {
  const keep = new Set(open)
  for (const id of views.keys()) if (!keep.has(id)) views.delete(id)
}
