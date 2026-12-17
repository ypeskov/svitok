import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { eolOf, indentOf } from './eol'

describe('eolOf', () => {
  it('detects uniform CRLF only', () => {
    expect(eolOf('a\r\nb\r\n')).toBe('\r\n')
    expect(eolOf('a\r\nb')).toBe('\r\n')
    expect(eolOf('a\nb\r\n')).toBe('\n')
    expect(eolOf('a\r\nb\n')).toBe('\n')
    expect(eolOf('no breaks')).toBe('\n')
    expect(eolOf('')).toBe('\n')
    expect(eolOf('\n')).toBe('\n')
  })

  it('lets the editor round-trip any file byte for byte', () => {
    const samples = [
      '', 'x', 'a\nb\n', 'a\nb', 'a\r\nb\r\n', 'a\r\nb', 'a\nb\r\nc\n', 'a\rb\nc', 'a\r\rb\r\n', '\r\n\r\n', '\n\n\n',
      '﻿with bom\r\n', 'tabs\tand  spaces \n', 'й̆ nfd\n', 'trailing spaces   \n\n',
    ]
    for (const text of samples) {
      const state = EditorState.create({ doc: text, extensions: [EditorState.lineSeparator.of(eolOf(text))] })
      expect(state.sliceDoc(), JSON.stringify(text)).toBe(text)
    }
  })
})

describe('indentOf', () => {
  it('follows the note', () => {
    expect(indentOf('- a\n\t- b\n')).toBe('\t')
    expect(indentOf('- a\n  - b\n')).toBe('  ')
    expect(indentOf('- a\n    - b\n')).toBe('    ')
    expect(indentOf('plain\n')).toBe('\t')
  })
})
