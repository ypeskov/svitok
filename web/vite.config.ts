import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { pdfDecoders } from './tools/pdf-plugin.mjs'
import { serviceWorker } from './tools/sw-plugin.mjs'

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfDecoders(), serviceWorker()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, chunkSizeWarningLimit: 1200 },
  // fs.allow: a test reads internal/search/testdata, which is outside web/.
  server: { host: '127.0.0.1', port: 5173, proxy: { '/api': 'http://127.0.0.1:3000' }, fs: { allow: ['..'] } },
  test: { environment: 'jsdom', include: ['src/**/*.test.ts'] },
})
