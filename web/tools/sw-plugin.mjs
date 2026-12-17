// Vite plugin: writes dist/sw.js from sw.template.js, the service worker
// with the list of files this build consists of. The list is the built
// scripts and styles plus everything in public/; the version is a hash of
// the template and the list, so the worker changes exactly when the
// frontend does.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function serviceWorker() {
  return {
    name: 'svitok-service-worker',
    apply: 'build',
    generateBundle(_, bundle) {
      const template = fs.readFileSync(path.join(root, 'sw.template.js'), 'utf8')
      const built = Object.values(bundle)
      const entry = built.find((f) => f.type === 'chunk' && f.isEntry)
      if (!entry) this.error('no entry script in the bundle')
      const files = [
        ...built.filter((f) => f.fileName !== 'index.html').map((f) => '/' + f.fileName),
        ...fs.readdirSync(path.join(root, 'public')).map((f) => '/' + f),
      ].sort()
      // The page itself is part of the version: the server derives its
      // build id from it, and a worker that kept an older copy of the page
      // would start the app as a stale client every time.
      const page = built.find((f) => f.fileName === 'index.html')
      const version = createHash('sha256')
        .update(template)
        .update(JSON.stringify(files))
        .update(page && page.type === 'asset' ? String(page.source) : '')
        .digest('hex')
        .slice(0, 16)
      const source = template
        .replace("'__VERSION__'", JSON.stringify(version))
        .replace('__FILES__', JSON.stringify(files))
        .replace("'__ENTRY__'", JSON.stringify('/' + entry.fileName))
      if (/__[A-Z]+__/.test(source.replace(/^\s*\/\/.*$/gm, ''))) this.error('sw.template.js: a placeholder was not filled in')
      this.emitFile({ type: 'asset', fileName: 'sw.js', source })
    },
  }
}
