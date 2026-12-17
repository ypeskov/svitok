import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { PUSH_URL, PUSH_VAULT, RCLONE_CONTROL, RCLONE_LOG, REMOTE } from './env'
import { login, open, status, typeAtEnd, unique, watchForTrouble } from './helpers'

// Push on write, against tools/fake_rclone.py and a directory that plays
// the cloud (see serve.mjs). This shows what the server asks rclone to do
// and what the editor tells the user; it says nothing about the real rclone
// or Google Drive.
//
// These tests have a server and a vault of their own; every other spec runs
// against a server with the feature off, as before.

test.use({ baseURL: PUSH_URL })
test.beforeEach(async ({ page }) => login(page))

const abs = (rel: string) => path.join(PUSH_VAULT, rel)
const disk = (rel: string) => fs.readFileSync(abs(rel), 'utf8')
const exists = (rel: string) => fs.existsSync(abs(rel))
function writeExternal(rel: string, content: string) {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
  fs.writeFileSync(abs(rel) + '.tmp', content)
  fs.renameSync(abs(rel) + '.tmp', abs(rel))
}
async function expectSaved(page: Page, rel: string, content: string) {
  await expect.poll(() => disk(rel), { timeout: 10_000 }).toBe(content)
  await expect(status(page)).toHaveAttribute('data-state', 'saved')
}

const remotePath = (rel: string) => path.join(REMOTE, rel)
const remote = (rel: string) => fs.readFileSync(remotePath(rel))
const inRemote = (rel: string) => fs.existsSync(remotePath(rel))
const cloud = (page: Page) => page.getByTestId('push-status')

/** A note that is the same on the server and in the cloud. */
function synced(rel: string, content: string) {
  writeExternal(rel, content)
  fs.mkdirSync(path.dirname(remotePath(rel)), { recursive: true })
  fs.writeFileSync(remotePath(rel), content)
}

const calls = (rel: string) =>
  (fs.existsSync(RCLONE_LOG) ? fs.readFileSync(RCLONE_LOG, 'utf8') : '')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { op: string; target: string; result: string })
    .filter((c) => c.target === remotePath(rel))

test('a save reaches the cloud byte for byte, and the editor says when', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const rel = unique(info, 'push.md')
  const before = '---\ntags: [a,  b]\n---\r\n# Заголовок\n\n\ttab and trailing spaces   \n'
  synced(rel, before)
  await open(page, rel, 'Edit')
  await expect(cloud(page)).toHaveCount(0) // nothing is known about a note nobody saved

  await typeAtEnd(page, 'added')
  await expectSaved(page, rel, before + 'added')
  await expect(cloud(page)).toHaveAttribute('data-state', 'pending')
  expect(remote(rel).toString()).toBe(before) // the save did not wait for the upload
  await expect(cloud(page)).toHaveAttribute('data-state', 'done')
  expect(remote(rel).equals(fs.readFileSync(abs(rel)))).toBe(true)
  expect(calls(rel).filter((c) => c.op === 'rcat')).toHaveLength(1)

  // The answer survives a reload, and typing again withdraws it.
  await page.reload()
  await expect(cloud(page)).toHaveAttribute('data-state', 'done')
  await typeAtEnd(page, '!')
  await expectSaved(page, rel, before + 'added!')
  await expect.poll(() => remote(rel).toString(), { timeout: 10_000 }).toBe(before + 'added!')
  await expect(cloud(page)).toHaveAttribute('data-state', 'done')
  expect(trouble).toEqual([])
})

test('several quick saves make one upload', async ({ page }, info) => {
  const rel = unique(info, 'burst.md')
  synced(rel, 'start\n')
  await open(page, rel, 'Edit')
  for (const word of ['one', ' two', ' three']) {
    await typeAtEnd(page, word)
    await page.keyboard.press('ControlOrMeta+s')
    await expect.poll(() => disk(rel)).toContain(word.trim())
  }
  await expect(cloud(page)).toHaveAttribute('data-state', 'done')
  expect(remote(rel).toString()).toBe('start\none two three')
  expect(calls(rel).filter((c) => c.op === 'rcat')).toHaveLength(1)
})

test('an edit made elsewhere and already in the cloud is not overwritten', async ({ page }, info) => {
  const rel = unique(info, 'elsewhere.md')
  synced(rel, 'shared\n')
  fs.writeFileSync(remotePath(rel), 'shared\nedited on the Mac\n') // not yet brought to the server
  await open(page, rel, 'Edit')
  await typeAtEnd(page, 'edited in the web UI')
  await expectSaved(page, rel, 'shared\nedited in the web UI')
  await expect(cloud(page)).toHaveAttribute('data-state', 'deferred')
  expect(remote(rel).toString()).toBe('shared\nedited on the Mac\n')
  expect(calls(rel).filter((c) => c.op === 'rcat')).toHaveLength(0)
})

test('a failed upload is retried and is not a failed save', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const rel = unique(info, 'retry.md')
  synced(rel, 'start\n')
  await open(page, rel, 'Edit')
  fs.writeFileSync(path.join(RCLONE_CONTROL, 'fail-rcat'), '1')
  try {
    await typeAtEnd(page, 'x')
    await expectSaved(page, rel, 'start\nx')
    await expect(cloud(page)).toHaveAttribute('data-state', 'pending')
    await expect.poll(() => calls(rel).filter((c) => c.op === 'rcat' && c.result !== 'ok').length, { timeout: 10_000 }).toBe(1)
    expect(remote(rel).toString()).toBe('start\n')
    // The first retry comes 5 s later.
    await expect(cloud(page)).toHaveAttribute('data-state', 'done', { timeout: 15_000 })
    expect(remote(rel).toString()).toBe('start\nx')
  } finally {
    fs.rmSync(path.join(RCLONE_CONTROL, 'fail-rcat'), { force: true })
  }
  expect(trouble).toEqual([]) // no dialog, no error: a failed push is not a failed save
})

test('a note deleted right after its push does not stay in the cloud', async ({ page }, info) => {
  const rel = unique(info, 'gone.md')
  synced(rel, 'start\n')
  await open(page, rel, 'Edit')
  await typeAtEnd(page, 'x')
  await expectSaved(page, rel, 'start\nx')
  await expect(cloud(page)).toHaveAttribute('data-state', 'done')

  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect.poll(() => exists(rel)).toBe(false)
  await expect.poll(() => inRemote(rel), { timeout: 10_000 }).toBe(false)
  expect(calls(rel).filter((c) => c.op === 'deletefile')).toHaveLength(1)
})

test('deleting a note that was not pushed touches nothing in the cloud', async ({ page }, info) => {
  const rel = unique(info, 'untouched.md')
  synced(rel, 'start\n')
  await open(page, rel)
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect.poll(() => exists(rel)).toBe(false)
  await page.waitForTimeout(1500)
  expect(inRemote(rel)).toBe(true) // left to the periodic sync
  expect(calls(rel)).toEqual([])
})

test('a rename onto the same name leaves the cloud copy alone', async ({ page }, info) => {
  const rel = unique(info, 'same.md')
  synced(rel, 'start\n')
  await open(page, rel, 'Edit')
  await typeAtEnd(page, 'x')
  await expectSaved(page, rel, 'start\nx')
  await expect(cloud(page)).toHaveAttribute('data-state', 'done')
  const before = calls(rel).length

  const meta = await (await page.request.get('/api/file?meta=1&path=' + encodeURIComponent(rel))).json()
  const res = await page.request.post('/api/rename', {
    headers: { 'X-Requested-With': 'svitok' },
    data: { from: rel, to: rel, base: meta.version.hash },
  })
  expect(res.status()).toBe(200)
  await page.waitForTimeout(3000)
  expect(remote(rel).toString()).toBe('start\nx')
  expect(calls(rel).length).toBe(before)
})
