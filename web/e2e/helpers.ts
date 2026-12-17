import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { expect, type Page, type TestInfo } from '@playwright/test'
import { TOKEN, VAULT } from './env'

export const abs = (rel: string) => path.join(VAULT, rel)
export const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
export const disk = (rel: string) => fs.readFileSync(abs(rel), 'utf8')
export const exists = (rel: string) => fs.existsSync(abs(rel))

/** A file name unique to this test and browser project. */
export function unique(info: TestInfo, name: string): string {
  return `e2e/${info.project.name}-${info.testId.slice(0, 8)}-${name}`
}

/** Writes like the cron scripts on the server: temp file, then rename. */
export function writeExternal(rel: string, content: string | Buffer, mode?: number) {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
  const tmp = abs(rel) + '.tmp'
  fs.writeFileSync(tmp, content)
  if (mode !== undefined) fs.chmodSync(tmp, mode)
  fs.renameSync(tmp, abs(rel))
}

/** Writes like Obsidian Sync: truncate and rewrite the same inode. */
export function writeInPlace(rel: string, content: string) {
  fs.writeFileSync(abs(rel), content)
}

/** A grey PNG of the given size. */
export function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(body))
    return Buffer.concat([len, body, crc])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8 // bits per sample; colour type 0 (grey), no interlace
  const rows = Buffer.alloc(height * (width + 1), 0x80)
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0 // filter: none
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

export async function login(page: Page) {
  const res = await page.request.post('/api/login', { data: { token: TOKEN }, headers: { 'X-Requested-With': 'svitok' } })
  expect(res.status()).toBe(204)
}

export const href = (rel: string) => '/v/' + rel.split('/').map(encodeURIComponent).join('/')
export const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1000) < 768

export const status = (page: Page) => page.getByTestId('save-status')
export const editor = (page: Page) => page.locator('.cm-content').first()
export const preview = (page: Page) => page.getByTestId('preview').locator('.md')

export async function open(page: Page, rel: string, mode?: 'Edit' | 'Live' | 'Read' | 'Split') {
  await page.goto(href(rel))
  await expect(status(page)).toBeVisible()
  if (mode) await setMode(page, mode)
}

export async function setMode(page: Page, mode: 'Edit' | 'Live' | 'Read' | 'Split') {
  await page.getByRole('button', { name: mode, exact: true }).click()
}

/** Puts the cursor at the very end of the note and types. */
export async function typeAtEnd(page: Page, text: string) {
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(text)
}

export async function typeAtStart(page: Page, text: string) {
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type(text)
}

export async function expectSaved(page: Page, rel: string, content: string) {
  await expect.poll(() => disk(rel), { timeout: 10_000 }).toBe(content)
  await expect(status(page)).toHaveAttribute('data-state', 'saved')
}

export async function openSidebar(page: Page) {
  if (isPhone(page)) await page.getByTestId('menu-button').click()
}

/** Fails the test if the page throws, logs an error or opens a dialog. */
export function watchForTrouble(page: Page): string[] {
  const trouble: string[] = []
  page.on('pageerror', (e) => trouble.push('pageerror: ' + e.message))
  page.on('dialog', (d) => {
    trouble.push('dialog: ' + d.message())
    void d.dismiss()
  })
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) trouble.push('console: ' + m.text())
  })
  return trouble
}
