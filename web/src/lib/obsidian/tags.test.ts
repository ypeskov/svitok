import { describe, expect, it } from 'vitest'
import { frontmatterTags, tagAt, tagsIn } from './tags'

const names = (s: string) => tagsIn(s).map((t) => t.name)

describe('tags', () => {
  it('finds plain, nested, Cyrillic and emoji tags', () => {
    expect(names('#tag #a/b #онлайн_ветеринар #kebab-case #🍎fruit')).toEqual(['tag', 'a/b', 'онлайн_ветеринар', 'kebab-case', '🍎fruit'])
  })
  it('ends a tag at punctuation', () => {
    expect(names('(see #one), #two. #three: #four! #five» #six?')).toEqual(['one', 'two', 'three', 'four', 'five', 'six'])
  })
  it('needs whitespace or the line start before the #', () => {
    expect(names('a#b x/#c [[Note#Head]] https://e.org/#frag &#38;')).toEqual([])
    expect(names('#first')).toEqual(['first'])
  })
  it('is not a heading mark, a lone # or a number', () => {
    expect(names('# Heading ## x # #1984 #12/3')).toEqual([])
    expect(names('#y1984 #2E74B5')).toEqual(['y1984', '2E74B5'])
  })
  it('reports the length with the #', () => {
    expect(tagAt('x #ab c', 2)).toEqual({ name: 'ab', length: 3 })
    expect(tagAt('x #ab c', 0)).toBeNull()
  })
})

describe('frontmatter tags', () => {
  it('reads the usual forms', () => {
    expect(frontmatterTags('title: x\ntags: [a, "b c", #d, e/f]\nother: 1')).toEqual(['a', 'b c', 'd', 'e/f'])
    expect(frontmatterTags('tags:\n  - one\n  - "two"\nnext: 1\n  - not')).toEqual(['one', 'two'])
    expect(frontmatterTags('tags: one, two three')).toEqual(['one', 'two', 'three'])
    expect(frontmatterTags('tag: solo')).toEqual(['solo'])
  })
  it('ignores empty values, numbers and other keys', () => {
    expect(frontmatterTags('tags: []\nmytags: [x]\ntags_extra: y')).toEqual([])
    expect(frontmatterTags('tags: [1984, ok]')).toEqual(['ok'])
    expect(frontmatterTags('title: no tags')).toEqual([])
  })
})
