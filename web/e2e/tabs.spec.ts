import { expect, test, type Page } from '@playwright/test'
import { disk, editor, expectSaved, href, isPhone, login, open, openSidebar, preview, setMode, typeAtEnd, unique, watchForTrouble, writeExternal } from './helpers'

test.beforeEach(async ({ page }) => login(page))

const tabs = (page: Page) => page.getByTestId('tab')
const activeTab = (page: Page) => page.locator('[data-testid="tab"][data-active="true"]')
const title = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1).replace(/\.md$/, '')
const url = (rel: string) => new RegExp(href(rel).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$')

async function quickOpen(page: Page, name: string) {
  if (isPhone(page)) {
    await openSidebar(page)
    await page.getByRole('button', { name: 'Open note…' }).click()
  } else await page.keyboard.press('Control+k')
  await page.getByPlaceholder('Note name…').fill(name)
  await expect(page.getByRole('dialog').getByRole('option').first()).toContainText(name)
  await page.keyboard.press('Enter')
}

test('notes open in tabs: new tab, switch, reload, close', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const a = unique(info, 'tab-a.md')
  const b = unique(info, 'tab-b.md')
  writeExternal(a, 'alpha text\n')
  writeExternal(b, 'beta text\n')

  await open(page, a, 'Read')
  await expect(tabs(page)).toHaveCount(1)
  await expect(activeTab(page)).toContainText(title(a))

  // "+" opens the vault root in a new tab; a note picked there stays in it.
  await page.getByTestId('new-tab').click()
  await expect(tabs(page)).toHaveCount(2)
  await expect(page).toHaveURL(/\/$/)
  await expect(activeTab(page)).toHaveText('Vault')
  await quickOpen(page, title(b))
  await expect(page).toHaveURL(url(b))
  await expect(preview(page)).toContainText('beta text')
  await expect(tabs(page)).toHaveCount(2)
  await expect(tabs(page).nth(0)).toContainText(title(a))
  await expect(activeTab(page)).toContainText(title(b))

  // A click on a tab shows its note.
  await tabs(page).nth(0).getByRole('tab').click()
  await expect(page).toHaveURL(url(a))
  await expect(preview(page)).toContainText('alpha text')
  await expect(activeTab(page)).toContainText(title(a))

  // Back returns to the tab that was left, not to its note in this tab.
  await page.goBack()
  await expect(preview(page)).toContainText('beta text')
  await expect(activeTab(page)).toContainText(title(b))
  await expect(tabs(page).nth(0)).toContainText(title(a))
  await tabs(page).nth(0).getByRole('tab').click()
  await expect(preview(page)).toContainText('alpha text')

  // The tabs are kept on the device.
  await page.reload()
  await expect(preview(page)).toContainText('alpha text')
  await expect(tabs(page)).toHaveCount(2)
  await expect(activeTab(page)).toContainText(title(a))
  await expect(tabs(page).nth(1)).toContainText(title(b))

  // Closing a tab that is not shown changes nothing else.
  await page.getByRole('button', { name: 'Remove tab: ' + title(b) }).click()
  await expect(tabs(page)).toHaveCount(1)
  await expect(page).toHaveURL(url(a))
  // The last tab is not removed: it goes back to the vault root.
  await page.getByRole('button', { name: 'Remove tab: ' + title(a) }).click()
  await expect(tabs(page)).toHaveCount(1)
  await expect(activeTab(page)).toHaveText('Vault')
  await expect(page).toHaveURL(/\/$/)
  expect(trouble).toEqual([])
})

test('leaving a tab saves the note in it; closing the active tab shows its neighbour', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const a = unique(info, 'tab-edit-a.md')
  const b = unique(info, 'tab-edit-b.md')
  writeExternal(a, 'one\n')
  writeExternal(b, 'two\n')

  await open(page, a, 'Edit')
  // The file's own menu in the tree opens it in a new tab (also on a phone).
  await openSidebar(page)
  await page.getByRole('button', { name: 'Actions: ' + title(b) + '.md' }).click()
  await page.getByRole('menuitem', { name: 'Open in new tab' }).click()
  await expect(page).toHaveURL(url(b))
  await expect(tabs(page)).toHaveCount(2)
  await expect(activeTab(page)).toContainText(title(b))

  // Typed text is on disk as soon as the tab is left.
  await typeAtEnd(page, 'typed in b')
  await tabs(page).nth(0).getByRole('tab').click()
  await expect(page).toHaveURL(url(a))
  await expect.poll(() => disk(b)).toBe('two\ntyped in b')
  await typeAtEnd(page, 'typed in a')
  await page.getByRole('button', { name: 'Remove tab: ' + title(a) }).click()
  await expect(tabs(page)).toHaveCount(1)
  await expect(page).toHaveURL(url(b))
  await expect.poll(() => disk(a)).toBe('one\ntyped in a')
  await expectSaved(page, b, 'two\ntyped in b')
  expect(trouble).toEqual([])
})

test('Ctrl-click opens a link in a new tab; the middle button closes a tab', async ({ page }, info) => {
  test.skip(isPhone(page), 'needs a mouse and a keyboard')
  const trouble = watchForTrouble(page)
  const a = unique(info, 'tab-link-a.md')
  const b = unique(info, 'tab-link-b.md')
  writeExternal(b, 'the target\n')
  writeExternal(a, `see [[${title(b)}]]\n`)

  await open(page, a, 'Read')
  await preview(page).getByRole('link', { name: title(b) }).click({ modifiers: ['ControlOrMeta'] })
  await expect(tabs(page)).toHaveCount(2)
  await expect(page).toHaveURL(url(b))
  await expect(preview(page)).toContainText('the target')
  await expect(tabs(page).nth(0)).toContainText(title(a))

  // The same from the file tree.
  await page.getByRole('list', { name: 'Files' }).getByRole('link', { name: title(a) }).click({ modifiers: ['ControlOrMeta'] })
  await expect(tabs(page)).toHaveCount(3)
  await expect(page).toHaveURL(url(a))
  await expect(activeTab(page)).toContainText(title(a))

  await activeTab(page).click({ button: 'middle' })
  await expect(tabs(page)).toHaveCount(2)
  await tabs(page).nth(0).click({ button: 'middle' })
  await expect(tabs(page)).toHaveCount(1)
  await expect(activeTab(page)).toContainText(title(b))
  expect(trouble).toEqual([])
})

test('a renamed note keeps its tab; a deleted one loses it', async ({ page }, info) => {
  const a = unique(info, 'tab-ren-a.md')
  const b = unique(info, 'tab-ren-b.md')
  const moved = unique(info, 'tab-ren-moved.md')
  writeExternal(a, 'stays\n')
  writeExternal(b, 'moves\n')

  await open(page, b, 'Read')
  await page.getByTestId('new-tab').click()
  await quickOpen(page, title(a))
  await expect(preview(page)).toContainText('stays')

  // Rename and then delete the note of the tab that is not shown.
  await openSidebar(page)
  await page.getByRole('button', { name: 'Actions: ' + title(b) + '.md' }).click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await page.getByRole('dialog').getByRole('textbox').fill(moved)
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  await expect(tabs(page).nth(0)).toContainText(title(moved))
  await expect(tabs(page)).toHaveCount(2)

  await page.getByRole('button', { name: 'Actions: ' + title(moved) + '.md' }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect(tabs(page)).toHaveCount(1)
  await expect(activeTab(page)).toContainText(title(a))
  await expect(preview(page)).toContainText('stays')
})

test('two tabs on one note: one reads the top, the other edits the end', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const a = unique(info, 'tab-two-views.md')
  const other = unique(info, 'tab-two-views-other.md')
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`)
  writeExternal(a, lines.join('\n\n') + '\n')
  writeExternal(other, 'elsewhere\n')
  const box = page.getByTestId('preview')
  const scroller = page.locator('.cm-scroller').first()
  const top = (l: typeof box) => l.evaluate((el) => Math.round(el.scrollTop))

  // First tab: reading, a little way down.
  await open(page, a, 'Read')
  await box.evaluate((el) => el.scrollTo(0, 300))
  await expect.poll(() => top(box)).toBe(300)

  // Second tab on the same note: editing at the very end.
  await openSidebar(page)
  await page.getByRole('button', { name: 'Actions: ' + title(a) + '.md' }).click()
  await page.getByRole('menuitem', { name: 'Open in new tab' }).click()
  await expect(tabs(page)).toHaveCount(2)
  await setMode(page, 'Edit')
  await typeAtEnd(page, 'added at the end')
  await expect(editor(page)).toContainText('added at the end')
  const editTop = await top(scroller)
  expect(editTop).toBeGreaterThan(1000)

  // Back to the first: still reading, where it was, with the new text in it.
  await tabs(page).nth(0).getByRole('tab').click()
  await expect(activeTab(page)).toHaveCount(1)
  await expect(box).toBeVisible()
  await expect(editor(page)).toBeHidden()
  await expect.poll(() => top(box)).toBe(300)
  await expect(preview(page)).toContainText('added at the end')

  // And the second: the editor again, at the end, the cursor where it was.
  await tabs(page).nth(1).getByRole('tab').click()
  await expect(editor(page)).toBeVisible()
  await expect.poll(async () => Math.abs((await top(scroller)) - editTop)).toBeLessThan(60)
  await page.keyboard.type('!')
  await expectSaved(page, a, lines.join('\n\n') + '\nadded at the end!')

  // The place is also kept across another note shown in between.
  await tabs(page).nth(0).getByRole('tab').click()
  await expect.poll(() => top(box)).toBe(300)
  await page.getByTestId('new-tab').click()
  await quickOpen(page, title(other))
  // (A new tab starts in the view chosen last, here the editor, and to
  // the right of the tab it was opened from.)
  await expect(editor(page)).toContainText('elsewhere')
  await tabs(page).nth(0).getByRole('tab').click()
  await expect(box).toBeVisible()
  await expect.poll(() => top(box)).toBe(300)
  await tabs(page).nth(2).getByRole('tab').click()
  await expect(editor(page)).toBeVisible()
  await expect.poll(async () => Math.abs((await top(scroller)) - editTop)).toBeLessThan(60)
  expect(trouble).toEqual([])
})
