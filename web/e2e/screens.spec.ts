// Screenshots of the main screens, for a human to look at (e2e/shots/).
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { editor, login, open, openSidebar, preview, unique, writeExternal } from './helpers'

const shot = (info: { project: { name: string } }, name: string) => path.join('e2e', 'shots', `${info.project.name}-${name}.png`)

test('screenshots', async ({ page }, info) => {
  await page.goto('/')
  await expect(page.getByLabel('Access token')).toBeVisible()
  await page.screenshot({ path: shot(info, '01-login') })
  await login(page)

  await open(page, 'Кухня/Борщ.md', 'Read')
  await expect(preview(page).locator('img.embed-img')).toBeVisible()
  await page.screenshot({ path: shot(info, '02-read') })

  await open(page, 'Кухня/Борщ.md', 'Edit')
  await editor(page).click()
  await page.screenshot({ path: shot(info, '03-edit') })

  await open(page, 'Кухня/Борщ.md', 'Live')
  await page.screenshot({ path: shot(info, '03b-live') })

  if ((page.viewportSize()?.width ?? 0) >= 900) {
    await open(page, '_Перечни/Покупки.md', 'Split')
    await page.screenshot({ path: shot(info, '04-split') })
  }

  await open(page, '_Перечни/Покупки.md', 'Read')
  await openSidebar(page)
  await page.waitForTimeout(400) // the drawer slides in
  await page.screenshot({ path: shot(info, '05-tree') })
  await page.getByRole('tab', { name: 'Search' }).click()
  await page.getByRole('searchbox', { name: 'Search' }).fill('бульон')
  await expect(page.getByTestId('search-results').getByRole('link').first()).toBeVisible()
  await page.screenshot({ path: shot(info, '06-search') })
  await page.getByRole('tab', { name: 'Files' }).click()
  await page.getByRole('button', { name: 'Open note…' }).click()
  await page.getByPlaceholder('Note name…').fill('set')
  await page.screenshot({ path: shot(info, '07-switcher') })
  await page.keyboard.press('Escape')

  const rel = unique(info, 'shot-conflict.md')
  const base = '# Список дел\n\n- [ ] позвонить врачу\n- [ ] оплатить счёт\n- [ ] купить билеты\n\nЗаметки: пока ничего.\n'
  writeExternal(rel, base)
  await open(page, rel, 'Edit')
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('End')
  await page.keyboard.type(' Добавлено в браузере.')
  writeExternal(rel, base.replace('пока ничего.', 'записано ботом.').replace('оплатить счёт', 'оплатить счёт за свет'))
  await expect(page.getByTestId('conflict-editor')).toBeVisible()
  await page.waitForTimeout(300)
  await page.screenshot({ path: shot(info, '08-conflict') })
  await page.getByRole('button', { name: /Take the disk version/ }).click()

  await page.emulateMedia({ colorScheme: 'dark' })
  await open(page, 'Кухня/Борщ.md', 'Read')
  await page.screenshot({ path: shot(info, '09-dark') })
})
