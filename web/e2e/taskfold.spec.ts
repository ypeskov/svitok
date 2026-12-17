import { expect, test } from '@playwright/test'
import { disk, expectSaved, isPhone, login, open, openSidebar, preview, unique, writeExternal } from './helpers'

test.beforeEach(async ({ page }) => login(page))

const fold = (page: Parameters<typeof preview>[0]) => preview(page).locator('button.task-fold-toggle:visible')
const shown = (page: Parameters<typeof preview>[0]) => preview(page).locator('li.task-item:visible')

test('checked tasks fold into one row; ticking folds an item, unticking in the open group brings it back', async ({ page }, info) => {
  const rel = unique(info, 'fold.md')
  const before = '# List\n\n## Shop\n\n- [ ] milk\n- [ ] bread\n- [x] salt\n- [x] sugar\n\n## Market\n\n- [x] honey\n\n## Home\n\n- [ ] call\n'
  writeExternal(rel, before)
  await open(page, rel, 'Read')

  // Folded at first: the open items, and one row per list that has checked ones.
  await expect(shown(page)).toHaveText(['milk', 'bread', 'call'])
  await expect(fold(page)).toHaveText(['Checked: 2', 'Checked: 1'])
  await expect(preview(page).getByRole('heading', { name: 'Market' })).toBeVisible()
  await expect(preview(page).getByText('salt')).toBeHidden()
  // Showing the note did not change the file.
  expect(disk(rel)).toBe(before)

  // Ticking: the item goes into the folded group at once.
  await preview(page).getByRole('checkbox').first().click()
  await expect(shown(page)).toHaveText(['bread', 'call'])
  await expect(fold(page).first()).toHaveText('Checked: 3')
  const ticked = before.replace('- [ ] milk\n- [ ] bread\n', '- [ ] bread\n- [x] milk\n')
  await expectSaved(page, rel, ticked)

  // Expanding one group shows its items after the row; the other stays folded.
  await fold(page).first().click()
  await expect(fold(page).first()).toHaveAttribute('aria-expanded', 'true')
  await expect(shown(page)).toHaveText(['bread', 'milk', 'salt', 'sugar', 'call'])
  await expect(preview(page).getByText('honey')).toBeHidden()
  expect(disk(rel)).toBe(ticked)

  // Unticking inside the open group: back among the open items, group still open.
  await preview(page).locator('li.task-item', { hasText: 'sugar' }).getByRole('checkbox').click()
  await expect(shown(page)).toHaveText(['bread', 'sugar', 'milk', 'salt', 'call'])
  await expect(fold(page).first()).toHaveText('Checked: 2')
  await expect(fold(page).first()).toHaveAttribute('aria-expanded', 'true')
  await expectSaved(page, rel, ticked.replace('- [x] milk\n- [x] salt\n- [x] sugar\n', '- [ ] sugar\n- [x] milk\n- [x] salt\n'))

  // The state is kept on the device, per note.
  await page.reload()
  await expect(shown(page)).toHaveText(['bread', 'sugar', 'milk', 'salt', 'call'])
  await expect(fold(page).nth(1)).toHaveAttribute('aria-expanded', 'false')
  // Folding again hides them; ticking the last open items leaves heading and row.
  await fold(page).first().click()
  await expect(shown(page)).toHaveText(['bread', 'sugar', 'call'])
  await preview(page).getByRole('checkbox').first().click()
  await preview(page).getByRole('checkbox').first().click()
  await expect(shown(page)).toHaveText(['call'])
  await expect(preview(page).getByRole('heading', { name: 'Shop' })).toBeVisible()
  await expect(fold(page).first()).toHaveText('Checked: 4')
})

test('the fold row fits a narrow page and a finger; nested items go with their parent', async ({ page }, info) => {
  const rel = unique(info, 'fold-narrow.md')
  const long = 'a very long item that has to wrap on a narrow phone page because it does not fit on one line of it'
  writeExternal(rel, `# Trip\n\n- [ ] ${long}\n- [x] bag\n\t- [ ] passport\n\t- [x] tickets\n- [x] car\n`)
  await open(page, rel, 'Read')
  await expect(fold(page)).toHaveText(['Checked: 2'])
  await expect(preview(page).getByText('passport')).toBeHidden()

  const noOverflow = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  const inPage = async () => {
    const width = page.viewportSize()!.width
    for (const b of await fold(page).all()) {
      const r = (await b.boundingBox())!
      expect(r.x).toBeGreaterThanOrEqual(0)
      expect(r.x + r.width).toBeLessThanOrEqual(width)
      // 24 px is the smallest target WCAG 2.2 allows.
      if (isPhone(page)) expect(r.height).toBeGreaterThanOrEqual(24)
    }
  }
  await noOverflow()
  await inPage()
  // The arrow of the row stands in the column of the checkboxes.
  const box = (await preview(page).getByRole('checkbox').first().boundingBox())!
  const row = (await fold(page).first().boundingBox())!
  expect(Math.abs(row.x - box.x)).toBeLessThanOrEqual(12)
  expect(row.y).toBeGreaterThan(box.y + box.height)

  await fold(page).first().click()
  // The parent came with its sub-items; the nested list folds on its own.
  await expect(shown(page)).toHaveText([long, /^bag/, 'passport', 'car'])
  await expect(fold(page)).toHaveText(['Checked: 2', 'Checked: 1'])
  await noOverflow()
  await inPage()
})

test('the fold state goes on sign-out', async ({ page }, info) => {
  const rel = unique(info, 'fold-out.md')
  writeExternal(rel, '- [ ] a\n- [x] b\n')
  await open(page, rel, 'Read')
  await fold(page).click()
  expect(await page.evaluate(() => localStorage.getItem('svitok.taskFolds'))).toContain(rel)
  await openSidebar(page)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('svitok.taskFolds'))).toBeNull()
})
