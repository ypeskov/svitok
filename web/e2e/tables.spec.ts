import { expect, test, type Locator } from '@playwright/test'
import { isPhone, login, open, preview, unique, writeExternal } from './helpers'

test.beforeEach(async ({ page }) => login(page))

const NOTE =
  'in the fridge; opened on the 24th, about 240 g left by the owner\'s word; the old pack is finished; ' +
  'not to be planned for now, it keeps for a long time'
const TABLE =
  '| Product | Amount | Bought | Days | Ready | Note |\n|---|---|---|---|---|---|\n' +
  `| butter from the corner shop 82% | 162 g | 09.10 | 51 | yes | ${NOTE} |\n` +
  `| sprats in oil | 1366 g | 28.11 | 1 | no | ${NOTE} |\n`

test('a table keeps short values on one line, and is a list of cards on a narrow page', async ({ page }, info) => {
  const rel = unique(info, 'stock-table.md')
  writeExternal(rel, `# Stock\n\n${TABLE}`)
  await open(page, rel, 'Read')
  const table = preview(page).locator('table')
  const amount = table.locator('tbody tr').first().locator('td').nth(1)
  await expect(amount).toHaveText('162 g')

  // One line of text: the text of the cell is one box, not one per line.
  const oneLine = (cell: Locator) =>
    cell.evaluate((el) => {
      const r = document.createRange()
      r.selectNodeContents(el)
      return r.getClientRects().length === 1
    })
  expect(await oneLine(amount)).toBe(true)
  expect(await oneLine(table.locator('tbody tr').nth(1).locator('td').nth(1))).toBe(true)

  // The page itself never scrolls sideways because of a table.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  const header = table.locator('th', { hasText: 'Amount' })
  if (isPhone(page)) {
    // Cards: no header row, each value under its own label, the product
    // and the note at the full width of the table.
    await expect(header).toBeHidden()
    expect(await amount.evaluate((el) => getComputedStyle(el, '::before').content)).toBe('"Amount"')
    const width = (await table.boundingBox())!.width
    for (const i of [0, 5]) {
      const box = (await table.locator('tbody tr').first().locator('td').nth(i).boundingBox())!
      expect(box.width).toBeGreaterThan(width - 2)
    }
    expect(await table.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  } else {
    await expect(header).toBeVisible()
    expect(await oneLine(header)).toBe(true)
    expect(await amount.evaluate((el) => getComputedStyle(el, '::before').content)).toBe('none')
  }
})
