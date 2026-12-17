import { useEffect, useRef } from 'react'
import { Annotation, Compartment, EditorState, Text, Transaction } from '@codemirror/state'
import { EditorView, dropCursor, highlightSpecialChars, keymap, placeholder } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { search, searchKeymap } from '@codemirror/search'
import { tags } from '@lezer/highlight'
import type { DocController } from '../doc'
import { eolOf, indentOf } from '../lib/eol'
import { toggleTask } from '../lib/checkbox'
import { toggleWrap } from '../lib/format'
import { resolveLink } from '../lib/links'
import { commentShade, livePreview } from '../lib/livePreview'
import { obsidianSyntax } from '../lib/obsidian/syntax'
import { minimalChange } from '../lib/merge'
import { navigate } from '../route'
import { useStore } from '../store'

/** Marks changes that come from the document controller, not from typing. */
const External = Annotation.define<boolean>()

export const highlight = HighlightStyle.define([
  { tag: tags.heading1, fontWeight: '700', fontSize: '1.35em' },
  { tag: tags.heading2, fontWeight: '700', fontSize: '1.2em' },
  { tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6], fontWeight: '700' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.special(tags.content), background: 'var(--mark)' },
  { tag: [tags.link, tags.url], color: 'var(--accent)' },
  { tag: tags.monospace, background: 'var(--code-bg)', borderRadius: '3px' },
  { tag: tags.quote, color: 'var(--muted)' },
  { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator], color: 'var(--muted)' },
  { tag: tags.list, color: 'var(--accent)' },
])

/** Extensions shared by the note editor and the conflict editor. */
export function baseExtensions(text: string, readOnly: boolean) {
  return [
    // The separator is fixed per file, so that what is written back has the
    // same line endings byte for byte (see lib/eol.ts).
    EditorState.lineSeparator.of(eolOf(text)),
    EditorView.clipboardInputFilter.of((pasted, state) => pasted.replace(/\r\n?|\n/g, state.lineBreak)),
    history(),
    dropCursor(),
    highlightSpecialChars(),
    EditorView.lineWrapping,
    EditorState.tabSize.of(4),
    indentUnit.of(indentOf(text)),
    markdown({ base: markdownLanguage, extensions: obsidianSyntax }),
    syntaxHighlighting(highlight),
    commentShade,
    search({ top: true }),
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({ spellcheck: 'true', autocapitalize: 'sentences', autocorrect: 'on', 'aria-label': 'Note text' }),
  ]
}

interface Props {
  ctrl: DocController
  readOnly: boolean
  /** Draw markup the cursor is not on as what it means. */
  live: boolean
  /** Gives the parent access to the view, for the toolbar. */
  onView(view: EditorView | null): void
}

export function Editor({ ctrl, readOnly, live, onView }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const liveSlot = useRef(new Compartment())
  const liveNow = useRef(live)
  liveNow.current = live

  // What live preview needs from the application.
  const liveExtension = () => {
    const path = ctrl.getState().path
    return livePreview({
      resolves: (target) => resolveLink(useStore.getState().links, target, path) !== null,
      openNote: (target, heading) => {
        const to = resolveLink(useStore.getState().links, target, path)
        if (to) void navigate(to, { heading })
      },
      toggleTask: (line) => {
        const r = toggleTask(ctrl.getState().text, line)
        if (r) ctrl.edit(r.text, true)
      },
      openTag: (name) => useStore.getState().searchFor('#' + name),
    })
  }

  // Switching live preview on or off keeps the editor, its cursor and undo history.
  useEffect(() => {
    viewRef.current?.dispatch({ effects: liveSlot.current.reconfigure(live ? liveExtension() : []) })
  }, [live])
  const t = useStore((s) => s.t)
  const placeholderText = t.editorPlaceholder

  useEffect(() => {
    let sep = eolOf(ctrl.getState().text)
    let rev = ctrl.getState().externalRev
    let locked = false

    const makeState = (text: string) => {
      const state = EditorState.create({
        doc: text,
        extensions: [
          ...baseExtensions(text, readOnly || locked),
          liveSlot.current.of(liveNow.current ? liveExtension() : []),
          placeholder(placeholderText),
          keymap.of([
            { key: 'Mod-s', preventDefault: true, run: () => (void ctrl.save(), true) },
            { key: 'Mod-b', run: (v) => toggleWrap(v, '**') },
            { key: 'Mod-i', run: (v) => toggleWrap(v, '*') },
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
            indentWithTab,
          ]),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged || u.transactions.some((tr) => tr.annotation(External))) return
            ctrl.edit(u.state.sliceDoc())
          }),
        ],
      })
      // The whole design rests on this: an untouched file must come back
      // out of the editor exactly as it went in. If it ever does not, the
      // editor refuses to edit rather than rewrite the file.
      if (!locked && state.sliceDoc() !== text) {
        locked = true
        useStore.getState().toast(useStore.getState().t.unstableWarning, 'error')
        return makeState(text)
      }
      return state
    }

    const view = new EditorView({ parent: host.current!, state: makeState(ctrl.getState().text) })
    viewRef.current = view
    onView(view)

    const unsubscribe = ctrl.subscribe(() => {
      const s = ctrl.getState()
      if (s.externalRev === rev) return
      rev = s.externalRev
      if (view.state.sliceDoc() === s.text) return
      if (eolOf(s.text) !== sep) {
        sep = eolOf(s.text)
        view.setState(makeState(s.text))
        return
      }
      // Work in editor coordinates, where every line break is one character.
      const toDoc = (x: string) => (sep === '\n' ? x : x.replaceAll('\r\n', '\n'))
      const change = minimalChange(view.state.doc.toString(), toDoc(s.text))
      if (!change) return
      view.dispatch({
        changes: { from: change.from, to: change.to, insert: Text.of(change.insert.split('\n')) },
        // A change from disk is not something the user can undo; their own
        // click on a checkbox is.
        annotations: [External.of(true), Transaction.addToHistory.of(s.externalByUser)],
      })
    })

    return () => {
      unsubscribe()
      viewRef.current = null
      onView(null)
      view.destroy()
    }
  }, [ctrl, readOnly, onView, placeholderText])

  return <div ref={host} className="h-full min-h-0 overflow-hidden" />
}
