/** Live preview: the note is still edited as plain text, but markup that
 *  the cursor is not on is drawn as what it means. Only decorations: the
 *  document itself is never changed by anything here except a click on a
 *  checkbox, which goes through the same code as everywhere else. */
import { syntaxTree } from '@codemirror/language'
import { type EditorState, type Extension, type Range, type Text } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view'
import { commentRanges, inSpans, type Span } from './obsidian/comments'
import { tagsIn } from './obsidian/tags'

export interface LiveOptions {
  /** Is there a note behind this link target? Decides how it is drawn. */
  resolves(target: string): boolean
  /** A click on a link to a note. */
  openNote(target: string, heading: string): void
  /** A click on a checkbox; line is 0-based. */
  toggleTask(line: number): void
  /** A click on a #tag (the name without #). */
  openTag?(name: string): void
}

class Checkbox extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly line: number,
  ) {
    super()
  }
  eq(other: Checkbox) {
    return other.checked === this.checked && other.line === this.line
  }
  toDOM() {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.className = 'cm-lp-task'
    box.checked = this.checked
    box.dataset.line = String(this.line)
    return box
  }
  ignoreEvent() {
    return false
  }
}

class Bullet extends WidgetType {
  eq() {
    return true
  }
  toDOM() {
    const s = document.createElement('span')
    s.className = 'cm-lp-bullet'
    s.textContent = '•'
    return s
  }
}

class Rule extends WidgetType {
  eq() {
    return true
  }
  toDOM() {
    const s = document.createElement('span')
    s.className = 'cm-lp-hr'
    return s
  }
}

const hide = Decoration.replace({})
const bullet = Decoration.replace({ widget: new Bullet() })
const rule = Decoration.replace({ widget: new Rule() })
const WIKILINK = /(!?)\[\[([^[\]|#\n]*)(#[^[\]|\n]*)?(?:\\?\|([^[\]\n]*))?\]\]/g

/** The %%comments%% of a document, by the rules of the reading view. */
const commentCache = new WeakMap<Text, Span[]>()
export function docComments(doc: Text): Span[] {
  let spans = commentCache.get(doc)
  if (!spans) {
    spans = commentRanges(doc.toString())
    commentCache.set(doc, spans)
  }
  return spans
}

const commentMark = Decoration.mark({ class: 'cm-comment' })

/** Comments drawn dimmed, in both editor flavours. Nothing is hidden: the
 *  text is being edited. */
export const commentShade: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = this.build(view)
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged) this.decorations = this.build(u.view)
    }
    build(view: EditorView): DecorationSet {
      const out: Range<Decoration>[] = []
      const spans = docComments(view.state.doc)
      for (const s of spans) {
        if (s.to > s.from && view.visibleRanges.some((r) => r.from <= s.to && r.to >= s.from)) out.push(commentMark.range(s.from, s.to))
      }
      return Decoration.set(out)
    }
  },
  { decorations: (v) => v.decorations },
)

/** End of the YAML frontmatter (position after its closing line), or 0. */
function frontmatterEnd(state: EditorState): number {
  const doc = state.doc
  if (doc.lines < 2 || doc.line(1).text.trimEnd() !== '---') return 0
  for (let n = 2; n <= Math.min(doc.lines, 200); n++) {
    const t = doc.line(n).text.trimEnd()
    if (t === '---' || t === '...') return doc.line(n).to
  }
  return 0
}

/** Builds the decorations for the given ranges of the document.
 *  `focused`: with the editor out of focus nothing is being edited, so all
 *  markup is drawn. */
export function buildLive(state: EditorState, ranges: readonly { from: number; to: number }[], focused: boolean, opt: LiveOptions): DecorationSet {
  const out: Range<Decoration>[] = []
  const doc = state.doc
  const tree = syntaxTree(state)
  const sel = state.selection.ranges
  /** The cursor or a selection is on [from, to]. */
  const touched = (from: number, to: number) => focused && sel.some((r) => r.from <= to && r.to >= from)
  const lineTouched = (pos: number) => {
    const l = doc.lineAt(pos)
    return touched(l.from, l.to)
  }
  const fmEnd = frontmatterEnd(state)
  if (fmEnd > 0) {
    for (let n = 1; n <= doc.lineAt(fmEnd).number; n++) out.push(Decoration.line({ class: 'cm-lp-frontmatter' }).range(doc.line(n).from))
  }
  const code: { from: number; to: number }[] = []
  // Inside a comment nothing is drawn as what it means: it stays text.
  const comments = docComments(doc)

  for (const range of ranges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter: (node) => {
        if (node.to <= fmEnd) return false
        if (inSpans(comments, node.from)) return true
        const name = node.name
        switch (name) {
          case 'FencedCode':
          case 'CodeBlock': {
            code.push({ from: node.from, to: node.to })
            const first = doc.lineAt(node.from).number
            const last = doc.lineAt(node.to).number
            for (let n = first; n <= last; n++) out.push(Decoration.line({ class: 'cm-lp-codeblock' }).range(doc.line(n).from))
            return false
          }
          case 'InlineCode': {
            code.push({ from: node.from, to: node.to })
            out.push(Decoration.mark({ class: 'cm-lp-code' }).range(node.from, node.to))
            if (!touched(node.from, node.to)) {
              const n = node.node
              for (let c = n.firstChild; c; c = c.nextSibling) if (c.name === 'CodeMark' && c.to > c.from) out.push(hide.range(c.from, c.to))
            }
            return false
          }
          case 'HeaderMark': {
            const parent = node.node.parent
            if (parent && parent.name.startsWith('ATXHeading') && node.from === parent.from && !lineTouched(node.from)) {
              let end = node.to
              while (end < parent.to && doc.sliceString(end, end + 1) === ' ') end++
              if (end > node.from) out.push(hide.range(node.from, end))
            }
            return false
          }
          case 'Emphasis':
          case 'StrongEmphasis':
          case 'Strikethrough':
          case 'Highlight': {
            if (name === 'Highlight') out.push(Decoration.mark({ class: 'cm-lp-highlight' }).range(node.from, node.to))
            if (!touched(node.from, node.to)) {
              const n = node.node
              for (let c = n.firstChild; c; c = c.nextSibling) {
                if ((c.name === 'EmphasisMark' || c.name === 'StrikethroughMark' || c.name === 'HighlightMark') && c.to > c.from) out.push(hide.range(c.from, c.to))
              }
            }
            return true
          }
          case 'Link': {
            const n = node.node
            const marks = n.getChildren('LinkMark')
            const url = n.getChild('URL')
            // [text](url): four marks. Anything else (reference links) stays as written.
            if (marks.length === 4 && url && marks[1]!.to === marks[2]!.from) {
              const href = doc.sliceString(url.from, url.to)
              if (marks[1]!.from > marks[0]!.to) {
                out.push(Decoration.mark({ class: 'cm-lp-link', attributes: { 'data-href': href } }).range(marks[0]!.to, marks[1]!.from))
              }
              if (!touched(node.from, node.to)) {
                out.push(hide.range(marks[0]!.from, marks[0]!.to))
                out.push(hide.range(marks[1]!.from, node.to))
              }
            }
            return false
          }
          case 'QuoteMark': {
            const l = doc.lineAt(node.from)
            out.push(Decoration.line({ class: 'cm-lp-quote' }).range(l.from))
            if (!touched(l.from, l.to)) {
              let end = node.to
              if (doc.sliceString(end, end + 1) === ' ') end++
              out.push(hide.range(node.from, end))
            }
            return false
          }
          case 'HorizontalRule': {
            const l = doc.lineAt(node.from)
            if (!touched(l.from, l.to) && node.from === l.from && node.to === l.to && l.length > 0) out.push(rule.range(node.from, node.to))
            return false
          }
          case 'ListMark': {
            const text = doc.sliceString(node.from, node.to)
            if (!/^[-*+]$/.test(text)) return false // numbers stay as they are
            const item = node.node.parent
            const task = item?.getChild('Task')?.getChild('TaskMarker')
            if (task) {
              // "- [ ] text": the dash and the brackets become one checkbox.
              if (!touched(node.from, task.to)) {
                const checked = doc.sliceString(task.from + 1, task.from + 2) !== ' '
                out.push(Decoration.replace({ widget: new Checkbox(checked, doc.lineAt(node.from).number - 1) }).range(node.from, task.to))
                if (checked) out.push(Decoration.line({ class: 'cm-lp-done' }).range(doc.lineAt(node.from).from))
              }
            } else if (!touched(node.from, node.to)) {
              out.push(bullet.range(node.from, node.to))
            }
            return false
          }
        }
        return true
      },
    })

    // Wikilinks are not part of the Markdown grammar: find them by pattern,
    // line by line, outside code.
    for (let pos = range.from; pos <= range.to; ) {
      const line = doc.lineAt(pos)
      pos = line.to + 1
      if (line.to <= fmEnd || !line.text.includes('[[')) continue
      WIKILINK.lastIndex = 0
      for (let m = WIKILINK.exec(line.text); m; m = WIKILINK.exec(line.text)) {
        const from = line.from + m.index
        const to = from + m[0].length
        if (code.some((c) => from >= c.from && to <= c.to) || inSpans(comments, from)) continue
        const target = (m[2] ?? '').trim()
        const heading = (m[3] ?? '').slice(1).trim()
        if (target === '' && heading === '') continue
        const embed = m[1] === '!'
        const cls = 'cm-lp-wikilink' + (target === '' || opt.resolves(target) ? '' : ' cm-lp-unresolved')
        const inner = from + m[1]!.length + 2
        const attributes = { 'data-target': target, 'data-heading': heading }
        if (embed || touched(from, to)) {
          out.push(Decoration.mark({ class: cls, attributes }).range(inner, to - 2))
          continue
        }
        // Show the alias if there is one, the target otherwise.
        const alias = m[4]
        const shownFrom = alias !== undefined && alias.trim() !== '' ? to - 2 - alias.length : inner
        out.push(hide.range(from, shownFrom))
        out.push(Decoration.mark({ class: cls, attributes }).range(shownFrom, to - 2))
        out.push(hide.range(to - 2, to))
      }
    }

    // #tags, by the same rule as the reading view; drawn as tags even
    // under the cursor, since there is no markup to show.
    for (let pos = range.from; pos <= range.to; ) {
      const line = doc.lineAt(pos)
      pos = line.to + 1
      if (line.to <= fmEnd || !line.text.includes('#')) continue
      for (const t of tagsIn(line.text)) {
        const from = line.from + t.from
        const to = from + t.length
        if (code.some((c) => from >= c.from && to <= c.to) || inSpans(comments, from)) continue
        out.push(Decoration.mark({ class: 'cm-lp-tag', attributes: { 'data-tag': t.name } }).range(from, to))
      }
    }
  }
  return Decoration.set(out, true)
}

/** The extension: decorations, clicks on links and checkboxes, and the
 *  proportional font of a rendered note. */
export function livePreview(opt: LiveOptions): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      constructor(view: EditorView) {
        this.decorations = buildLive(view.state, view.visibleRanges, view.hasFocus, opt)
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.selectionSet || u.viewportChanged || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
          this.decorations = buildLive(u.state, u.view.visibleRanges, u.view.hasFocus, opt)
        }
      }
    },
    { decorations: (v) => v.decorations },
  )
  return [
    plugin,
    EditorView.editorAttributes.of({ class: 'cm-live' }),
    EditorView.domEventHandlers({
      mousedown(e, view) {
        if (e.button !== 0) return false
        const el = e.target as HTMLElement
        if (el instanceof HTMLInputElement && el.classList.contains('cm-lp-task')) {
          e.preventDefault()
          opt.toggleTask(Number(el.dataset.line))
          return true
        }
        const wiki = el.closest<HTMLElement>('.cm-lp-wikilink')
        // A link under the cursor is being edited: let the click place the cursor.
        if (wiki && !wiki.closest('.cm-activeLine') && !touchedByDom(view, wiki)) {
          e.preventDefault()
          opt.openNote(wiki.dataset.target ?? '', wiki.dataset.heading ?? '')
          return true
        }
        const tag = el.closest<HTMLElement>('.cm-lp-tag')
        if (tag && opt.openTag && !touchedByDom(view, tag)) {
          e.preventDefault()
          opt.openTag(tag.dataset.tag ?? '')
          return true
        }
        const link = el.closest<HTMLElement>('.cm-lp-link')
        if (link && !touchedByDom(view, link) && /^https?:\/\//i.test(link.dataset.href ?? '')) {
          e.preventDefault()
          window.open(link.dataset.href, '_blank', 'noopener,noreferrer')
          return true
        }
        return false
      },
    }),
  ]
}

/** The selection is on this element's text, i.e. its markup is visible. */
function touchedByDom(view: EditorView, el: HTMLElement): boolean {
  if (!view.hasFocus) return false
  try {
    const from = view.posAtDOM(el, 0)
    const to = view.posAtDOM(el, el.childNodes.length)
    return view.state.selection.ranges.some((r) => r.from <= to + 2 && r.to >= from - 2)
  } catch {
    return false
  }
}
