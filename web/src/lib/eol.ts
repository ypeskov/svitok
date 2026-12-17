/** The line separator an editor must use so that an untouched file is
 *  written back byte for byte.
 *
 *  "\r\n" only if every line break in the file is CRLF. Otherwise "\n", which
 *  keeps any stray "\r" as an ordinary character inside its line, so files
 *  with mixed endings also survive. */
export function eolOf(text: string): '\n' | '\r\n' {
  let crlf = 0
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
    if (i === 0 || text.charCodeAt(i - 1) !== 13) return '\n'
    crlf++
  }
  return crlf > 0 ? '\r\n' : '\n'
}

/** The indentation one Tab press should insert: what the note already uses. */
export function indentOf(text: string): string {
  if (/^\t+\S/m.test(text)) return '\t'
  const m = /^( {2,8})(?:[-*+]|\d+[.)]) /m.exec(text)
  if (m) return m[1]!.length % 4 === 0 ? '    ' : '  '
  return '\t'
}
