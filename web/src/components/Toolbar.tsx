import type { ReactNode } from 'react'
import { redo, undo } from '@codemirror/commands'
import type { EditorView } from '@codemirror/view'
import type { DocController } from '../doc'
import { toggleTask } from '../lib/checkbox'
import { insertCodeBlock, insertLink, insertRule, toggleLines, toggleWrap } from '../lib/format'
import { useStore } from '../store'
import { IconLink } from './Icons'

interface Props {
  view: EditorView | null
  ctrl: DocController
}

export function Toolbar({ view, ctrl }: Props) {
  const t = useStore((s) => s.t)
  const openSwitcher = useStore((s) => s.openSwitcher)
  const run = (fn: (v: EditorView) => unknown) => () => {
    if (view) fn(view)
  }

  /** Checks or unchecks the task under the cursor, with the same
   *  "checked items sink" rule as a click in the reading view. */
  const toggleCurrent = (v: EditorView) => {
    const line = v.state.doc.lineAt(v.state.selection.main.head).number - 1
    const r = toggleTask(v.state.sliceDoc(), line)
    if (!r) {
      toggleLines(v, 'task')
      return
    }
    ctrl.edit(r.text, true)
    const target = v.state.doc.line(Math.min(r.line + 1, v.state.doc.lines))
    v.dispatch({ selection: { anchor: target.to }, scrollIntoView: true })
    v.focus()
  }

  const B = (label: ReactNode, title: string, fn: (v: EditorView) => unknown, cls = '') => (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={!view}
      // Keep the selection and the on-screen keyboard: do not take focus.
      onMouseDown={(e) => e.preventDefault()}
      onClick={run(fn)}
      className={'icon-btn shrink-0 text-[0.95rem] ' + cls}
    >
      {label}
    </button>
  )
  const Sep = () => <span className="mx-1 h-5 w-px shrink-0 bg-line" />

  return (
    <div role="toolbar" aria-label="Formatting" className="flex items-center gap-0.5 overflow-x-auto border-b border-line bg-panel px-2 py-1 [scrollbar-width:none]">
      {B('B', t.tbBold, (v) => toggleWrap(v, '**'), 'font-bold')}
      {B('I', t.tbItalic, (v) => toggleWrap(v, '*'), 'italic font-serif')}
      {B('S', t.tbStrike, (v) => toggleWrap(v, '~~'), 'line-through')}
      {B('</>', t.tbCode, (v) => toggleWrap(v, '`'), 'font-mono text-xs')}
      <Sep />
      {B('H1', t.tbH1, (v) => toggleLines(v, 'h1'), 'font-semibold text-sm')}
      {B('H2', t.tbH2, (v) => toggleLines(v, 'h2'), 'font-semibold text-sm')}
      {B('H3', t.tbH3, (v) => toggleLines(v, 'h3'), 'font-semibold text-sm')}
      <Sep />
      {B('•', t.tbBullet, (v) => toggleLines(v, 'bullet'), 'text-xl')}
      {B('1.', t.tbNumber, (v) => toggleLines(v, 'number'), 'text-sm')}
      {B('☐', t.tbTask, (v) => toggleLines(v, 'task'))}
      {B('☑', t.tbToggle, toggleCurrent)}
      {B('❝', t.tbQuote, (v) => toggleLines(v, 'quote'))}
      <Sep />
      {B(<IconLink />, t.tbLink, insertLink)}
      {B('[[ ]]', t.tbWikilink, () => openSwitcher('link'), 'font-mono text-xs px-1')}
      {B('{ }', t.tbCodeBlock, insertCodeBlock, 'font-mono text-xs')}
      {B('—', t.tbRule, insertRule)}
      <Sep />
      {B('↶', t.tbUndo, undo, 'text-lg')}
      {B('↷', t.tbRedo, redo, 'text-lg')}
    </div>
  )
}
