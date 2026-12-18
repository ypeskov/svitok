import { describe, expect, it } from 'vitest'
import { extractSection, renderMarkdown, splitFrontmatter, type RenderContext } from './markdown'

const files: Record<string, string> = { Note: 'Dir/Note.md', 'pic.png': 'Dir/pic.png', 'a b.md': 'Dir/a b.md' }
const ctx: RenderContext = {
  resolve: (t) => files[t] ?? null,
  noteHref: (p) => '/v/' + encodeURI(p),
  rawHref: (p) => '/api/raw?path=' + encodeURIComponent(p),
  labels: { embedded: 'Embedded' },
}
const html = (s: string) => renderMarkdown(s, ctx)
const dom = (s: string) => {
  const d = document.createElement('div')
  d.innerHTML = html(s)
  return d
}

describe('wikilinks', () => {
  it('renders resolved, unresolved, alias and heading forms', () => {
    const d = dom('[[Note]] [[Note#Part|shown]] [[Missing]] [[#Local]]')
    const a = [...d.querySelectorAll('a')]
    expect(a.map((x) => x.textContent)).toEqual(['Note', 'shown', 'Missing', 'Local'])
    expect(a[0]!.getAttribute('href')).toBe('/v/Dir/Note.md')
    expect(a[0]!.dataset.path).toBe('Dir/Note.md')
    expect(a[1]!.dataset.heading).toBe('Part')
    expect(a[2]!.className).toContain('unresolved')
    expect(a[2]!.dataset.create).toBe('Missing')
  })
  it('escapes link text and targets', () => {
    const d = dom('[[<img src=x onerror=alert(1)>]] [[Note|<b>x</b>]]')
    expect(d.querySelector('img')).toBeNull()
    expect(d.querySelector('b')).toBeNull()
    expect(d.textContent).toContain('<img src=x onerror=alert(1)>')
  })
  it('renders image embeds as images and note embeds as links', () => {
    const d = dom('![[pic.png|120]]\n\n![[Note]]')
    const img = d.querySelector('img')!
    expect(img.getAttribute('src')).toBe('/api/raw?path=Dir%2Fpic.png')
    expect(img.getAttribute('width')).toBe('120')
    expect(d.querySelector('a.embed')!.textContent).toContain('Note')
  })
  it('leaves wikilink syntax inside code alone', () => {
    expect(html('`[[Note]]`')).toContain('<code>[[Note]]</code>')
  })
  it('handles an alias inside a table cell', () => {
    const d = dom('| a |\n|---|\n| [[Note\\|alias]] |\n')
    expect(d.querySelector('td a')!.textContent).toBe('alias')
  })
})

describe('markdown links and images', () => {
  it('opens external links in a new tab without referrer', () => {
    const a = dom('[d](https://drive.google.com/file/d/1/view) and https://example.com').querySelectorAll('a')
    expect(a.length).toBe(2)
    for (const x of a) {
      expect(x.getAttribute('target')).toBe('_blank')
      expect(x.getAttribute('rel')).toContain('noopener')
    }
  })
  it('resolves relative links and images to vault files', () => {
    const d = dom('[n](a%20b.md#H) ![p](pic.png)')
    expect(d.querySelector('a')!.dataset.path).toBe('Dir/a b.md')
    expect(d.querySelector('a')!.dataset.heading).toBe('H')
    expect(d.querySelector('img')!.getAttribute('src')).toBe('/api/raw?path=Dir%2Fpic.png')
  })
  it('sizes images the way Obsidian writes it', () => {
    const d = dom('![[pic.png|100x145]] ![[pic.png|80]] ![[pic.png|caption]] ![a b|120](pic.png) ![c|60x40](pic.png) ![d|e](pic.png)')
    const img = [...d.querySelectorAll('img')]
    expect(img.map((x) => [x.getAttribute('alt'), x.getAttribute('width'), x.getAttribute('height')])).toEqual([
      ['pic.png', '100', '145'],
      ['pic.png', '80', null],
      ['pic.png', null, null],
      ['a b', '120', null],
      ['c', '60', '40'],
      ['d|e', null, null],
    ])
  })
  it('never loads remote images', () => {
    const d = dom('![cat](https://evil.example/c.png) <img src="//evil.example/x.gif"> <img src="http://e/x" srcset="http://e/y 2x">')
    expect(d.querySelector('img')).toBeNull()
    expect(d.querySelector('a.blocked-image')!.getAttribute('href')).toBe('https://evil.example/c.png')
  })
})

describe('sanitising', () => {
  const probes = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<a href="javascript:alert(1)">x</a>',
    '[x](javascript:alert(1))',
    '<iframe src="https://e"></iframe>',
    '<svg onload=alert(1)><script>alert(1)</script></svg>',
    '<form action="https://e"><input name=q><button>go</button></form>',
    '<div style="background:url(https://e/x)">x</div>',
    '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    '<input type="text" value="x"><input type=checkbox onclick=alert(1)>',
    '<details open ontoggle=alert(1)>x</details>',
    '<img id="root" name="body" src="/api/raw?path=x">',
    '<link rel=stylesheet href=https://e/x.css><meta http-equiv=refresh content="0;url=https://e">',
  ]
  it('removes everything executable or network-bound', () => {
    for (const p of probes) {
      const out = html(p)
      expect(out, p).not.toMatch(/<script|onerror|onload|onclick|ontoggle|href="javascript:|<iframe|<form|<button|style=|<svg|data:text|<link|<meta|type="text"|\bid=|\bname=/i)
    }
  })
  it('keeps harmless inline HTML', () => {
    expect(html('a<br>b <kbd>Ctrl</kbd> <mark>hi</mark>')).toMatch(/<br>.*<kbd>Ctrl<\/kbd>.*<mark>hi<\/mark>/s)
  })
})

describe('tasks, callouts, frontmatter', () => {
  it('renders checkboxes with their source line', () => {
    const d = dom('---\na: 1\n---\n\n- [ ] one\n- [x] two\n  - [ ] nested\n- plain\n')
    const boxes = [...d.querySelectorAll('input.task')] as HTMLInputElement[]
    expect(boxes.map((b) => [b.dataset.line, b.checked])).toEqual([['4', false], ['5', true], ['6', false]])
    expect(d.querySelectorAll('li.task-item').length).toBe(3)
    expect(d.querySelector('li.task-done')!.textContent).toContain('two')
    expect(d.textContent).not.toContain('[x]')
  })
  it('treats any status character as a done task', () => {
    const d = dom('- [-] dropped\n- [?] unsure\n- [ ] open\n- [[Note]] link\n- [ab] not\n')
    const boxes = [...d.querySelectorAll('input.task')] as HTMLInputElement[]
    expect(boxes.map((b) => [b.dataset.line, b.checked])).toEqual([['0', true], ['1', true], ['2', false]])
    expect([...d.querySelectorAll('li')].map((li) => (li as HTMLElement).dataset.task ?? '')).toEqual(['-', '?', '', '', ''])
    expect(d.textContent).not.toMatch(/\[-\]|\[\?\]/)
    expect(d.querySelector('li a.wikilink')).not.toBeNull()
  })
  it('does not show frontmatter, neither as a block nor as text', () => {
    const d = dom('---\ntitle:   "x"\ntags: [a, b]\n---\n# Head\n')
    expect(d.querySelector('details')).toBeNull()
    expect(d.querySelector('pre')).toBeNull()
    expect(d.textContent).not.toMatch(/title|"x"/)
    expect(d.querySelector('h1')!.textContent).toBe('Head')
    expect(d.querySelector('hr')).toBeNull()
  })
  it('does not treat a horizontal rule as frontmatter', () => {
    expect(splitFrontmatter('text\n---\nmore\n---\n').frontmatter).toBeNull()
    expect(splitFrontmatter('---\r\na: 1\r\n---\r\nbody').body).toBe('\n\n\nbody')
  })
  it('renders callouts', () => {
    const d = dom('> [!warning] Careful\n> text here\n\n> [!note]\n> body\n')
    const c = d.querySelectorAll('blockquote.callout')
    expect(c.length).toBe(2)
    expect(c[0]!.className).toContain('callout-warning')
    expect(c[0]!.querySelector('.callout-title')!.textContent).toBe('Careful')
    expect(c[0]!.textContent).toContain('text here')
    expect(c[1]!.querySelector('.callout-title')!.textContent).toBe('Note')
  })
})

describe('footnotes', () => {
  it('numbers references in order of use and lists the notes at the end', () => {
    const d = dom('One[^b] two[^a] again[^b].\n\n[^a]: Note A.\n[^b]: Note **B**.\n\nafter')
    const refs = [...d.querySelectorAll('sup.footnote-ref a')] as HTMLElement[]
    expect(refs.map((r) => [r.textContent, r.dataset.footnote, r.dataset.footnoteRef])).toEqual([
      ['1', '1', '1:0'],
      ['2', '2', '2:0'],
      ['1', '1', '1:1'],
    ])
    const items = [...d.querySelectorAll('section.footnotes li')] as HTMLElement[]
    expect(items.map((li) => [li.dataset.footnoteDef, li.textContent!.replace(/\s*↩︎/g, '').trim()])).toEqual([
      ['1', 'Note B.'],
      ['2', 'Note A.'],
    ])
    expect(items[0]!.querySelector('strong')!.textContent).toBe('B')
    // One way back per reference.
    expect([...items[0]!.querySelectorAll('a.footnote-backref')].map((a) => (a as HTMLElement).dataset.footnoteBack)).toEqual(['1:0', '1:1'])
    expect(d.textContent).toContain('after')
    expect(d.querySelector('section.footnotes')!.previousElementSibling!.matches('hr')).toBe(true)
  })
  it('renders inline footnotes', () => {
    const d = dom('Text^[an **inline** note] here.')
    expect(d.querySelector('sup.footnote-ref a')!.textContent).toBe('1')
    expect(d.querySelector('section.footnotes li strong')!.textContent).toBe('inline')
    expect(d.querySelector('p')!.textContent).toBe('Text1 here.')
  })
  it('keeps ids off and task lines right', () => {
    const out = html('- [ ] a[^1]\n\n[^1]: n\n\n- [x] b\n')
    expect(out).not.toMatch(/\bid=/)
    const d = dom('- [ ] a[^1]\n\n[^1]: n\n\n- [x] b\n')
    expect([...d.querySelectorAll('input.task')].map((b) => (b as HTMLElement).dataset.line)).toEqual(['0', '4'])
  })
  it('leaves a reference without a definition as text', () => {
    expect(dom('x[^nope]').textContent!.trim()).toBe('x[^nope]')
  })
})

describe('highlights', () => {
  it('renders ==text== as a mark, nested markup included', () => {
    const d = dom('a ==one== b ==~~**Фев 26**~~== c')
    const m = [...d.querySelectorAll('mark')]
    expect(m.map((x) => x.textContent)).toEqual(['one', 'Фев 26'])
    expect(m[1]!.querySelector('s strong')!.textContent).toBe('Фев 26')
  })
  it('takes the colour from an emoji right after the opening marks', () => {
    const d = dom('==🔴urgent== ==🟢fine== ==🙂plain==')
    const m = [...d.querySelectorAll('mark')]
    expect(m.map((x) => [x.className, x.textContent])).toEqual([
      ['hl-red', 'urgent'],
      ['hl-green', 'fine'],
      ['', '🙂plain'],
    ])
  })
  it('leaves code, lone and spaced markers alone', () => {
    const d = dom('`==x==` a == b, c==, x = = y\n\n```\n==no==\n```')
    expect(d.querySelectorAll('mark').length).toBe(0)
  })
})

describe('tags', () => {
  it('renders tags as links that carry the tag', () => {
    const d = dom('#start text #a/b and #тег, not a#b or #1984\n\n# Heading #inhead')
    const tags = [...d.querySelectorAll('a.tag')] as HTMLAnchorElement[]
    expect(tags.map((a) => [a.textContent, a.dataset.tag])).toEqual([
      ['#start', 'start'],
      ['#a/b', 'a/b'],
      ['#тег', 'тег'],
      ['#inhead', 'inhead'],
    ])
    expect(d.querySelector('h1')!.textContent).toBe('Heading #inhead')
    expect(d.textContent).toContain('a#b or #1984')
  })
  it('finds tags at the start of a list item, a quote and a table cell', () => {
    const d = dom('- #one\n\n> #two\n\n| a |\n|---|\n| #three |\n')
    expect([...d.querySelectorAll('a.tag')].map((a) => a.textContent)).toEqual(['#one', '#two', '#three'])
  })
  it('leaves code, links and URLs alone', () => {
    const d = dom('`#code` [see #inlink](https://e.org) https://e.org/#frag [[Note#Head]]\n\n```\n#fence\n```')
    expect(d.querySelectorAll('a.tag').length).toBe(0)
  })
  it('stops a tag at characters that HTML cares about', () => {
    const d = dom('#a<img src=x onerror=alert(1)> #b"c #d&amp;')
    expect([...d.querySelectorAll('a.tag')].map((a) => (a as HTMLElement).dataset.tag)).toEqual(['a', 'b', 'd'])
    expect(d.innerHTML).not.toMatch(/onerror/)
  })
  it('shows the tags property as tag links above the text', () => {
    const d = dom('---\ntitle: x\ntags: [one, two/three]\n---\ntext')
    const row = d.querySelector('p.note-tags')!
    expect([...row.querySelectorAll('a.tag')].map((a) => (a as HTMLElement).dataset.tag)).toEqual(['one', 'two/three'])
    expect(d.firstElementChild).toBe(row)
    expect(row.nextElementSibling!.textContent).toBe('text')
    const embedded = document.createElement('div')
    embedded.innerHTML = renderMarkdown('---\ntags: [one]\n---\ntext', { ...ctx, embedded: true })
    expect(embedded.querySelector('.note-tags')).toBeNull()
  })
})

describe('comments', () => {
  it('hides inline comments', () => {
    const d = dom('visible %%hidden%% text and **bold %%no%% bold**')
    expect(d.textContent!.trim()).toBe('visible  text and bold  bold')
    expect(d.querySelector('strong')!.textContent).toBe('bold  bold')
  })
  it('hides a block comment and everything in it', () => {
    const note =
      '# Menu\n\n- [ ] buy milk\n\n%%\n## Data\n```json\n{"a": 1}\n```\n- [ ] not a task\n- item [[Note]] ![[pic.png]]\n> [!note] no callout\n%%\n\n- [x] after\n'
    const d = dom(note)
    expect(d.textContent).not.toMatch(/Data|"a"|not a task|item|no callout|%%/)
    expect(d.querySelectorAll('pre, code, a, img, blockquote, h2').length).toBe(0)
    const boxes = [...d.querySelectorAll('input.task')] as HTMLInputElement[]
    // data-line still points at the source line of each task.
    expect(boxes.map((b) => [b.dataset.line, b.checked])).toEqual([['2', false], ['14', true]])
    expect(note.split('\n')[14]).toBe('- [x] after')
  })
  it('keeps the lines after a comment in the frontmatter-aware numbering', () => {
    const d = dom('---\na: 1\n---\n%%one\ntwo%%\n- [ ] t\n')
    expect((d.querySelector('input.task') as HTMLInputElement).dataset.line).toBe('5')
  })
  it('runs an unclosed comment to the end of the note', () => {
    const d = dom('shown\n\n%%\n# gone\n\n- [ ] gone too\n')
    expect(d.textContent!.trim()).toBe('shown')
    expect(dom('a %% b\n\nc').textContent!.trim()).toBe('a')
  })
  it('does not start a comment in inline code or a fence', () => {
    const d = dom('`50%%` off\n\n```\n%%\n```\n\nafter')
    expect(d.querySelector('p code')!.textContent).toBe('50%%')
    expect(d.querySelector('pre code')!.textContent).toBe('%%\n')
    expect(d.textContent).toContain('after')
  })
  it('renders text after the closing marker', () => {
    expect(dom('%%comment%% _italic_').querySelector('em')!.textContent).toBe('italic')
  })
  it('shows escaped markers literally', () => {
    expect(dom('100\\%\\% sure').textContent!.trim()).toBe('100%% sure')
  })
  it('leaves frontmatter alone', () => {
    // A %% in a property opens no comment: the text after it is shown.
    const d = dom('---\nx: "50%%"\ntags: [a]\n---\ntext')
    expect(d.querySelector('p:not(.note-tags)')!.textContent).toBe('text')
    expect(d.querySelector('a.tag')!.textContent).toBe('#a')
  })
  it('hides comments in an embedded section and finds no heading inside one', () => {
    const src = '# A\nkeep %%drop%%\n%%\n# B\n%%\n# C\nc'
    expect(extractSection(src, 'A', false)).toBe('# A\nkeep \n\n\n')
    expect(extractSection(src, 'B', false)).toBeNull()
  })
})

describe('foldable callouts', () => {
  it('folds with -, opens with +, and stays a quote without either', () => {
    const d = dom('> [!faq]- Folded?\n> Answer.\n\n> [!tip]+ Open\n> > [!note]- Inner\n> > deep\n\n> [!info] Plain\n> text')
    const folded = d.querySelector('details.callout-faq')!
    expect(folded.hasAttribute('open')).toBe(false)
    expect(folded.firstElementChild!.matches('summary.callout-title')).toBe(true)
    expect(folded.firstElementChild!.textContent).toBe('Folded?')
    expect(folded.textContent).toContain('Answer.')
    const open = d.querySelector('details.callout-tip')!
    expect(open.hasAttribute('open')).toBe(true)
    // The inner callout is its own <details>, and the outer one closes after it.
    const inner = open.querySelector('details.callout-note')!
    expect(inner.textContent).toContain('deep')
    expect(inner.parentElement).toBe(open)
    expect(d.querySelector('blockquote.callout-info .callout-title')!.textContent).toBe('Plain')
    expect(d.querySelector('blockquote.callout-info')!.parentElement).toBe(d)
  })
  it('keeps the line of a task inside a folded callout', () => {
    const d = dom('> [!todo]- Tasks\n> - [ ] one\n')
    expect((d.querySelector('details input.task') as HTMLInputElement).dataset.line).toBe('1')
  })
})

describe('embedded notes', () => {
  const note = '---\na: 1\n---\n# Top\nintro\n\n## Part\nfirst\n\n### Sub\ndeep\n\n```\n## not a heading\n```\n\n## Next\nlast para\nwith two lines ^blk1\n\nalone\n\n^blk2\n'
  it('extracts a heading section up to the next heading of the same level', () => {
    expect(extractSection(note, 'part', false)).toBe('## Part\nfirst\n\n### Sub\ndeep\n\n```\n## not a heading\n```\n')
    expect(extractSection(note, 'Sub', false)).toBe('### Sub\ndeep\n\n```\n## not a heading\n```\n')
    expect(extractSection(note, 'Next', false)).toContain('last para')
    expect(extractSection(note, 'Missing', false)).toBeNull()
    expect(extractSection(note, 'not a heading', false)).toBeNull()
  })
  it('extracts a block by its id', () => {
    expect(extractSection(note, 'blk1', true)).toBe('last para\nwith two lines')
    expect(extractSection(note, 'blk2', true)).toBe('alone')
    expect(extractSection(note, 'nope', true)).toBeNull()
  })
  it('gives the whole body without frontmatter when nothing is asked', () => {
    expect(extractSection(note, '', false)!.trim().startsWith('# Top')).toBe(true)
  })
  it('hides block ids in rendered text', () => {
    expect(html('A remark. ^note1\n\n- item ^id-2\n\n2^10 stays, ^start stays too.')).not.toMatch(/note1|id-2/)
    expect(html('2^10 stays, ^mid stays too.')).toContain('2^10 stays, ^mid stays too.')
  })
  it('renders embedded checkboxes as not clickable', () => {
    const d = document.createElement('div')
    d.innerHTML = renderMarkdown('---\nx: 1\n---\n- [x] done\n- [ ] todo\n', { ...ctx, embedded: true })
    const boxes = [...d.querySelectorAll('input')]
    expect(boxes.length).toBe(2)
    expect(boxes.every((b) => b.disabled && !b.classList.contains('task') && !b.dataset.line)).toBe(true)
    expect(d.querySelector('details.frontmatter')).toBeNull()
  })
})

describe('table columns', () => {
  const stock =
    '| Product | Amount | Bought | Note |\n|---|---|---|---|\n' +
    '| butter 82% from the corner shop | 162 g | 09.10 | fridge; opened on the 24th, about 240 g left by the owner\'s word; the old pack is finished |\n' +
    '| sprats | 1 pc | 09.10 | fridge |\n'
  const long = 'a remark that goes on for much longer than sixty characters, by a margin'
  const classes = (d: HTMLElement, sel: string) => [...d.querySelectorAll(sel)].map((c) => c.className)

  it('marks a column short only when every cell in it is short, header included', () => {
    const d = dom(stock)
    expect(classes(d, 'th')).toEqual(['col-title', 'col-short', 'col-short', 'col-long'])
    expect(classes(d, 'tbody tr:first-child td')).toEqual(['col-title', 'col-short', 'col-short', 'col-long'])
    // The short cell of a long column is long too: the class is the column's.
    expect(classes(d, 'tbody tr:last-child td')).toEqual(['col-title', 'col-short', 'col-short', 'col-long'])
  })
  it('lets a narrow page show a table that ends in a long column as cards', () => {
    const d = dom(stock)
    expect(d.querySelector('table')!.className).toBe('table-stack stack-2')
    // The header row is hidden there, so the cells between the title and
    // the long text say what they are.
    expect([...d.querySelectorAll('tbody tr:last-child td')].map((c) => c.getAttribute('data-label'))).toEqual([null, 'Amount', 'Bought', null])
    expect(d.querySelector('th[data-label]')).toBeNull()
  })
  it('has no title when the first column is short', () => {
    const d = dom(`| n | b | c |\n|---|---|---|\n| 1 | 2 | ${long} |\n`)
    expect(d.querySelector('table')!.className).toBe('table-stack stack-2')
    expect(classes(d, 'td')).toEqual(['col-short', 'col-short', 'col-long'])
    expect([...d.querySelectorAll('td')].map((c) => c.getAttribute('data-label'))).toEqual(['n', 'b', null])
  })
  it('does not stack when the long column is not the last, or nothing is left beside the title', () => {
    for (const t of [
      `| a | b | c |\n|---|---|---|\n| ${long} | 1 | 2 |\n`,
      `| a | b | c |\n|---|---|---|\n| 1 | ${long} | ${long} |\n`,
      `| a | b |\n|---|---|\n| 1 | ${long} |\n`,
      '| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n',
    ]) {
      const d = dom(t)
      expect(d.querySelector('table')!.className).toBe('')
      expect(d.querySelector('[data-label], .col-title')).toBeNull()
    }
  })
  it('counts the shown text, not the link syntax', () => {
    const d = dom('| a | b |\n|---|---|\n| [[Note\\|n]] | [site](https://example.com/a/very/long/address/that/is/not/shown) |\n')
    expect(classes(d, 'td')).toEqual(['col-short', 'col-short'])
  })
})
