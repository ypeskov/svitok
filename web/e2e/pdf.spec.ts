import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { abs, href, login, open, pdf, preview, unique, watchForTrouble, writeExternal } from './helpers'

// A PDF is drawn in the page by pdf.js, from the same bytes a download
// gets. Like a picture it follows its file.

test.beforeEach(async ({ page }) => login(page))

const main = (page: Page) => page.getByRole('main')
const boxes = (page: Page) => main(page).locator('.pdf-page')
const drawn = (page: Page) => main(page).locator('.pdf-page canvas')
const counter = (page: Page) => page.getByTestId('pdf-page')

/** The colour in the middle of a drawn page, as "r,g,b". */
const colour = (canvas: Locator) =>
  canvas.evaluate((el: HTMLCanvasElement) => {
    const d = el.getContext('2d')!.getImageData(el.width >> 1, el.height >> 1, 1, 1).data
    return `${d[0]},${d[1]},${d[2]}`
  })

const rawRequests = (page: Page) => {
  const fetched: string[] = []
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/raw') fetched.push(r.url())
  })
  return fetched
}

test('a PDF opened as a file is drawn page by page, and follows the file', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const rel = unique(info, 'three pages.pdf')
  writeExternal(rel, pdf(3))
  const fetched = rawRequests(page)
  await page.goto(href(rel))
  await expect(boxes(page)).toHaveCount(3)
  await expect(drawn(page)).toHaveCount(3)
  expect(await colour(drawn(page).first())).toBe('0,0,255')
  await expect(counter(page)).toHaveText('1 / 3')
  // A page keeps its shape: 200 by 100 points.
  const box = (await boxes(page).first().boundingBox())!
  expect(box.width / box.height).toBeCloseTo(2, 1)
  expect(box.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  await expect(page.getByRole('list', { name: 'Files' })).toBeAttached()
  expect(fetched.length, 'fetched once when the page starts').toBe(1)
  await expect(main(page).getByRole('link', { name: 'Download' })).toBeVisible()

  await page.evaluate(() => void ((window as unknown as { sameLoad: boolean }).sameLoad = true))
  // Rewritten in place, then replaced by a rename.
  fs.writeFileSync(abs(rel), pdf(2, 200, 100, '1 0 0'))
  await expect(boxes(page)).toHaveCount(2)
  await expect.poll(() => colour(drawn(page).first())).toBe('255,0,0')
  writeExternal(rel, pdf(4, 200, 100, '0 1 0'))
  await expect(boxes(page)).toHaveCount(4)
  await expect.poll(() => colour(drawn(page).first())).toBe('0,255,0')
  expect(await page.evaluate(() => (window as unknown as { sameLoad?: boolean }).sameLoad === true)).toBe(true)
  expect(trouble).toEqual([])
})

test('only the pages near the window are drawn', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const rel = unique(info, 'long.pdf')
  writeExternal(rel, pdf(40, 200, 280))
  await page.goto(href(rel))
  await expect(boxes(page)).toHaveCount(40)
  await expect(boxes(page).first().locator('canvas')).toHaveCount(1)
  const count = await drawn(page).count()
  expect(count).toBeGreaterThan(0)
  expect(count).toBeLessThan(15)

  await boxes(page).last().scrollIntoViewIfNeeded()
  await expect(boxes(page).last().locator('canvas')).toHaveCount(1)
  await expect(boxes(page).first().locator('canvas')).toHaveCount(0)
  await expect(counter(page)).toHaveText('40 / 40')
  expect(await drawn(page).count()).toBeLessThan(15)
  expect(trouble).toEqual([])
})

test('a PDF can be made larger and smaller', async ({ page }, info) => {
  const rel = unique(info, 'zoom.pdf')
  writeExternal(rel, pdf(2))
  await page.goto(href(rel))
  const first = boxes(page).first()
  const canvas = first.locator('canvas')
  await expect(canvas).toHaveCount(1)
  const width = async () => (await first.boundingBox())!.width
  const pixels = () => canvas.evaluate((el: HTMLCanvasElement) => el.width)
  const [w, px] = [await width(), await pixels()]

  await page.getByRole('button', { name: 'Zoom in' }).click()
  await expect.poll(width).toBeCloseTo(w * 1.25, 0)
  // Drawn again at the new size, not only stretched.
  await expect.poll(pixels).toBeGreaterThan(px * 1.2)
  expect(await colour(canvas)).toBe('0,0,255')
  await page.getByRole('button', { name: 'Zoom out' }).click()
  await expect.poll(width).toBeCloseTo(w, 0)
  await page.getByRole('button', { name: 'Zoom out' }).click()
  await expect.poll(width).toBeCloseTo(w / 1.25, 0)
})

test('a file that is not a PDF inside says so and can still be downloaded', async ({ page }, info) => {
  const rel = unique(info, 'broken.pdf')
  writeExternal(rel, Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 255, 0, 254, 1, 2, 3]), Buffer.from('nothing of a document\n')]))
  await page.goto(href(rel))
  await expect(main(page)).toContainText('This PDF could not be shown here.')
  await expect(boxes(page)).toHaveCount(0)
  const link = main(page).getByRole('link', { name: 'Download' })
  await expect(link).toHaveAttribute('href', /\/api\/raw\?path=.*&download=1$/)
  // The file put right is shown without a reload.
  writeExternal(rel, pdf(1))
  await expect(drawn(page)).toHaveCount(1)
  await expect(main(page)).not.toContainText('This PDF could not be shown here.')
})

test('a link to a PDF in a note opens it', async ({ page }, info) => {
  const rel = unique(info, 'linked.pdf')
  const note = unique(info, 'links-pdf.md')
  writeExternal(rel, pdf(1))
  writeExternal(note, `See [[${path.basename(rel)}]]\n`)
  await open(page, note, 'Read')
  await preview(page).getByRole('link', { name: path.basename(rel) }).click()
  await expect(drawn(page)).toHaveCount(1)
})

test('the picture decoders of pdf.js are scripts of this server that the page may load', async ({ page }) => {
  await page.goto('/')
  for (const name of ['jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js']) {
    const res = await page.request.get('/pdfjs/' + name)
    expect(res.status()).toBe(200)
    expect(res.headers()['content-type']).toContain('javascript')
    expect(await page.evaluate((url) => import(url).then((m: { default: unknown }) => typeof m.default), '/pdfjs/' + name)).toBe('function')
  }
})

test('going from one PDF to another never shows the first under the name of the second', async ({ page }, info) => {
  const a = unique(info, 'first.pdf')
  const b = unique(info, 'second.pdf')
  const broken = unique(info, 'bad.pdf')
  writeExternal(a, pdf(1))
  writeExternal(b, pdf(1, 200, 100, '1 0 0'))
  writeExternal(broken, Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 255, 0, 254]), Buffer.from('nothing\n')]))
  await page.goto(href(a))
  await expect(drawn(page)).toHaveCount(1)
  await page.evaluate(() => void ((window as unknown as { sameLoad: boolean }).sameLoad = true))
  // Within the page, as its links go: a new address and no new load.
  const follow = (rel: string) =>
    page.evaluate((to) => {
      history.pushState(null, '', to)
      window.dispatchEvent(new PopStateEvent('popstate'))
    }, href(rel))

  // The bytes of the second are held back.
  let release = () => {}
  const held = new Promise<void>((done) => (release = done))
  await page.route(
    (url) => url.pathname === '/api/raw' && url.searchParams.get('path') === b,
    async (route) => {
      await held
      await route.continue()
    },
  )
  await follow(b)
  await expect(page.getByRole('navigation', { name: 'Path' })).toContainText(path.basename(b))
  await expect(boxes(page)).toHaveCount(0)
  release()
  await expect(drawn(page)).toHaveCount(1)
  expect(await colour(drawn(page).first())).toBe('255,0,0')

  // Nor does "could not be shown" stay under a file that can be.
  await follow(broken)
  await expect(main(page)).toContainText('This PDF could not be shown here.')
  await follow(a)
  await expect(page.getByRole('navigation', { name: 'Path' })).toContainText(path.basename(a))
  await expect(main(page)).not.toContainText('This PDF could not be shown here.')
  await expect(drawn(page)).toHaveCount(1)
  expect(await page.evaluate(() => (window as unknown as { sameLoad?: boolean }).sameLoad === true)).toBe(true)
})
