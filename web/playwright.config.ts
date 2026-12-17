import { defineConfig, devices } from '@playwright/test'
import { BASE_URL, WORKERS, slot } from './e2e/env'

// The tests run in WORKERS parallel workers (E2E_WORKERS, default 4). Each
// worker has its own three servers and vaults (see e2e/env.ts); inside a
// worker the tests run one at a time, a spec file never splits across
// workers, and every test works on files it creates itself.
const servers = Array.from({ length: WORKERS }, (_, i) => {
  const { port, dir } = slot(i)
  const env = { E2E_PORT: String(port), E2E_DIR: dir }
  return [
    { command: 'node e2e/serve.mjs', url: `http://127.0.0.1:${port}`, env },
    { command: 'node e2e/serve.mjs password', url: `http://127.0.0.1:${port + 1}`, env },
    { command: 'node e2e/serve.mjs push', url: `http://127.0.0.1:${port + 2}`, env },
  ].map((s) => ({ ...s, reuseExistingServer: false, timeout: 30_000 }))
}).flat()

export default defineConfig({
  testDir: 'e2e',
  // E2E_RESULTS lets a second run beside this one keep its own folder.
  outputDir: process.env.E2E_RESULTS ?? 'e2e/.results',
  workers: WORKERS,
  fullyParallel: false,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: [['list']],
  // BASE_URL is the worker's own server: the config is loaded again in
  // every worker, after Playwright has set the worker's number.
  use: { baseURL: BASE_URL, locale: 'en-US', trace: 'retain-on-failure' },
  webServer: servers,
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
    // WebKit is the engine of iOS Safari. It needs system libraries
    // (`sudo npx playwright install-deps webkit`), hence opt-in.
    ...(process.env.E2E_WEBKIT ? [{ name: 'iphone', use: { ...devices['iPhone 14'] } }] : []),
  ],
})
