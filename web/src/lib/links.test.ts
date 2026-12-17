import { describe, expect, it } from 'vitest'
import { buildLinkIndex, parseWikilink, planLinkRepair, resolveLink, rewriteLinks, shortestLink } from './links'

const files = [
  'Setup.txt',
  'Dev Wiki/Setup.md',
  'Проекты/Дом/Setup.md',
  'Проекты/Дом/Ремонт.md',
  'Проекты/index.md',
  'Кухня/Блюда/Йогурт домашний.md'.normalize('NFD'),
  'Фото/photo.jpg',
  'Фото/photo.jpg.md',
  'A/B/Deep.md',
]
const idx = buildLinkIndex(files)

describe('parseWikilink', () => {
  it('splits target, heading, block and alias', () => {
    expect(parseWikilink('Note')).toEqual({ target: 'Note', heading: '', block: false, alias: '' })
    expect(parseWikilink('Note#Head|Shown')).toEqual({ target: 'Note', heading: 'Head', block: false, alias: 'Shown' })
    expect(parseWikilink('Dir/Note#^abc12')).toEqual({ target: 'Dir/Note', heading: 'abc12', block: true, alias: '' })
    expect(parseWikilink('#Local')).toEqual({ target: '', heading: 'Local', block: false, alias: '' })
    expect(parseWikilink('Note\\|In table')).toEqual({ target: 'Note', heading: '', block: false, alias: 'In table' })
  })
})

describe('resolveLink', () => {
  it('resolves a unique name from anywhere, ignoring case', () => {
    expect(resolveLink(idx, 'ремонт', 'A/B/Deep.md')).toBe('Проекты/Дом/Ремонт.md')
    expect(resolveLink(idx, 'Deep.md', 'Setup.txt')).toBe('A/B/Deep.md')
  })
  it('prefers the linking note\'s folder for an ambiguous name', () => {
    expect(resolveLink(idx, 'Setup', 'Проекты/Дом/Ремонт.md')).toBe('Проекты/Дом/Setup.md')
    expect(resolveLink(idx, 'Setup', 'A/B/Deep.md')).toBe('Dev Wiki/Setup.md')
  })
  it('resolves full and partial paths', () => {
    expect(resolveLink(idx, 'Проекты/Дом/Setup', 'A/B/Deep.md')).toBe('Проекты/Дом/Setup.md')
    expect(resolveLink(idx, 'Дом/Setup', 'A/B/Deep.md')).toBe('Проекты/Дом/Setup.md')
    expect(resolveLink(idx, 'B/Deep', 'Setup.txt')).toBe('A/B/Deep.md')
    expect(resolveLink(idx, 'X/Deep', 'Setup.txt')).toBeNull()
  })
  it('matches an NFC link to an NFD file name', () => {
    expect(resolveLink(idx, 'Йогурт домашний'.normalize('NFC'), 'Setup.txt')).toBe(files[5])
  })
  it('keeps attachments and notes apart', () => {
    expect(resolveLink(idx, 'photo.jpg', 'A/B/Deep.md')).toBe('Фото/photo.jpg')
    expect(resolveLink(idx, 'Setup.txt', 'A/B/Deep.md')).toBe('Setup.txt')
  })
  it('returns the source for an empty target and null for a missing one', () => {
    expect(resolveLink(idx, '', 'A/B/Deep.md')).toBe('A/B/Deep.md')
    expect(resolveLink(idx, 'Nope', 'A/B/Deep.md')).toBeNull()
  })
})

describe('shortestLink', () => {
  it('uses the bare name only when unique', () => {
    expect(shortestLink(idx, 'A/B/Deep.md')).toBe('Deep')
    expect(shortestLink(idx, 'Dev Wiki/Setup.md')).toBe('Dev Wiki/Setup')
    expect(resolveLink(idx, shortestLink(idx, 'Dev Wiki/Setup.md'), 'Проекты/Дом/Ремонт.md')).toBe('Dev Wiki/Setup.md')
  })
})

describe('rewriteLinks', () => {
  const map = (t: string) => (t === 'Old' ? 'New' : t === 'Dir/Old' ? 'Other/New' : null)
  it('changes only the target and keeps everything around it', () => {
    const src = 'a [[Old]] b [[Old#Head|shown]] ![[Old]] [[ Old ]] [[Dir/Old#^blk]] [[Older]] [[Keep]]\r\nlast line'
    const r = rewriteLinks(src, map)
    expect(r.text).toBe('a [[New]] b [[New#Head|shown]] ![[New]] [[New]] [[Other/New#^blk]] [[Older]] [[Keep]]\r\nlast line')
    expect(r.count).toBe(5)
  })
  it('leaves code alone', () => {
    const src = '`[[Old]]` and [[Old]]\n```\n[[Old]]\n```\n~~~md\n[[Old]]\n~~~\n[[Old]]'
    expect(rewriteLinks(src, map).text).toBe('`[[Old]]` and [[New]]\n```\n[[Old]]\n```\n~~~md\n[[Old]]\n~~~\n[[New]]')
  })
  it('returns the same text when nothing matches', () => {
    const src = '---\ntitle:  x\n---\n[[Other]]\ttab  \n'
    expect(rewriteLinks(src, map)).toEqual({ text: src, count: 0 })
  })
  it('handles an alias inside a table', () => {
    expect(rewriteLinks('| [[Old\\|x]] |', map).text).toBe('| [[New\\|x]] |')
  })
})

describe('planLinkRepair', () => {
  const plan = (before: string[], moved: [string, string][], notes: { path: string; targets: string[] }[]) => {
    const m = new Map(moved)
    const after = before.map((p) => m.get(p) ?? p)
    return Object.fromEntries([...planLinkRepair(notes, buildLinkIndex(before), buildLinkIndex(after), m)].map(([k, v]) => [k, Object.fromEntries(v)]))
  }
  it('rewrites links to a renamed note', () => {
    expect(plan(['A.md', 'Dir/B.md'], [['A.md', 'Renamed.md']], [{ path: 'Dir/B.md', targets: ['A', 'a', 'Missing'] }])).toEqual({
      'Dir/B.md': { A: 'Renamed', a: 'Renamed' },
    })
  })
  it('leaves bare-name links alone when a note only moves', () => {
    expect(plan(['A.md', 'B.md', 'Dir/x.md'], [['A.md', 'Dir/A.md']], [{ path: 'B.md', targets: ['A'] }])).toEqual({})
  })
  it('rewrites path links when a note or its folder moves', () => {
    const before = ['Proj/House/Plan.md', 'Proj/House/Setup.md', 'Dev/Setup.md', 'Index.md']
    const moved: [string, string][] = [
      ['Proj/House/Plan.md', 'Archive/Home/Plan.md'],
      ['Proj/House/Setup.md', 'Archive/Home/Setup.md'],
    ]
    expect(
      plan(before, moved, [
        { path: 'Index.md', targets: ['Proj/House/Plan', 'House/Setup', 'Dev/Setup', 'Plan'] },
        { path: 'Proj/House/Plan.md', targets: ['Setup'] },
      ]),
    ).toEqual({ 'Index.md': { 'Proj/House/Plan': 'Plan', 'House/Setup': 'Archive/Home/Setup' } })
  })
  it('keeps a link pointing at the same note when a move makes its name ambiguous', () => {
    // [[Setup]] in Notes/n.md meant Dev/Setup.md; Other/Setup.md moves next to n.md.
    const before = ['Dev/Setup.md', 'Other/Setup.md', 'Notes/n.md']
    const p = plan(before, [['Other/Setup.md', 'Notes/Setup.md']], [{ path: 'Notes/n.md', targets: ['Dev/Setup', 'Other/Setup'] }])
    expect(p).toEqual({ 'Notes/n.md': { 'Other/Setup': 'Notes/Setup' } })
  })
  it('handles the linking note itself moving', () => {
    const before = ['A/n.md', 'A/Setup.md', 'B/Setup.md']
    // n.md linked to its neighbour A/Setup by bare name; after moving to B the bare name would mean B/Setup.
    expect(plan(before, [['A/n.md', 'B/n.md']], [{ path: 'A/n.md', targets: ['Setup'] }])).toEqual({ 'B/n.md': { Setup: 'A/Setup' } })
  })
})
