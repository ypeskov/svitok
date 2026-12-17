import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { abs, href, login, open, png, preview, unique, watchForTrouble, writeExternal } from './helpers'

// A picture in a note is a file of its own. Another program can replace
// it while the note stays as it was; the page has to show the new picture
// without being reloaded.

test.beforeEach(async ({ page }) => login(page))

/** The width of the picture the page shows right now; 0 while it loads. */
const shownWidth = (img: Locator) => img.evaluate((el: HTMLImageElement) => (el.complete ? el.naturalWidth : 0))

/** Marks the page, to tell later that it was not loaded again. */
const mark = (page: Page) => page.evaluate(() => void ((window as unknown as { sameLoad: boolean }).sameLoad = true))
const marked = (page: Page) => page.evaluate(() => (window as unknown as { sameLoad?: boolean }).sameLoad === true)

test('an embedded picture follows its file: rewritten in place, replaced by a rename', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const pic = unique(info, 'pic.png')
  const note = unique(info, 'embeds.md')
  const embed = `![[${path.basename(pic)}]]`
  writeExternal(pic, png(10, 10))
  writeExternal(note, `First text\n\n${embed}\n`)
  await open(page, note, 'Read')
  const img = preview(page).locator('img.embed-img')
  await expect.poll(() => shownWidth(img)).toBe(10)
  await mark(page)

  // The same file rewritten, as a script that opens it for writing does.
  fs.writeFileSync(abs(pic), png(20, 10))
  await expect.poll(() => shownWidth(img)).toBe(20)

  // A new file renamed over it.
  writeExternal(pic, png(30, 10))
  await expect.poll(() => shownWidth(img)).toBe(30)

  // A picture that did not change is not fetched again: not when the note
  // changes around it, and not when another file of the vault changes.
  const fetched: string[] = []
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/raw') fetched.push(r.url())
  })
  writeExternal(note, `Second text\n\n${embed}\n`)
  await expect(preview(page)).toContainText('Second text')
  const listed = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/tree')
  writeExternal(unique(info, `other-${Date.now()}.png`), png(5, 5)) // a new file, also when the test runs again
  await listed
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  expect(await shownWidth(img)).toBe(30)
  expect(fetched).toEqual([])

  expect(await marked(page)).toBe(true)
  expect(trouble).toEqual([])
})

test('a picture inside an embedded note follows its file too', async ({ page }, info) => {
  const pic = unique(info, 'inner.png')
  const inner = unique(info, 'inner.md')
  const outer = unique(info, 'outer.md')
  writeExternal(pic, png(10, 10))
  writeExternal(inner, `Inner text\n\n![[${path.basename(pic)}]]\n`)
  writeExternal(outer, `Outer text\n\n![[${path.basename(inner, '.md')}]]\n`)
  await open(page, outer, 'Read')
  const img = preview(page).locator('.embed-note img.embed-img')
  await expect.poll(() => shownWidth(img)).toBe(10)
  await mark(page)
  fs.writeFileSync(abs(pic), png(20, 10))
  await expect.poll(() => shownWidth(img)).toBe(20)
  expect(await marked(page)).toBe(true)
})

test('a picture opened as a file follows the file', async ({ page }, info) => {
  const pic = unique(info, 'alone.png')
  writeExternal(pic, png(10, 10))
  const fetched: string[] = []
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/raw') fetched.push(r.url())
  })
  await page.goto(href(pic))
  const img = page.getByRole('main').locator('img')
  await expect.poll(() => shownWidth(img)).toBe(10)
  await expect(page.getByRole('list', { name: 'Files' })).toBeAttached()
  expect(fetched.length, 'fetched once when the page starts').toBe(1)
  await mark(page)
  fs.writeFileSync(abs(pic), png(20, 10))
  await expect.poll(() => shownWidth(img)).toBe(20)
  writeExternal(pic, png(30, 10))
  await expect.poll(() => shownWidth(img)).toBe(30)
  expect(await marked(page)).toBe(true)
})
