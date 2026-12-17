import os from 'node:os'
import path from 'node:path'

// The tests run in parallel workers. Each worker gets a slot of its own:
// three servers on three ports of its own, each with its own vault, safety
// folder and state, so that no two workers ever share a file. Playwright
// numbers the workers that run at the same time 0..WORKERS-1
// (TEST_PARALLEL_INDEX); a worker restarted after a failure keeps the
// number, and with it the slot.

/** How many workers, and therefore slots, the run has. Set it with E2E_WORKERS, not --workers. */
export const WORKERS = Math.max(1, Number(process.env.E2E_WORKERS ?? 4))
/** The first port; slot i uses BASE_PORT + 3i .. BASE_PORT + 3i + 2. */
export const BASE_PORT = Number(process.env.E2E_PORT ?? 3210)
/** Must be on a real filesystem; /tmp is often tmpfs. Slot i > 0 adds `-w<i>`. */
export const BASE_DIR = process.env.E2E_DIR ?? path.join(os.homedir(), '.cache', 'svitok-e2e')

export function slot(i: number) {
  return { port: BASE_PORT + 3 * i, dir: i === 0 ? BASE_DIR : `${BASE_DIR}-w${i}` }
}

// Outside a worker (the runner itself, loading the config) this is slot 0.
const index = Number(process.env.TEST_PARALLEL_INDEX ?? 0)
if (index >= WORKERS) {
  throw new Error(`worker ${index} has no servers: E2E_WORKERS=${WORKERS}. Set the worker count with E2E_WORKERS, not --workers`)
}
const mine = slot(index)

export const PORT = mine.port
export const BASE_URL = `http://127.0.0.1:${PORT}`
export const TOKEN = 'e2e-token-0123456789abcdef-e2e'
export const DIR = mine.dir
export const VAULT = path.join(DIR, 'vault')
export const SAFETY = path.join(DIR, 'safety')

/** A third server with push on write enabled against a stand-in for rclone (see serve.mjs). */
export const PUSH_URL = `http://127.0.0.1:${PORT + 2}`
export const PUSH_DIR = DIR + '-push'
export const PUSH_VAULT = path.join(PUSH_DIR, 'vault')
/** The directory that plays the cloud, the stand-in's call log and its controls. */
export const REMOTE = path.join(PUSH_DIR, 'remote')
export const RCLONE_LOG = path.join(PUSH_DIR, 'rclone-calls.log')
export const RCLONE_CONTROL = path.join(PUSH_DIR, 'rclone-control')

/** A second server with password + TOTP sign-in (see serve.mjs). */
export const PASSWORD_URL = `http://127.0.0.1:${PORT + 1}`
export const PASSWORD = 'e2e test password'
export const TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'
