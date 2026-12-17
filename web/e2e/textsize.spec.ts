import { expect, test, type Locator } from '@playwright/test'
import { editor, login, open, openSidebar, preview, setMode, unique, writeExternal } from './helpers'

test.beforeEach(async ({ page }) => login(page))

const px = (l: Locator) => l.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))

test('the size of the note text is set in the sidebar and kept on the device', async ({ page }, info) => {
  const rel = unique(info, 'text-size.md')
  writeExternal(rel, '# Heading\n\nA paragraph.\n')
  await open(page, rel, 'Read')
  const para = preview(page).locator('p').first()
  const heading = preview(page).locator('h1').first()
  const [p0, h0] = [await px(para), await px(heading)]

  await openSidebar(page)
  const shown = page.getByTestId('text-size')
  await expect(shown).toHaveText('100%')
  const sidebarText = page.getByRole('tab', { name: 'Files' })
  const s0 = await px(sidebarText)
  await page.getByRole('button', { name: 'Larger text' }).click()
  await page.getByRole('button', { name: 'Larger text' }).click()
  await expect(shown).toHaveText('130%')
  expect(await px(para)).toBeCloseTo(p0 * 1.3, 1)
  expect(await px(heading)).toBeCloseTo(h0 * 1.3, 1)
  // Only the note text changes, not the interface around it.
  expect(await px(sidebarText)).toBe(s0)

  // Kept across a reload, and applied to the editor as well.
  await page.reload()
  await expect(para).toBeVisible()
  expect(await px(para)).toBeCloseTo(p0 * 1.3, 1)
  await setMode(page, 'Edit')
  expect(await px(editor(page))).toBeCloseTo(16 * 1.3, 1)

  // Down to the smallest size, where the button stops.
  await openSidebar(page)
  const smaller = page.getByRole('button', { name: 'Smaller text' })
  for (let i = 0; i < 3; i++) await smaller.click()
  await expect(page.getByTestId('text-size')).toHaveText('85%')
  await expect(smaller).toBeDisabled()
  await page.reload()
  await setMode(page, 'Read')
  expect(await px(para)).toBeCloseTo(p0 * 0.85, 1)
})
