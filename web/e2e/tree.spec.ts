import fs from 'node:fs'
import { expect, test } from '@playwright/test'
import { abs, login, sha, unique, writeExternal } from './helpers'

interface HashedEntry {
  path: string
  dir: boolean
  size: number
  hash?: string
}

// The listing with hashes against the real server and its real watcher:
// the unit tests of the handler use a stand-in for the watcher.
test('the tree listing carries the content hash of every note and follows changes', async ({ page }, info) => {
  await login(page)
  const rel = unique(info, 'hashed.md')
  writeExternal(rel, 'first\n')
  const list = async () => {
    const res = await page.request.get('/api/tree?hashes=1')
    expect(res.status()).toBe(200)
    return ((await res.json()) as { entries: HashedEntry[] }).entries
  }
  await expect.poll(async () => (await list()).find((e) => e.path === rel)?.hash, { timeout: 10_000 }).toBe(sha('first\n'))

  writeExternal(rel, 'second, longer\n')
  await expect.poll(async () => (await list()).find((e) => e.path === rel)?.hash, { timeout: 10_000 }).toBe(sha('second, longer\n'))

  // Every hash that is given is the hash of what is on disk.
  let checked = 0
  for (const e of await list()) {
    expect(e.path.split('/').some((part) => part.startsWith('.'))).toBe(false)
    if (e.dir || !e.hash) continue
    expect(e.hash, e.path).toBe(sha(fs.readFileSync(abs(e.path))))
    checked++
  }
  expect(checked).toBeGreaterThan(20)

  fs.rmSync(abs(rel))
  await expect.poll(async () => (await list()).some((e) => e.path === rel), { timeout: 10_000 }).toBe(false)
})
