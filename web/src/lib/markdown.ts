import MarkdownIt, { type Token } from 'markdown-it'
import mark from 'markdown-it-mark'
import footnote from 'markdown-it-footnote'
import DOMPurify from 'dompurify'
import { isImage, parseWikilink } from './links'
import { matchFrontmatter, stripComments } from './obsidian/comments'
import { frontmatterTags, tagAt } from './obsidian/tags'
import { foldTasks, type FoldOptions } from './taskFold'

/** What the renderer needs to know about the vault. */
export interface RenderContext {
  /** Resolves a link target written in the current note to a file path. */
  resolve(target: string): string | null
  /** Address of a note page. */
  noteHref(path: string): string
  /** Address of a file's bytes. */
  rawHref(path: string): string
  labels: { properties: string; embedded: string }
  /** The text is shown inside another note: its checkboxes are not clickable. */
  embedded?: boolean
  /** Fold the checked items of task lists (see taskFold.ts). */
  fold?: FoldOptions
}

const EXTERNAL = /^(https?:|mailto:|tel:)/i

let ctx: RenderContext | null = null

const md = new MarkdownIt({ html: true, linkify: true, breaks: true })
const esc = md.utils.escapeHtml

// [[target#heading|alias]] and ![[embed]]
md.inline.ruler.before('link', 'wikilink', (state, silent) => {
  const src = state.src
  let pos = state.pos
  const embed = src.charCodeAt(pos) === 0x21
  if (embed) pos++
  if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) return false
  const end = src.indexOf(']]', pos + 2)
  if (end < 0) return false
  const inner = src.slice(pos + 2, end)
  if (inner.trim() === '' || /[[\]\n]/.test(inner)) return false
  if (!silent) {
    const tok = state.push('wikilink', '', 0)
    tok.meta = { embed, link: parseWikilink(inner) }
  }
  state.pos = end + 2
  return true
})

md.renderer.rules.wikilink = (tokens, i) => {
  const { embed, link } = tokens[i]!.meta as { embed: boolean; link: ReturnType<typeof parseWikilink> }
  const path = ctx!.resolve(link.target)
  const shown = link.alias || [link.target, link.heading].filter(Boolean).join(' › ')
  if (embed && path && isImage(path)) {
    return `<img class="embed-img" src="${esc(ctx!.rawHref(path))}" alt="${esc(link.target)}"${sizeAttrs(link.alias)} loading="lazy">`
  }
  const cls = ['wikilink']
  if (!path) cls.push('unresolved')
  if (embed) cls.push('embed')
  const attrs = [
    `class="${cls.join(' ')}"`,
    `href="${esc(path ? ctx!.noteHref(path) : '#')}"`,
    path ? `data-path="${esc(path)}"` : `data-create="${esc(link.target)}"`,
  ]
  if (link.heading) attrs.push(`data-heading="${esc(link.heading)}"`)
  if (link.block) attrs.push('data-block="1"')
  const prefix = embed ? `<span class="embed-mark">${esc(ctx!.labels.embedded)}</span> ` : ''
  return `<a ${attrs.join(' ')}>${prefix}${esc(shown)}</a>`
}

// ==highlight==, and Obsidian's coloured form ==🔴text== (red, orange,
// yellow, green, blue, purple): the emoji gives the colour and is not shown.
md.use(mark)
const HIGHLIGHT_COLOURS: Record<string, string> = { '🔴': 'red', '🟠': 'orange', '🟡': 'yellow', '🟢': 'green', '🔵': 'blue', '🟣': 'purple' }
md.core.ruler.push('highlight_colour', (state) => {
  for (const block of state.tokens) {
    const kids = block.children
    if (block.type !== 'inline' || !kids) continue
    for (let i = 0; i < kids.length - 1; i++) {
      if (kids[i]!.type !== 'mark_open' || kids[i + 1]!.type !== 'text') continue
      const text = kids[i + 1]!
      const emoji = String.fromCodePoint(text.content.codePointAt(0) ?? 0)
      const colour = HIGHLIGHT_COLOURS[emoji]
      if (!colour) continue
      text.content = text.content.slice(emoji.length)
      kids[i]!.attrJoin('class', 'hl-' + colour)
    }
  }
})

// Footnotes: [^1] with "[^1]: text", and inline ^[text]. Numbered in the
// order of first use, as in Obsidian. The sanitiser removes ids (they
// could clobber the page's globals), so the links carry data attributes
// and Preview scrolls by them.
md.use(footnote)
type FootMeta = { id: number; subId?: number }
const footNo = (tokens: Token[], i: number) => (tokens[i]!.meta as FootMeta).id + 1
const footRef = (tokens: Token[], i: number) => `${footNo(tokens, i)}:${(tokens[i]!.meta as FootMeta).subId ?? 0}`
md.renderer.rules.footnote_ref = (tokens, i) =>
  `<sup class="footnote-ref"><a href="#" data-footnote="${footNo(tokens, i)}" data-footnote-ref="${footRef(tokens, i)}">${footNo(tokens, i)}</a></sup>`
md.renderer.rules.footnote_block_open = () => '<hr class="footnotes-sep">\n<section class="footnotes">\n<ol class="footnotes-list">\n'
md.renderer.rules.footnote_open = (tokens, i) => `<li class="footnote-item" data-footnote-def="${footNo(tokens, i)}">`
md.renderer.rules.footnote_anchor = (tokens, i) => ` <a href="#" class="footnote-backref" data-footnote-back="${footRef(tokens, i)}">\u21a9\uFE0E</a>`

// #tag and #nested/tag: a link that searches for the tag.
md.inline.ruler.after('wikilink', 'tag', (state, silent) => {
  if (state.linkLevel > 0) return false
  // A tag follows whitespace; at the start of the inline text, what came
  // before it (if anything) was a line break or block markup.
  const t = tagAt(state.pos === 0 ? ' ' + state.src : state.src, state.pos === 0 ? 1 : state.pos)
  if (!t) return false
  if (!silent) {
    const tok = state.push('tag', '', 0)
    tok.meta = { name: t.name }
  }
  state.pos += t.length
  return true
})

const tagLink = (name: string) => `<a class="tag" href="#" data-tag="${esc(name)}">#${esc(name)}</a>`
md.renderer.rules.tag = (tokens, i) => tagLink((tokens[i]!.meta as { name: string }).name)

/** `100` (width) or `100x145` (width x height), as Obsidian writes image
 *  sizes; anything else gives no attributes. */
function sizeAttrs(spec: string): string {
  const m = /^\s*(\d{1,5})(?:\s*x\s*(\d{1,5}))?\s*$/.exec(spec)
  if (!m) return ''
  return ` width="${m[1]}"` + (m[2] ? ` height="${m[2]}"` : '')
}

// ![alt](relative path) points at a file in the vault; ![alt|100](...) and
// ![alt|100x145](...) give its size.
const defaultImage = md.renderer.rules.image!
md.renderer.rules.image = (tokens, i, options, env, self) => {
  const tok = tokens[i]!
  const sized = /^(.*?)\|(\s*\d{1,5}(?:\s*x\s*\d{1,5})?\s*)$/.exec(tok.content)
  if (sized) {
    const size = /(\d+)(?:\s*x\s*(\d+))?/.exec(sized[2]!)!
    tok.attrSet('width', size[1]!)
    if (size[2]) tok.attrSet('height', size[2])
    tok.content = sized[1]!
    // The alt text is rendered from the children: cut the size off the last one.
    const last = tok.children?.[tok.children.length - 1]
    if (last?.type === 'text') last.content = last.content.replace(/\|[^|]*$/, '')
  }
  const src = String(tok.attrGet('src') ?? '')
  if (!EXTERNAL.test(src) && !src.startsWith('data:')) {
    let target = src
    try {
      target = decodeURIComponent(src)
    } catch {
      /* keep as written */
    }
    const path = ctx!.resolve(target)
    if (path) tok.attrSet('src', ctx!.rawHref(path))
  }
  tok.attrSet('loading', 'lazy')
  return defaultImage(tokens, i, options, env, self)
}

// [text](Note.md) written as an ordinary link to a vault file.
const defaultLinkOpen =
  md.renderer.rules.link_open ?? ((tokens, i, options, _env, self) => self.renderToken(tokens, i, options))
md.renderer.rules.link_open = (tokens, i, options, env, self) => {
  const tok = tokens[i]!
  const href = String(tok.attrGet('href') ?? '')
  if (href && !EXTERNAL.test(href) && !href.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    let target = href
    try {
      target = decodeURIComponent(href)
    } catch {
      /* keep as written */
    }
    const [file = '', heading = ''] = target.split('#')
    const path = ctx!.resolve(file)
    if (path) {
      tok.attrSet('href', ctx!.noteHref(path))
      tok.attrSet('data-path', path)
      tok.attrJoin('class', 'wikilink')
      if (heading) tok.attrSet('data-heading', heading)
    }
  }
  return defaultLinkOpen(tokens, i, options, env, self)
}

// Task lists and callouts: runs between block and inline parsing, so the
// markers can simply be cut out of the text before it is parsed.
md.core.ruler.after('block', 'obsidian_blocks', (state) => {
  const tokens = state.tokens
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    // Block ids ("text ^id") are anchors, not text.
    if (tok.type === 'inline') tok.content = tok.content.replace(/(^|[ \t])\^[A-Za-z0-9-]+[ \t]*$/, '')
    if (tok.type === 'inline' && tokens[i - 1]?.type === 'paragraph_open' && tokens[i - 2]?.type === 'list_item_open') {
      // Any one character in the brackets is a task; anything but a space
      // counts as done, as in Obsidian ("- [-] dropped", "- [?] unsure").
      const m = /^\[([^\]\[\n\r\t])\](?:[ \t]+|$)/.exec(tok.content)
      const li = tokens[i - 2]!
      if (m && li.map) {
        tok.content = tok.content.slice(m[0].length)
        li.meta = { task: true, done: m[1] !== ' ', line: li.map[0] }
        li.attrJoin('class', m[1] === ' ' ? 'task-item' : 'task-item task-done')
        if (!/[ xX]/.test(m[1]!)) li.attrSet('data-task', m[1]!)
      }
    }
    if (tok.type === 'inline' && tokens[i - 1]?.type === 'paragraph_open' && tokens[i - 2]?.type === 'blockquote_open') {
      const m = /^\[!([A-Za-z-]+)\]([+-]?)[ \t]*([^\n]*)(?:\n|$)/.exec(tok.content)
      if (m) {
        const kind = m[1]!.toLowerCase()
        const fold = m[2]
        tok.content = tok.content.slice(m[0].length)
        const quote = tokens[i - 2]!
        quote.attrJoin('class', `callout callout-${kind}`)
        const text = esc(m[3] || kind[0]!.toUpperCase() + kind.slice(1))
        const title = new state.Token('html_block', '', 0)
        title.content = `<div class="callout-title">${text}</div>\n`
        if (fold) {
          // Foldable: "-" starts folded, "+" open. The quote becomes <details>.
          quote.tag = 'details'
          if (fold === '+') quote.attrSet('open', '')
          for (let j = i; j < tokens.length; j++) {
            const t = tokens[j]!
            if (t.type === 'blockquote_close' && t.level === quote.level) {
              t.tag = 'details'
              break
            }
          }
          title.content = `<summary class="callout-title">${text}</summary>\n`
        }
        tokens.splice(i - 1, 0, title)
        i++
      }
    }
  }
})

md.renderer.rules.list_item_open = (tokens, i, options, _env, self) => {
  const tok = tokens[i]!
  const html = self.renderToken(tokens, i, options)
  const meta = tok.meta as { task?: boolean; done?: boolean; line?: number } | null
  if (!meta?.task) return html
  // Inside an embed the line number would refer to another file: no clicking.
  if (ctx!.embedded) return `${html}<input type="checkbox" class="task-static" disabled${meta.done ? ' checked' : ''}>`
  return `${html}<input type="checkbox" class="task" data-line="${meta.line}"${meta.done ? ' checked' : ''}>`
}

// --- sanitising --------------------------------------------------------------

DOMPurify.addHook('uponSanitizeElement', (node, data) => {
  if (data.tagName === 'input') {
    const el = node as Element
    if (el.getAttribute('type') !== 'checkbox') el.remove()
  }
})

// A table lays its columns out by their content, and the text of a note may
// break anywhere, so a wide column would squeeze "162 g" and its own header
// onto two lines. Columns are classed by their longest shown text instead:
// a short one never wraps. A table that ends in a long column (notes,
// remarks) with at least two columns before it can also be shown as cards
// on a narrow page: a first column that is not short is the card's title,
// the long cell goes under the others, and since the header row is hidden
// there, each cell in between carries its header as a label. The layout
// itself is in index.css (".md table").
const COL_SHORT = 16
const COL_LONG = 60
const STACK_MAX = 9
function classTableColumns(table: HTMLTableElement): void {
  const widest: number[] = []
  const rows = [...table.rows]
  for (const row of rows)
    [...row.cells].forEach((cell, i) => {
      widest[i] = Math.max(widest[i] ?? 0, (cell.textContent ?? '').trim().length)
    })
  const kind: string[] = widest.map((n) => (n <= COL_SHORT ? 'col-short' : n > COL_LONG ? 'col-long' : ''))
  const last = kind.length - 1
  const head = table.tHead?.rows.length === 1 ? table.tHead.rows[0]! : null
  const even = rows.every((row) => row.cells.length === kind.length && [...row.cells].every((c) => c.colSpan === 1 && c.rowSpan === 1))
  const titled = kind[0] === ''
  const between = last - (titled ? 1 : 0)
  const stack = head !== null && even && last >= 2 && kind.indexOf('col-long') === last && between >= 1 && between <= STACK_MAX
  if (stack && titled) kind[0] = 'col-title'
  for (const row of rows)
    [...row.cells].forEach((cell, i) => {
      if (kind[i]) cell.classList.add(kind[i]!)
      if (stack && row !== head && kind[i] !== 'col-title' && i !== last)
        cell.setAttribute('data-label', (head.cells[i]!.textContent ?? '').trim())
    })
  if (stack) table.classList.add('table-stack', `stack-${between}`)
}

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  const el = node as Element
  if (el.tagName === 'TABLE') classTableColumns(el as HTMLTableElement)
  if (el.tagName === 'A') {
    const href = el.getAttribute('href') ?? ''
    if (EXTERNAL.test(href)) {
      el.setAttribute('target', '_blank')
      el.setAttribute('rel', 'noopener noreferrer nofollow')
      el.classList.add('external')
    } else {
      el.removeAttribute('target')
    }
  }
  if (el.tagName === 'IMG' || el.tagName === 'SOURCE' || el.tagName === 'AUDIO' || el.tagName === 'VIDEO') {
    // Nothing in a note may make the browser contact another server.
    const src = el.getAttribute('src') ?? ''
    el.removeAttribute('srcset')
    if (src && !src.startsWith('/api/raw?') && !/^data:image\/(png|jpeg|gif|webp);/i.test(src)) {
      const a = el.ownerDocument.createElement('a')
      if (EXTERNAL.test(src)) {
        a.setAttribute('href', src)
        a.setAttribute('target', '_blank')
        a.setAttribute('rel', 'noopener noreferrer nofollow')
        a.className = 'external blocked-image'
      }
      a.textContent = el.getAttribute('alt') || src
      el.replaceWith(a)
    }
  }
})

const PURIFY = {
  FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'option', 'iframe', 'frame', 'object', 'embed', 'meta', 'link', 'base', 'svg', 'math'],
  FORBID_ATTR: ['style', 'srcset', 'action', 'formaction', 'ping', 'name', 'id', 'autofocus', 'contenteditable'],
  ADD_ATTR: ['target', 'loading'],
  ALLOW_DATA_ATTR: true,
}

/** Splits off YAML frontmatter. The body keeps blank lines in its place so
 *  that line numbers still refer to the original text. */
export function splitFrontmatter(text: string): { frontmatter: string | null; body: string } {
  const m = matchFrontmatter(text)
  if (!m) return { frontmatter: null, body: text }
  const lines = m[0].split('\n').length - 1
  return { frontmatter: m[1]!, body: '\n'.repeat(lines) + text.slice(m[0].length) }
}

/** Renders a note to HTML that is safe to insert into the page. */
export function renderMarkdown(text: string, context: RenderContext): string {
  ctx = context
  try {
    const { frontmatter, body } = splitFrontmatter(text)
    // %%comments%% are not shown at all; their line breaks stay, so that
    // the checkboxes after them still know their line.
    let html = md.render(stripComments(body, 0))
    if (frontmatter !== null && frontmatter.trim() !== '' && !context.embedded) {
      html =
        `<details class="frontmatter"><summary>${esc(context.labels.properties)}</summary><pre>${esc(frontmatter)}</pre></details>` +
        html
      // The tags property, as the same links as tags in the text.
      const tags = frontmatterTags(frontmatter)
      if (tags.length) html = `<p class="note-tags">${tags.map(tagLink).join(' ')}</p>` + html
    }
    if (!context.fold) return DOMPurify.sanitize(html, PURIFY)
    // The fold rows are added to the sanitised tree, which is then written
    // out once, as DOMPurify itself would have done.
    const tree = DOMPurify.sanitize(html, { ...PURIFY, RETURN_DOM_FRAGMENT: true })
    // DOMPurify gives no tree for input it could not parse: then the note
    // is shown without fold rows, sanitised as a string all the same.
    if (!tree) return DOMPurify.sanitize(html, PURIFY)
    foldTasks(tree, context.fold)
    const box = tree.ownerDocument.createElement('div')
    box.append(tree)
    return box.innerHTML
  } finally {
    ctx = null
  }
}

/** The part of a note that `![[Note#Heading]]` or `![[Note#^block]]` asks
 *  for; the whole note (without frontmatter) if nothing is asked. Returns
 *  null if the heading or block is not there. */
export function extractSection(text: string, heading: string, block: boolean): string | null {
  const body = stripComments(splitFrontmatter(text).body, 0)
  if (!heading) return body
  const lines = body.split('\n')
  if (block) {
    const marker = new RegExp('(^|\\s)\\^' + heading.replace(/[^A-Za-z0-9-]/g, '') + '\\s*$')
    const at = lines.findIndex((l) => marker.test(l.replace(/\r$/, '')))
    if (at < 0) return null
    // An id on a line of its own refers to the paragraph above it.
    let end = at
    if (lines[at]!.trim().startsWith('^')) {
      end = at - 1
      while (end >= 0 && lines[end]!.trim() === '') end--
      if (end < 0) return null
    }
    let start = end
    while (start > 0 && lines[start - 1]!.trim() !== '' && !/^#{1,6}\s/.test(lines[start - 1]!)) start--
    return lines
      .slice(start, end + 1)
      .join('\n')
      .replace(/(^|\s)\^[A-Za-z0-9-]+\s*$/, '')
  }
  const want = heading.trim().toLowerCase()
  let fence = false
  let from = -1
  let level = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    if (fence) continue
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line.replace(/\r$/, ''))
    if (!m) continue
    if (from < 0) {
      if (m[2]!.trim().toLowerCase() === want) {
        from = i
        level = m[1]!.length
      }
    } else if (m[1]!.length <= level) {
      return lines.slice(from, i).join('\n')
    }
  }
  return from < 0 ? null : lines.slice(from).join('\n')
}
