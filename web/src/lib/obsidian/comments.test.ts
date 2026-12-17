import { describe, expect, it } from 'vitest'
import { commentRanges, inSpans, stripComments } from './comments'
import shared from '../../../../internal/search/testdata/comments.json?raw'

const cut = (s: string) => commentRanges(s).map((r) => s.slice(r.from, r.to))

// The same cases as internal/search/comments_test.go: backlinks skip
// exactly the comments that the reading view hides.
describe('comment ranges', () => {
  const cases = JSON.parse(shared) as { name: string; text: string; comments: string[] }[]
  it('has cases', () => expect(cases.length).toBeGreaterThan(10))
  for (const c of cases) {
    it(c.name, () => expect(cut(c.text)).toEqual(c.comments))
  }
  it('starts where it is told to', () => {
    expect(cut('%%a%%')).toEqual(['%%a%%'])
    expect(commentRanges('%%a%% %%b%%', 5).length).toBe(1)
  })
})

describe('speed', () => {
  it('is linear on long lines of blanks', () => {
    const line = ' '.repeat(200_000)
    const text = `%%a%%\n${line}\n> ${line}\n${'\t'.repeat(100_000)}x\n%%b%%`
    const t0 = performance.now()
    expect(commentRanges(text).length).toBe(2)
    expect(performance.now() - t0).toBeLessThan(500)
  })
})

describe('stripComments', () => {
  it('keeps the line breaks of what it removes', () => {
    const t = 'a %%x%% b\n%%\none\ntwo\n%%\n- [ ] c'
    expect(stripComments(t)).toBe('a  b\n\n\n\n\n- [ ] c')
    expect(stripComments(t).split('\n').length).toBe(t.split('\n').length)
  })
  it('returns text without comments unchanged', () => {
    const t = 'no comments, 50% off'
    expect(stripComments(t)).toBe(t)
  })
})

describe('inSpans', () => {
  it('is half-open', () => {
    const s = [
      { from: 2, to: 4 },
      { from: 8, to: 9 },
    ]
    expect([1, 2, 3, 4, 7, 8, 9].map((p) => inSpans(s, p))).toEqual([false, true, true, false, false, true, false])
  })
})
