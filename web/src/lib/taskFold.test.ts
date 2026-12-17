import { describe, expect, it } from 'vitest'
import { renderMarkdown } from './markdown'
import { foldKey } from './taskFold'

function render(text: string, open: string[] = []): HTMLElement {
  const box = document.createElement('div')
  box.innerHTML = renderMarkdown(text, {
    resolve: () => null,
    noteHref: (p) => '/v/' + p,
    rawHref: (p) => '/api/raw?path=' + p,
    labels: { properties: 'Properties', embedded: 'Embedded:' },
    fold: { open: new Set(open), label: (n) => `Checked: ${n}` },
  })
  return box
}

/** The direct items of a list as text: "milk", "[x] cheese", "(hidden) [x] cheese", "> Checked: 2". */
function rows(list: Element): string[] {
  return [...list.children].map((li) => {
    if (li.classList.contains('task-fold')) {
      const b = li.querySelector('button')!
      return `${b.getAttribute('aria-expanded') === 'true' ? 'v' : '>'} ${b.textContent}`
    }
    const own = [...li.childNodes]
      .filter((n) => !(n instanceof Element && /^(UL|OL)$/.test(n.tagName)))
      .map((n) => n.textContent)
      .join('')
      .trim()
    const box = li.querySelector(':scope > input')
    return (li.classList.contains('task-folded') ? '(hidden) ' : '') + (box ? ((box as HTMLInputElement).checked ? '[x] ' : '[ ] ') : '') + own
  })
}
const lists = (box: Element) => [...box.querySelectorAll('ul,ol')].map(rows)

describe('folding of checked tasks', () => {
  it('puts the open items first, then the fold row, then the checked ones, hidden', () => {
    const box = render('- [ ] milk\n- [x] cheese\n- [ ] bread\n- [x] eggs\n')
    expect(lists(box)).toEqual([['[ ] milk', '[ ] bread', '> Checked: 2', '(hidden) [x] cheese', '(hidden) [x] eggs']])
  })

  it('shows the checked items of an expanded group, in the order of the file', () => {
    const box = render('- [ ] milk\n- [x] cheese\n- [ ] bread\n- [x] eggs\n', [foldKey('', 0)])
    expect(lists(box)).toEqual([['[ ] milk', '[ ] bread', 'v Checked: 2', '[x] cheese', '[x] eggs']])
  })

  it('keeps every checkbox on its own line of the text', () => {
    const box = render('- [ ] milk\n- [x] cheese\n- [ ] bread\n')
    const line = (name: string) => [...box.querySelectorAll('li')].find((li) => li.textContent!.includes(name))!.querySelector('input')!.dataset.line
    expect([line('milk'), line('cheese'), line('bread')]).toEqual(['0', '1', '2'])
  })

  it('a list with nothing checked has no fold row', () => {
    const box = render('# Buy\n\n- [ ] milk\n- [ ] bread\n\n- plain\n- items\n')
    expect(box.querySelector('.task-fold')).toBeNull()
    expect(lists(box)).toEqual([['[ ] milk', '[ ] bread', 'plain', 'items']])
  })

  it('a list with everything checked is its heading and the fold row', () => {
    const box = render('## Shop\n\n- [x] milk\n- [x] bread\n')
    expect(box.querySelector('h2')!.textContent).toBe('Shop')
    expect(lists(box)).toEqual([['> Checked: 2', '(hidden) [x] milk', '(hidden) [x] bread']])
  })

  it('nested items stay inside their parent and travel with it', () => {
    const box = render('- [x] bag\n\t- [ ] passport\n\t- plain note\n- [ ] car\n')
    const [outer, inner] = lists(box)
    expect(outer).toEqual(['[ ] car', '> Checked: 1', '(hidden) [x] bag'])
    expect(inner).toEqual(['[ ] passport', 'plain note'])
    const bag = box.querySelector('li.task-folded')!
    expect(bag.querySelector('ul')!.textContent).toContain('passport')
  })

  it('a nested list is folded on its own', () => {
    const box = render('- [ ] bag\n\t- [x] passport\n\t- [ ] tickets\n- [ ] car\n')
    const [outer, inner] = lists(box)
    expect(outer).toEqual(['[ ] bag', '[ ] car'])
    expect(inner).toEqual(['[ ] tickets', '> Checked: 1', '(hidden) [x] passport'])
  })

  it('a plain item between tasks separates two groups', () => {
    const box = render('- [x] a\n- [ ] b\n- note\n- [ ] c\n- [x] d\n', [foldKey('', 1)])
    expect(lists(box)).toEqual([['[ ] b', '> Checked: 1', '(hidden) [x] a', 'note', '[ ] c', 'v Checked: 1', '[x] d']])
  })

  it('each section under a heading is a group, expanded on its own', () => {
    const text = '## Lidl\n\n- [ ] milk\n- [x] salt\n\n## Market\n\n- [x] honey\n\n## Lidl\n\n- [x] again\n'
    const box = render(text, [foldKey('Market', 0), foldKey('Lidl', 1)])
    expect(lists(box)).toEqual([
      ['[ ] milk', '> Checked: 1', '(hidden) [x] salt'],
      ['v Checked: 1', '[x] honey'],
      ['v Checked: 1', '[x] again'],
    ])
  })

  it('a group keeps its key when a group before it gets its first checked item', () => {
    const open = [foldKey('Shop', 1)]
    const before = render('## Shop\n\n- [ ] a\n\ntext\n\n- [x] b\n', open)
    const after = render('## Shop\n\n- [x] a\n\ntext\n\n- [x] b\n', open)
    expect(lists(before)).toEqual([['[ ] a'], ['v Checked: 1', '[x] b']])
    expect(lists(after)).toEqual([['> Checked: 1', '(hidden) [x] a'], ['v Checked: 1', '[x] b']])
  })

  it('custom statuses count as checked', () => {
    const box = render('- [ ] a\n- [-] dropped\n- [?] unsure\n')
    expect(lists(box)).toEqual([['[ ] a', '> Checked: 2', '(hidden) [x] dropped', '(hidden) [x] unsure']])
  })

  it('the key and the label are text, not markup', () => {
    const box = document.createElement('div')
    box.innerHTML = renderMarkdown('## A "q" <b>\n\n- [x] a\n', {
      resolve: () => null,
      noteHref: (p) => p,
      rawHref: (p) => p,
      labels: { properties: '', embedded: '' },
      fold: { open: new Set(), label: () => '<img src=x onerror=1>' },
    })
    expect(box.querySelector('img')).toBeNull()
    const b = box.querySelector('button')!
    expect(b.textContent).toBe('<img src=x onerror=1>')
    expect(b.dataset.fold).toBe(foldKey(box.querySelector('h2')!.textContent!.trim(), 0))
  })

  it('without the option nothing is folded, as in an embedded note', () => {
    const html = renderMarkdown('- [ ] a\n- [x] b\n', { resolve: () => null, noteHref: (p) => p, rawHref: (p) => p, labels: { properties: '', embedded: '' } })
    expect(html).not.toContain('task-fold')
  })
})
