/** Folding of checked items in task lists, in the reading view only: the
 *  text of the note and the order of its lines are never changed here.
 *
 *  A group is a run of consecutive task items of one list (a plain item
 *  breaks the run; a nested list is a list of its own). Within a group the
 *  open items come first, then one row with the number of checked items,
 *  then the checked items, hidden unless the group is expanded. A nested
 *  list is inside its parent item and moves with it. */

export interface FoldOptions {
  /** Keys of the groups that are expanded; every other group is folded. */
  open: ReadonlySet<string>
  /** Text of the fold row for `n` checked items. */
  label(n: number): string
}

// Survives being written into an attribute, and no heading contains it.
const SEP = '\n'

/** The key of a group: the heading it is under and its number among the
 *  task groups under headings with that text. Groups without checked items
 *  are counted too, so ticking the first item of one does not renumber the
 *  groups after it. */
export function foldKey(heading: string, n: number): string {
  return heading + SEP + n
}

/** Rearranges the task lists under `root` in place. */
export function foldTasks(root: ParentNode, opts: FoldOptions): void {
  let heading = ''
  const seen = new Map<string, number>()
  // The lists are collected first: moving items does not disturb the walk.
  const groups: { key: string; items: Element[] }[] = []
  for (const el of root.querySelectorAll('h1,h2,h3,h4,h5,h6,ul,ol')) {
    if (/^H[1-6]$/.test(el.tagName)) {
      heading = (el.textContent ?? '').trim()
      continue
    }
    let run: Element[] = []
    const close = () => {
      if (run.length === 0) return
      const n = seen.get(heading) ?? 0
      seen.set(heading, n + 1)
      groups.push({ key: foldKey(heading, n), items: run })
      run = []
    }
    for (const li of el.children) {
      if (li.tagName === 'LI' && li.classList.contains('task-item')) run.push(li)
      else close()
    }
    close()
  }

  for (const g of groups) {
    const done = g.items.filter((li) => li.classList.contains('task-done'))
    if (done.length === 0) continue
    const open = opts.open.has(g.key)
    const doc = g.items[0]!.ownerDocument
    const row = doc.createElement('li')
    row.className = 'task-fold'
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = 'task-fold-toggle'
    button.setAttribute('data-fold', g.key)
    button.setAttribute('aria-expanded', open ? 'true' : 'false')
    button.textContent = opts.label(done.length)
    row.append(button)
    g.items[g.items.length - 1]!.after(row)
    let at: Element = row
    for (const li of done) {
      at.after(li)
      at = li
      if (!open) li.classList.add('task-folded')
    }
  }
}
