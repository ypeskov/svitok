import { expect, test } from '@playwright/test'
import { isPhone, login } from './helpers'

test.beforeEach(async ({ page }) => login(page))

const width = (page: import('@playwright/test').Page) => page.locator('aside').evaluate((el) => el.getBoundingClientRect().width)

test('the sidebar is resized by dragging its edge, and the width is kept on the device', async ({ page }) => {
  await page.goto('/')
  const handle = page.getByTestId('sidebar-resizer')
  if (isPhone(page)) {
    // The phone drawer has a fixed width and nothing to drag.
    await expect(handle).toBeHidden()
    return
  }
  await expect(page.locator('aside')).toBeVisible()
  expect(await width(page)).toBe(288)

  const box = (await handle.boundingBox())!
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + box.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 60, y, { steps: 5 })
  await page.mouse.move(box.x + box.width / 2 + 112, y, { steps: 5 })
  await page.mouse.up()
  expect(await width(page)).toBe(400)

  // Kept across a reload.
  await page.reload()
  await expect(page.locator('aside')).toBeVisible()
  expect(await width(page)).toBe(400)

  // Never narrower than the minimum, never wider than 60% of the window.
  const b2 = (await handle.boundingBox())!
  await page.mouse.move(b2.x + 2, y)
  await page.mouse.down()
  await page.mouse.move(5, y, { steps: 5 })
  await page.mouse.up()
  expect(await width(page)).toBe(200)
  const b3 = (await handle.boundingBox())!
  await page.mouse.move(b3.x + 2, y)
  await page.mouse.down()
  await page.mouse.move(1270, y, { steps: 5 })
  await page.mouse.up()
  expect(await width(page)).toBe(Math.min(640, Math.floor(page.viewportSize()!.width * 0.6)))

  // Arrow keys nudge it; a double-click goes back to the default.
  await handle.focus()
  await page.keyboard.press('ArrowLeft')
  expect(await width(page)).toBe(Math.min(640, Math.floor(page.viewportSize()!.width * 0.6)) - 16)
  await handle.dblclick()
  expect(await width(page)).toBe(288)
  await page.reload()
  await expect(page.locator('aside')).toBeVisible()
  expect(await width(page)).toBe(288)
})
