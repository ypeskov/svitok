import { describe, expect, it } from 'vitest'
import type { Backlink, SearchHit } from '../api'
// The same file the server's search is tested against
// (internal/search/vectors_test.go): a small vault, queries, and the
// server's answers.
import raw from '../../../internal/search/testdata/vectors.json?raw'
import { backlinksLocal, searchLocal, type SearchFile } from './search'

interface Vectors {
  files: Record<string, string>
  searches: { query: string; hits: SearchHit[] }[]
  backlinks: { path: string; links: Backlink[] }[]
}

const v = JSON.parse(raw) as Vectors
const files: SearchFile[] = Object.entries(v.files).map(([path, content]) => ({ path, content, size: new TextEncoder().encode(content).length }))

describe('offline search gives the server\'s answers', () => {
  it('has something to compare', () => {
    expect(v.searches.length).toBeGreaterThan(10)
    expect(v.searches.some((s) => s.hits.length > 2)).toBe(true)
    expect(v.backlinks.some((b) => b.links.length > 2)).toBe(true)
  })
  for (const s of v.searches) {
    it(`search ${JSON.stringify(s.query)}`, () => {
      expect(searchLocal(files, s.query)).toEqual(s.hits)
    })
  }
  for (const b of v.backlinks) {
    it(`backlinks of ${b.path}`, () => {
      expect(backlinksLocal(files, b.path)).toEqual(b.links)
    })
  }
})

describe('offline search over an incomplete copy', () => {
  it('matches a file without text by name only', () => {
    const hits = searchLocal([{ path: 'a/needle.md', size: 10 }, { path: 'b.md', size: 10, content: 'needle\n' }], 'needle')
    expect(hits).toEqual([
      { path: 'a/needle.md', nameMatch: true, count: 0, snippets: [] },
      { path: 'b.md', nameMatch: false, count: 1, snippets: [{ line: 1, text: 'needle' }] },
    ])
  })
  it('does not search the text of a file over the size limit', () => {
    expect(searchLocal([{ path: 'big.md', size: (2 << 20) + 1, content: 'needle\n' }], 'needle')).toEqual([])
  })
  it('returns at most 60 files', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ path: `n${i}.md`, size: 2, content: 'q\n' }))
    expect(searchLocal(many, 'q')).toHaveLength(60)
  })
})
