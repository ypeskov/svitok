import { describe, expect, it } from 'vitest'
import { ensureSyntaxTree } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorSelection, EditorState } from '@codemirror/state'
import { eolOf } from './eol'
import { buildLive, docComments } from './livePreview'
import { obsidianSyntax } from './obsidian/syntax'

const opt = { resolves: (t: string) => t === 'Note', openNote: () => {}, toggleTask: () => {} }

/** Renders `text` the way live preview shows it: hidden ranges removed,
 *  widgets as symbols. `cursor` is a position, or -1 for an unfocused editor. */
function shown(text: string, cursor = -1): string {
  let state = EditorState.create({ doc: text, extensions: [EditorState.lineSeparator.of(eolOf(text)), markdown({ base: markdownLanguage })] })
  if (cursor >= 0) state = state.update({ selection: EditorSelection.cursor(Math.min(cursor, state.doc.length)) }).state
  ensureSyntaxTree(state, state.doc.length, 5000)
  const set = buildLive(state, [{ from: 0, to: state.doc.length }], cursor >= 0, opt)
  const doc = state.doc.toString()
  let out = ''
  let pos = 0
  const it = set.iter()
  for (; it.value; it.next()) {
    const spec = it.value.spec as { widget?: { constructor: { name: string }; checked?: boolean } }
    if (it.from === it.to || it.value.spec.class) continue // line and mark decorations
    out += doc.slice(pos, it.from)
    const w = spec.widget
    if (w) out += w.constructor.name === 'Checkbox' ? (w.checked ? '☑' : '☐') : w.constructor.name === 'Bullet' ? '•' : '―'
    pos = Math.max(pos, it.to)
  }
  return out + doc.slice(pos)
}

describe('live preview', () => {
  it('hides inline markup that the cursor is not on', () => {
    expect(shown('# Title\n\nsome **bold**, *italic*, ~~gone~~ and `code` here')).toBe('Title\n\nsome bold, italic, gone and code here')
  })
  it('shows the markup of the element under the cursor only', () => {
    const text = 'a **bold** and *italic*'
    expect(shown(text, 5)).toBe('a **bold** and italic')
    expect(shown(text, 18)).toBe('a bold and *italic*')
    expect(shown('# Title\nnext', 3)).toBe('# Title\nnext')
    expect(shown('# Title\nnext', 9)).toBe('Title\nnext')
  })
  it('draws lists, tasks, quotes and rules', () => {
    expect(shown('- one\n* two\n1. three\n- [ ] todo\n- [x] done\n> quote\n\n---\n')).toBe('• one\n• two\n1. three\n☐ todo\n☑ done\nquote\n\n―\n')
  })
  it('shows the raw task while the cursor is on its marker', () => {
    expect(shown('- [ ] todo', 3)).toBe('- [ ] todo')
    expect(shown('- [ ] todo', 9)).toBe('☐ todo')
  })
  it('shortens links to their text', () => {
    expect(shown('see [docs](https://example.org/a) and [[Note]], [[Note#Part|the part]], [[Dir/Other]]')).toBe('see docs and Note, the part, Dir/Other')
    expect(shown('see [[Note|alias]] x', 8)).toBe('see [[Note|alias]] x')
  })
  it('leaves embeds, code and frontmatter as written', () => {
    expect(shown('![[Note]] and `[[Note]] **x**`')).toBe('![[Note]] and [[Note]] **x**')
    const fenced = '```\n**not bold** [[Note]]\n- [ ] not a task\n```\n'
    expect(shown(fenced)).toBe(fenced)
    const fm = '---\ntitle: **x**\ntags: [[a]]\n---\n**b**\n'
    expect(shown(fm)).toBe('---\ntitle: **x**\ntags: [[a]]\n---\nb\n')
  })
  it('never changes the document, whatever it contains', () => {
    for (const text of ['', '\n', '# \n', '**', '[[', '[[]]', '- [ ]', '- [x]\r\n- [ ] a\r\n', '>', '---', '[a](', '~~', '`', '![[x|', 'a\rb']) {
      expect(() => shown(text), JSON.stringify(text)).not.toThrow()
      expect(() => shown(text, 0), JSON.stringify(text)).not.toThrow()
      expect(() => shown(text, text.length), JSON.stringify(text)).not.toThrow()
    }
  })
})

describe('live preview of comments', () => {
  it('leaves comment text as written, markup and all', () => {
    expect(shown('a **b** %%**c** [[Note]] `d`%% e')).toBe('a b %%**c** [[Note]] `d`%% e')
    const block = '%%\n# Data\n- [ ] not a task\n- item\n> quote\n```\ncode\n```\n%%\n- [ ] task\n'
    expect(shown(block)).toBe('%%\n# Data\n- [ ] not a task\n- item\n> quote\n```\ncode\n```\n%%\n☐ task\n')
  })
  it('draws what follows a comment, on the same line too', () => {
    expect(shown('%%a\nb%% **c**')).toBe('%%a\nb%% c')
  })
  it('runs an unclosed comment to the end', () => {
    expect(shown('**a**\n%%\n**b**\n- [x] c')).toBe('a\n%%\n**b**\n- [x] c')
  })
  it('does not start a comment in code', () => {
    expect(shown('`%%` **b** %%')).toBe('%% b %%')
    expect(shown('```\n%%\n```\n**b**')).toBe('```\n%%\n```\nb')
  })
  it('finds the same comments as the reading view, in document positions', () => {
    const state = EditorState.create({ doc: 'x\r\n%%c%%\r\ny', extensions: [EditorState.lineSeparator.of('\r\n')] })
    const [c] = docComments(state.doc)
    expect(state.sliceDoc(c!.from, c!.to)).toBe('%%c%%')
  })
})

describe('live preview of tags', () => {
  const tagsOf = (text: string) => {
    const state = EditorState.create({ doc: text, extensions: [markdown({ base: markdownLanguage })] })
    ensureSyntaxTree(state, state.doc.length, 5000)
    const out: string[] = []
    const it = buildLive(state, [{ from: 0, to: state.doc.length }], false, opt).iter()
    for (; it.value; it.next()) {
      const spec = it.value.spec as { class?: string; attributes?: Record<string, string> }
      if (spec.class === 'cm-lp-tag') out.push(state.sliceDoc(it.from, it.to) + '=' + spec.attributes!['data-tag'])
    }
    return out
  }
  it('marks tags by the reading view rules', () => {
    expect(tagsOf('# Head #h1\ntext #a/b, a#no #1984 #тег')).toEqual(['#h1=h1', '#a/b=a/b', '#тег=тег'])
  })
  it('leaves tags in code, comments and frontmatter alone', () => {
    expect(tagsOf('---\ntags: [#x]\n---\n`#code` %%#hidden%%\n```\n#fence\n```\n#yes')).toEqual(['#yes=yes'])
  })
  it('changes nothing in the text', () => {
    expect(shown('a #tag b')).toBe('a #tag b')
  })
})

describe('live preview of highlights', () => {
  /** Like `shown`, with the editor's Obsidian grammar. */
  const view = (text: string, cursor = -1) => {
    let state = EditorState.create({ doc: text, extensions: [markdown({ base: markdownLanguage, extensions: obsidianSyntax })] })
    if (cursor >= 0) state = state.update({ selection: EditorSelection.cursor(cursor) }).state
    ensureSyntaxTree(state, state.doc.length, 5000)
    let out = ''
    let pos = 0
    const marks: string[] = []
    for (const it = buildLive(state, [{ from: 0, to: state.doc.length }], cursor >= 0, opt).iter(); it.value; it.next()) {
      if (it.value.spec.class === 'cm-lp-highlight') marks.push(state.sliceDoc(it.from, it.to))
      if (it.from === it.to || it.value.spec.class) continue
      out += text.slice(pos, it.from)
      pos = Math.max(pos, it.to)
    }
    return { text: out + text.slice(pos), marks }
  }
  it('hides the markers off the cursor and marks the text', () => {
    expect(view('a ==b c== d')).toEqual({ text: 'a b c d', marks: ['==b c=='] })
    expect(view('a ==b c== d', 4)).toEqual({ text: 'a ==b c== d', marks: ['==b c=='] })
  })
  it('nests with other markup and leaves code and comments alone', () => {
    expect(view('==**x**==').text).toBe('x')
    expect(view('`==x==` %%==y==%% a == b').text).toBe('==x== %%==y==%% a == b')
  })
})

