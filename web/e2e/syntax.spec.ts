import { expect, test } from '@playwright/test'
import { editor, expectSaved, login, open, preview, unique, writeExternal } from './helpers'

test.beforeEach(async ({ page }) => login(page))

test('comments are hidden in the reading view, and a checkbox after one changes its own line', async ({ page }, info) => {
  const rel = unique(info, 'comments.md')
  const before = '# Menu\n\n- [ ] milk %%2 l%%\n\n%%\n## Data\n```json\n{"secret": 1}\n```\n- [ ] hidden task\n%%\n\n- [ ] bread\n'
  writeExternal(rel, before)
  await open(page, rel, 'Read')
  await expect(preview(page).getByRole('heading', { name: 'Menu' })).toBeVisible()
  await expect(preview(page)).not.toContainText('secret')
  await expect(preview(page)).not.toContainText('hidden task')
  await expect(preview(page)).not.toContainText('2 l')
  await expect(preview(page).locator('pre')).toHaveCount(0)
  const boxes = preview(page).getByRole('checkbox')
  await expect(boxes).toHaveCount(2)
  await boxes.last().click()
  await expectSaved(page, rel, before.replace('- [ ] bread', '- [x] bread'))
})

test('the editor shows comments, dimmed', async ({ page }, info) => {
  const rel = unique(info, 'comments-live.md')
  writeExternal(rel, 'shown %%**kept as written**%% text\n')
  await open(page, rel, 'Live')
  // The markup inside stays as written, and all of it is dimmed.
  await expect(editor(page)).toContainText('shown %%**kept as written**%% text')
  const dimmed = await editor(page).locator('.cm-comment').allInnerTexts()
  expect(dimmed.join('')).toBe('%%**kept as written**%%')
})

test('a click on a tag searches the vault for it', async ({ page }, info) => {
  const rel = unique(info, 'tagged.md')
  const other = unique(info, 'also-tagged.md')
  const tag = 'probe' + info.project.name + Date.now().toString(36)
  writeExternal(rel, `---\ntags: [${tag}]\n---\nSee #${tag}/sub here.\n`)
  writeExternal(other, `Elsewhere #${tag} too.\n`)
  await open(page, rel, 'Read')
  await expect(preview(page).locator('p.note-tags a.tag')).toHaveText('#' + tag)
  await preview(page).getByRole('link', { name: `#${tag}/sub` }).click()
  await expect(page.getByRole('searchbox', { name: 'Search' })).toHaveValue(`#${tag}/sub`)
  await expect(page.getByTestId('search-results')).toContainText(rel.replace(/\.md$/, '').split('/').pop()!)
  // The tag alone also finds the nested one, as tag search does in Obsidian.
  await page.getByRole('searchbox', { name: 'Search' }).fill('#' + tag)
  await expect(page.getByTestId('search-results')).toContainText(other.replace(/\.md$/, '').split('/').pop()!)
})
