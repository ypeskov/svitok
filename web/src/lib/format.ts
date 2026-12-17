/** Formatting commands for the toolbar and keyboard shortcuts. */
import { EditorSelection, type ChangeSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

/** Wraps the selection in markers, or removes them if already there. */
export function toggleWrap(view: EditorView, before: string, after = before): boolean {
  const { state } = view
  const tr = state.changeByRange((range) => {
    const text = state.sliceDoc(range.from, range.to)
    const outerB = state.sliceDoc(Math.max(0, range.from - before.length), range.from)
    const outerA = state.sliceDoc(range.to, range.to + after.length)
    if (outerB === before && outerA === after) {
      return {
        changes: [
          { from: range.from - before.length, to: range.from },
          { from: range.to, to: range.to + after.length },
        ],
        range: EditorSelection.range(range.from - before.length, range.to - before.length),
      }
    }
    if (text.length >= before.length + after.length && text.startsWith(before) && text.endsWith(after)) {
      return {
        changes: [
          { from: range.from, to: range.from + before.length },
          { from: range.to - after.length, to: range.to },
        ],
        range: EditorSelection.range(range.from, range.to - before.length - after.length),
      }
    }
    return {
      changes: [
        { from: range.from, insert: before },
        { from: range.to, insert: after },
      ],
      range: EditorSelection.range(range.from + before.length, range.to + before.length),
    }
  })
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'input.format' }))
  view.focus()
  return true
}

const PREFIX = /^([ \t]*)(#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/

export type LineKind = 'h1' | 'h2' | 'h3' | 'bullet' | 'number' | 'task' | 'quote'

function prefixFor(kind: LineKind, n: number): string {
  switch (kind) {
    case 'h1': return '# '
    case 'h2': return '## '
    case 'h3': return '### '
    case 'bullet': return '- '
    case 'number': return `${n}. `
    case 'task': return '- [ ] '
    case 'quote': return '> '
  }
}

function sameKind(kind: LineKind, existing: string): boolean {
  switch (kind) {
    case 'h1': return /^# /.test(existing)
    case 'h2': return /^## /.test(existing)
    case 'h3': return /^### /.test(existing)
    case 'bullet': return /^[-*+][ \t]+$/.test(existing)
    case 'number': return /^\d+[.)][ \t]+$/.test(existing)
    case 'task': return /\[[ xX]\]/.test(existing)
    case 'quote': return existing.startsWith('>')
  }
}

/** Turns the selected lines into headings, list items, tasks or quotes; a
 *  second press removes the marker again. Indentation is kept. */
export function toggleLines(view: EditorView, kind: LineKind): boolean {
  const { state } = view
  const lines = new Set<number>()
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number
    const b = state.doc.lineAt(r.to).number
    for (let n = a; n <= b; n++) lines.add(n)
  }
  const list = [...lines].sort((a, b) => a - b).map((n) => state.doc.line(n))
  const work = list.length > 1 ? list.filter((l) => l.text.trim() !== '') : list
  const parsed = work.map((l) => ({ line: l, m: PREFIX.exec(l.text)! }))
  const allSame = parsed.length > 0 && parsed.every((p) => sameKind(kind, p.m[2] ?? ''))
  const changes: ChangeSpec[] = parsed.map((p, i) => {
    const from = p.line.from + p.m[1]!.length
    return { from, to: from + (p.m[2]?.length ?? 0), insert: allSame ? '' : prefixFor(kind, i + 1) }
  })
  view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.format' })
  view.focus()
  return true
}

export function insertLink(view: EditorView): boolean {
  const { state } = view
  const r = state.selection.main
  const text = state.sliceDoc(r.from, r.to)
  if (/^https?:\/\/\S+$/.test(text)) {
    view.dispatch({
      changes: { from: r.from, to: r.to, insert: `[](${text})` },
      selection: { anchor: r.from + 1 },
      userEvent: 'input.format',
    })
  } else {
    view.dispatch({
      changes: { from: r.from, to: r.to, insert: `[${text}]()` },
      selection: { anchor: r.from + text.length + 3 },
      userEvent: 'input.format',
    })
  }
  view.focus()
  return true
}

/** Replaces the selection with text and puts the cursor after it. */
export function insertText(view: EditorView, text: string) {
  const r = view.state.selection.main
  view.dispatch({
    changes: { from: r.from, to: r.to, insert: text },
    selection: { anchor: r.from + text.length },
    scrollIntoView: true,
    userEvent: 'input.format',
  })
  view.focus()
}

export function insertCodeBlock(view: EditorView): boolean {
  const { state } = view
  const nl = state.lineBreak
  const r = state.selection.main
  const first = state.doc.lineAt(r.from)
  const last = state.doc.lineAt(r.to)
  const body = state.sliceDoc(first.from, last.to)
  const insert = '```' + nl + body + nl + '```'
  // Positions count a line break as one character whatever it is on disk.
  view.dispatch({
    changes: { from: first.from, to: last.to, insert },
    selection: { anchor: first.from + 3 },
    scrollIntoView: true,
    userEvent: 'input.format',
  })
  view.focus()
  return true
}

export function insertRule(view: EditorView): boolean {
  const { state } = view
  const nl = state.lineBreak
  const line = state.doc.lineAt(state.selection.main.head)
  const insert = (line.text.trim() === '' ? '' : nl) + nl + '---' + nl
  const added = (line.text.trim() === '' ? 0 : 1) + 1 + 3 + 1
  view.dispatch({
    changes: { from: line.to, insert },
    selection: { anchor: line.to + added },
    scrollIntoView: true,
    userEvent: 'input.format',
  })
  view.focus()
  return true
}
