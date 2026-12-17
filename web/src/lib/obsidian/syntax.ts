/** Obsidian additions to the editor's Markdown parser (CodeMirror's
 *  @lezer/markdown), so that the editor's syntax tree has them. */
import { tags } from '@lezer/highlight'
import type { MarkdownConfig } from '@lezer/markdown'

const Punctuation = /[\p{S}\p{P}]/u
const HighlightDelim = { resolve: 'Highlight', mark: 'HighlightMark' }

/** `==highlight==`: the same delimiter rules as `~~strikethrough~~`. */
export const Highlight: MarkdownConfig = {
  defineNodes: [
    { name: 'Highlight', style: { 'Highlight/...': tags.special(tags.content) } },
    { name: 'HighlightMark', style: tags.processingInstruction },
  ],
  parseInline: [
    {
      name: 'Highlight',
      parse(cx, next, pos) {
        if (next !== 61 || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) return -1
        const before = cx.slice(pos - 1, pos)
        const after = cx.slice(pos + 2, pos + 3)
        const sBefore = /\s|^$/.test(before)
        const sAfter = /\s|^$/.test(after)
        const pBefore = Punctuation.test(before)
        const pAfter = Punctuation.test(after)
        return cx.addDelimiter(HighlightDelim, pos, pos + 2, !sAfter && (!pAfter || sBefore || pBefore), !sBefore && (!pBefore || sAfter || pAfter))
      },
      after: 'Emphasis',
    },
  ],
}

/** Everything the editor adds to the Markdown grammar. */
export const obsidianSyntax = [Highlight]
