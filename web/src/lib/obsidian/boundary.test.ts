import { describe, expect, it } from 'vitest'

// The folder is meant to be liftable into a package: its modules may
// import each other and npm packages, nothing else of the application.
//
// The check is on the text of every module, and it errs on the strict
// side: anything that looks like a module specifier counts, also in a
// comment or a string, and a way of loading a module whose target cannot
// be read from the text (a computed `import()`, `import.meta.glob`) is
// refused outright.
const sources = import.meta.glob<string>('./**/*.{ts,tsx,js,mjs}', { query: '?raw', import: 'default', eager: true })
const modules = Object.keys(sources).filter((f) => !/\.test\.tsx?$/.test(f))

/** What a module's text asks to load, and what it does that hides it. */
function loads(source: string): { specs: string[]; hidden: string[] } {
  const specs: string[] = []
  const hidden: string[] = []
  // import ... from 'x' / export ... from 'x', over any number of lines
  for (const m of source.matchAll(/\bfrom\s*(['"])([^'"\n]*)\1/g)) specs.push(m[2]!)
  // import 'x'
  for (const m of source.matchAll(/\bimport\s*(['"])([^'"\n]*)\1/g)) specs.push(m[2]!)
  // import('x') and require('x'); anything else in the brackets is hidden
  for (const m of source.matchAll(/\b(import|require)\s*\(\s*([^)]*)\)/g)) {
    const arg = /^(['"])([^'"\n]*)\1\s*$/.exec(m[2]!)
    if (arg) specs.push(arg[2]!)
    else hidden.push(m[0])
  }
  for (const m of source.matchAll(/\bimport\s*\.\s*meta\s*\.\s*glob\b/g)) hidden.push(m[0])
  return { specs, hidden }
}

const NEIGHBOUR = /^\.\/[\w-]+$/
const PACKAGE = /^(@[\w-]+\/)?[\w-]+(\/[\w-]+(\.[\w-]+)*)*$/

describe('lib/obsidian keeps to itself', () => {
  it('has modules to check, all in the folder itself', () => {
    expect(modules.length).toBeGreaterThanOrEqual(3)
    for (const f of modules) expect(f, 'no subfolders: a neighbour is ./name').toMatch(/^\.\/[\w.-]+$/)
  })
  for (const file of modules) {
    it(`${file} imports only neighbours and packages`, () => {
      const { specs, hidden } = loads(sources[file]!)
      expect(hidden, `${file} loads something this test cannot read`).toEqual([])
      for (const spec of specs) {
        expect(spec, `${file} imports ${spec}`).toMatch(spec.startsWith('.') ? NEIGHBOUR : PACKAGE)
      }
    })
  }

  // The check itself: every way out of the folder must be seen.
  const verdict = (source: string) => {
    const { specs, hidden } = loads(source)
    return hidden.length === 0 && specs.every((s) => (s.startsWith('.') ? NEIGHBOUR : PACKAGE).test(s))
  }
  it('accepts neighbours and packages', () => {
    expect(verdict("import { a } from './tags'\nimport type { B } from '@lezer/markdown'\nimport c from 'markdown-it/lib/token.mjs'\nexport { d } from './comments'")).toBe(true)
    expect(verdict('const text = "nothing is imported here"')).toBe(true)
  })
  it.each([
    ["import { x } from '../links'", 'a plain import'],
    ["import {\n  parseWikilink,\n} from '../links'", 'an import over several lines'],
    ["export {\n  x,\n} from '../../store'", 'a re-export over several lines'],
    ["const a = 1; import { x } from '../links'", 'an import that is not at the start of a line'],
    ["import '../side-effect'", 'a bare import'],
    ["const m = await import('../links')", 'a dynamic import'],
    ['const m = await import(`../${name}`)', 'a computed dynamic import'],
    ["const m = require('../links')", 'require'],
    ["const all = import.meta.glob('../*.ts')", 'a glob'],
    ["import x from 'pkg/../../links'", 'a way up through a package name'],
    ["import x from './sub/inner'", 'a subfolder'],
    ["import x from '/src/store'", 'an absolute path'],
    ["import x from './tags.ts?raw'", 'a query'],
  ])('refuses %s (%s)', (source) => {
    expect(verdict(source)).toBe(false)
  })
})
