import { describe, expect, it } from 'vitest'
import { toggleTask } from './checkbox'

const t = (text: string, line: number, sink = true) => toggleTask(text, line, sink)?.text

describe('toggleTask', () => {
  it('toggles without moving when sinking is off', () => {
    expect(t('- [ ] a\n- [ ] b\n', 0, false)).toBe('- [x] a\n- [ ] b\n')
    expect(t('- [X] a\n', 0, false)).toBe('- [ ] a\n')
  })
  it('returns null for a line that is not a task', () => {
    expect(toggleTask('- plain\ntext\n', 0)).toBeNull()
    expect(toggleTask('- [ ] a\n', 5)).toBeNull()
  })
  it('moves a checked task to the bottom of its list', () => {
    const r = toggleTask('# Buy\n\n- [ ] milk\n- [ ] bread\n- [ ] eggs\n\nafter\n', 2)!
    expect(r.text).toBe('# Buy\n\n- [ ] bread\n- [ ] eggs\n- [x] milk\n\nafter\n')
    expect(r.line).toBe(4)
  })
  it('puts a newly checked task at the top of the checked ones', () => {
    expect(t('- [ ] a\n- [ ] b\n- [x] c\n', 0)).toBe('- [ ] b\n- [x] a\n- [x] c\n')
    expect(t('- [ ] a\n- [ ] b\n- [x] c\n- [x] d\n', 1)).toBe('- [ ] a\n- [x] b\n- [x] c\n- [x] d\n')
    expect(t('- [x] c\n- [ ] a\n', 1)).toBe('- [x] a\n- [x] c\n')
  })
  it('moves an unchecked task above the first checked sibling', () => {
    expect(t('- [ ] a\n- [x] b\n- [x] c\n', 2)).toBe('- [ ] a\n- [ ] c\n- [x] b\n')
    expect(t('- [x] a\n- [ ] b\n', 0)).toBe('- [ ] a\n- [ ] b\n')
  })
  it('carries nested lines along and stays inside its own level', () => {
    const src = '- [ ] parent\n\t- [ ] child 1\n\t- [ ] child 2\n- [ ] other\n'
    expect(t(src, 0)).toBe('- [ ] other\n- [x] parent\n\t- [ ] child 1\n\t- [ ] child 2\n')
    expect(t(src, 1)).toBe('- [ ] parent\n\t- [ ] child 2\n\t- [x] child 1\n- [ ] other\n')
  })
  it('does not cross a blank line or a paragraph', () => {
    expect(t('- [ ] a\n- [ ] b\n\n- [ ] c\n', 0)).toBe('- [ ] b\n- [x] a\n\n- [ ] c\n')
    expect(t('- [ ] a\ntext\n- [ ] c\n', 0)).toBe('- [x] a\ntext\n- [ ] c\n')
  })
  it('never reorders a numbered list', () => {
    expect(t('1. [ ] a\n2. [ ] b\n', 0)).toBe('1. [x] a\n2. [ ] b\n')
  })
  it('keeps CRLF and a missing final newline where they were', () => {
    expect(t('- [ ] a\r\n- [ ] b\r\n', 0)).toBe('- [ ] b\r\n- [x] a\r\n')
    expect(t('- [ ] a\n- [ ] b', 0)).toBe('- [ ] b\n- [x] a')
    expect(t('- [ ] a\n- [x] b', 1)).toBe('- [ ] a\n- [ ] b')
    expect(t('- [x] z\n- [x] a\n- [x] b', 2)).toBe('- [ ] b\n- [x] z\n- [x] a')
  })
  it('treats plain bullets as unchecked siblings', () => {
    expect(t('- [ ] a\n- plain\n* [ ] star\n', 0)).toBe('- plain\n* [ ] star\n- [x] a\n')
  })
  it('leaves every other byte alone', () => {
    const src = '---\ntitle:   x\n---\n\n-   [ ]  spaced\n- [ ] b\n\ttail\t\n'
    expect(t(src, 4)).toBe('---\ntitle:   x\n---\n\n- [ ] b\n\ttail\t\n-   [x]  spaced\n')
  })

  it('does not reorder a list that a comment opens or closes inside', () => {
    // The reading view hides comments: a task moved into one would vanish.
    expect(t('- [ ] a %%x\n- [x] data%%\n- [ ] c\n', 2)).toBe('- [ ] a %%x\n- [x] data%%\n- [x] c\n')
    expect(t('- [ ] a\n- [ ] b %%\n- [ ] data\n%%\n', 0)).toBe('- [x] a\n- [ ] b %%\n- [ ] data\n%%\n')
    const r = toggleTask('- [ ] a\n- [ ] b %%\n- [ ] data\n%%\n', 0)!
    expect(r.line).toBe(0)
  })
  it('still reorders next to a comment that is outside the list', () => {
    expect(t('%%\n- [ ] hidden\n%%\n- [ ] a\n- [ ] b\n', 3)).toBe('%%\n- [ ] hidden\n%%\n- [ ] b\n- [x] a\n')
    expect(t('- [ ] a %%note%%\n- [ ] b\n', 0)).toBe('- [ ] b\n- [x] a %%note%%\n')
  })
  it('unchecks a task with a custom status, and counts it as checked', () => {
    expect(t('- [-] dropped\n', 0)).toBe('- [ ] dropped\n')
    expect(t('- [ ] a\n- [?] b\n', 0)).toBe('- [x] a\n- [?] b\n')
    expect(t('- [?] b\n- [ ] a\n', 1)).toBe('- [x] a\n- [?] b\n')
  })
})
