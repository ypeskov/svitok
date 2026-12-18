// Vite plugin: puts the image decoders of pdf.js that are written in
// JavaScript into the build, as /pdfjs/<name>. pdf.js loads a decoder by
// that fixed name when a PDF holds a JBIG2 or JPEG 2000 picture; its
// WebAssembly decoders are not used, because the page's
// Content-Security-Policy does not allow WebAssembly (src/components/PdfView.tsx).
// The files come from the installed package: there is no copy of them in
// this repository.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const from = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../node_modules/pdfjs-dist/wasm')
export const DECODERS = ['jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js']
export const DECODER_DIR = '/pdfjs/'

export function pdfDecoders() {
  let building = false
  return {
    name: 'svitok-pdf-decoders',
    configResolved(config) {
      building = config.command === 'build'
    },
    buildStart() {
      if (!building) return // the development server answers below
      for (const name of DECODERS) {
        this.emitFile({ type: 'asset', fileName: DECODER_DIR.slice(1) + name, source: fs.readFileSync(path.join(from, name)) })
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = DECODERS.find((n) => req.url === DECODER_DIR + n)
        if (!name) return next()
        res.setHeader('Content-Type', 'text/javascript')
        fs.createReadStream(path.join(from, name)).pipe(res)
      })
    },
  }
}
