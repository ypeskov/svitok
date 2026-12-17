import { useEffect, useRef } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { defaultKeymap, historyKeymap } from '@codemirror/commands'
import { unifiedMergeView } from '@codemirror/merge'
import type { Conflict, DocController } from '../doc'
import { useStore } from '../store'
import { baseExtensions } from './Editor'

interface Props {
  ctrl: DocController
  conflict: Conflict
  busy: boolean
}

export function ConflictView({ ctrl, conflict, busy }: Props) {
  const t = useStore((s) => s.t)
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const theirs = conflict.kind === 'changed' ? conflict.theirs : null
  const merged = conflict.kind === 'changed' ? conflict.merged : null
  const keepLabel = t.chunkKeep
  const revertLabel = t.chunkRevert

  // The editor holds my text with the non-overlapping disk changes already
  // applied, compared against the disk version. It is rebuilt if the disk
  // moves again while the view is open.
  useEffect(() => {
    if (!theirs || merged === null || !host.current) return
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: merged,
        extensions: [
          ...baseExtensions(theirs.content, false),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          unifiedMergeView({
            original: theirs.content,
            highlightChanges: true,
            gutter: false,
            mergeControls: (type, action) => {
              const b = document.createElement('button')
              b.type = 'button'
              b.className = 'chunk-btn'
              b.textContent = type === 'accept' ? keepLabel : revertLabel
              b.onmousedown = action
              return b
            },
          }),
        ],
      }),
    })
    view.current = v
    return () => {
      view.current = null
      v.destroy()
    }
  }, [theirs, merged, keepLabel, revertLabel])

  if (conflict.kind === 'deleted') {
    return (
      <div className="mx-auto max-w-(--text-width) p-4" role="alert">
        <div className="rounded-lg border border-warn bg-warn-soft p-4">
          <h2 className="text-lg font-semibold">{t.deletedTitle}</h2>
          <p className="mt-1">{t.deletedText}</p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button className="btn btn-primary" disabled={busy} onClick={() => void ctrl.resolve('mine')}>
              {t.restoreMine}
            </button>
            <button className="btn" disabled={busy} onClick={() => void ctrl.resolve('disk')}>
              {t.discardMine}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col" role="alert">
      <div className="border-b border-warn bg-warn-soft px-4 py-3">
        <h2 className="font-semibold">{t.conflictTitle}</h2>
        <p className="mt-1 text-sm">{t.conflictText(conflict.conflicts)}</p>
        <p className="mt-1 text-sm text-muted">{t.conflictHint}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void ctrl.resolve('merged', view.current?.state.sliceDoc())}
          >
            {t.saveMerged}
          </button>
          <button className="btn" disabled={busy} onClick={() => void ctrl.resolve('mine')} title={t.keepMineHint}>
            {t.keepMine}
            <span className="hidden text-xs text-muted sm:inline">· {t.keepMineHint}</span>
          </button>
          <button className="btn" disabled={busy} onClick={() => void ctrl.resolve('disk')} title={t.takeDiskHint}>
            {t.takeDisk}
            <span className="hidden text-xs text-muted sm:inline">· {t.takeDiskHint}</span>
          </button>
        </div>
      </div>
      <div ref={host} className="min-h-0 flex-1 overflow-hidden" data-testid="conflict-editor" />
    </div>
  )
}
