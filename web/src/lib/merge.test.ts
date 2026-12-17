import { describe, expect, it } from 'vitest'
import { merge3, minimalChange, splitLines } from './merge'

describe('splitLines', () => {
  it('round-trips every kind of line ending', () => {
    for (const s of ['', 'a', 'a\n', 'a\r\nb\r\n', 'a\nb\r\nc', '\n\n', 'a\rb\n']) {
      expect(splitLines(s).join('')).toBe(s)
    }
    expect(splitLines('a\r\nb')).toEqual(['a\r\n', 'b'])
  })
})

describe('merge3', () => {
  const base = 'one\ntwo\nthree\nfour\nfive\n'
  it('merges edits to different lines', () => {
    const mine = 'ONE\ntwo\nthree\nfour\nfive\n'
    const theirs = 'one\ntwo\nthree\nfour\nfive\nsix\n'
    expect(merge3(mine, base, theirs)).toEqual({ clean: true, text: 'ONE\ntwo\nthree\nfour\nfive\nsix\n', conflicts: 0 })
  })
  it('reports a conflict and keeps mine when the same line changed', () => {
    const m = merge3('one\nMINE\nthree\nfour\nfive\n', base, 'one\nTHEIRS\nthree\nfour\nFIVE\n')
    expect(m.clean).toBe(false)
    expect(m.conflicts).toBe(1)
    expect(m.text).toBe('one\nMINE\nthree\nfour\nFIVE\n')
  })
  it('treats identical changes on both sides as no conflict', () => {
    expect(merge3('one\nX\nthree\nfour\nfive\n', base, 'one\nX\nthree\nfour\nfive\n').clean).toBe(true)
    const m = merge3('one\nX\nthree\nfour\nfive!\n', base, 'one\nX\nthree\nfour\nfive\n')
    expect(m).toEqual({ clean: true, text: 'one\nX\nthree\nfour\nfive!\n', conflicts: 0 })
  })
  it('handles trivial cases without diffing', () => {
    expect(merge3(base, base, 'x').text).toBe('x')
    expect(merge3('x', base, base).text).toBe('x')
  })
  it('preserves CRLF and a missing final newline', () => {
    const b = 'a\r\nb\r\nc\r\nd'
    const m = merge3('A\r\nb\r\nc\r\nd', b, 'a\r\nb\r\nc\r\nD')
    expect(m).toEqual({ clean: true, text: 'A\r\nb\r\nc\r\nD', conflicts: 0 })
  })
  it('conflicts when one side deletes what the other edited', () => {
    expect(merge3('one\ntwo!\nthree\nfour\nfive\n', base, 'one\nthree\nfour\nfive\n').clean).toBe(false)
  })
  it('conflicts when the other side is momentarily empty', () => {
    expect(merge3('one\ntwo!\nthree\nfour\nfive\n', base, '').clean).toBe(false)
  })
})

describe('minimalChange', () => {
  it('finds the changed middle', () => {
    expect(minimalChange('hello world', 'hello brave world')).toEqual({ from: 6, to: 6, insert: 'brave ' })
    expect(minimalChange('abc', 'abc')).toBeNull()
    expect(minimalChange('aaa', 'aa')).toEqual({ from: 2, to: 3, insert: '' })
    expect(minimalChange('', 'x')).toEqual({ from: 0, to: 0, insert: 'x' })
  })
})
