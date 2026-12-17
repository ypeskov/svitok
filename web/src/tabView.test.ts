import { describe, expect, it } from 'vitest'
import { pruneTabViews, recall, remember } from './tabView'

describe('where the user was in a tab', () => {
  it('is kept per tab, also for two tabs on the same note', () => {
    remember(1, 'a.md', { previewTop: 0 })
    remember(2, 'a.md', { editorPos: 900, anchor: 950, head: 950 })
    remember(2, 'a.md', { previewTop: 40 })
    expect(recall(1, 'a.md')).toEqual({ path: 'a.md', previewTop: 0 })
    expect(recall(2, 'a.md')).toEqual({ path: 'a.md', previewTop: 40, editorPos: 900, anchor: 950, head: 950 })
  })
  it('means nothing once the tab shows another page', () => {
    remember(3, 'a.md', { previewTop: 500 })
    expect(recall(3, 'b.md')).toBeNull()
    remember(3, 'b.md', { editorPos: 7 })
    expect(recall(3, 'b.md')).toEqual({ path: 'b.md', editorPos: 7 })
    expect(recall(3, 'a.md')).toBeNull()
  })
  it('is forgotten with the tab', () => {
    remember(4, 'a.md', { previewTop: 1 })
    remember(5, 'a.md', { previewTop: 2 })
    pruneTabViews([5])
    expect(recall(4, 'a.md')).toBeNull()
    expect(recall(5, 'a.md')).not.toBeNull()
  })
})
