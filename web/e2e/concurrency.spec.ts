import fs from 'node:fs'
import { expect, test } from '@playwright/test'
import { SAFETY } from './env'
import { abs, disk, editor, exists, expectSaved, login, open, sha, status, typeAtEnd, typeAtStart, unique, watchForTrouble, writeExternal, writeInPlace } from './helpers'

test.beforeEach(async ({ page }) => login(page))

const BASE = 'line one\nline two\nline three\nline four\nline five\n'

/** Every version this server displaced is in the safety store. */
function inSafety(content: string): boolean {
  const want = sha(content)
  return fs.readdirSync(SAFETY).some((f) => {
    try {
      return sha(fs.readFileSync(`${SAFETY}/${f}`)) === want
    } catch {
      return false
    }
  })
}

test('a change on disk shows up in an open note without a reload', async ({ page }, info) => {
  const rel = unique(info, 'live.md')
  writeExternal(rel, BASE)
  await open(page, rel, 'Edit')
  await expect(editor(page)).toContainText('line five')
  writeInPlace(rel, BASE + 'written by sync\n')
  await expect(editor(page)).toContainText('written by sync')
  await expect(page.getByRole('status').filter({ hasText: 'Updated from disk' })).toBeVisible()
  expect(disk(rel)).toBe(BASE + 'written by sync\n')
})

test('edits here and on disk to different lines are merged automatically', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const rel = unique(info, 'merge.md')
  writeExternal(rel, BASE)
  await open(page, rel, 'Edit')
  await typeAtStart(page, 'MINE ')
  // Another program appends before the autosave fires.
  writeExternal(rel, BASE + 'THEIRS\n')
  await expectSaved(page, rel, 'MINE ' + BASE + 'THEIRS\n')
  await expect(editor(page)).toContainText('THEIRS')
  await expect(page.getByRole('status').filter({ hasText: 'merged' })).toBeVisible()
  // The version that was replaced by the merged text is kept.
  expect(inSafety(BASE + 'THEIRS\n')).toBe(true)
  expect(trouble).toEqual([])
})

test('typing continues to work after a merge', async ({ page }, info) => {
  const rel = unique(info, 'merge2.md')
  writeExternal(rel, BASE)
  await open(page, rel, 'Edit')
  await typeAtStart(page, 'A')
  writeExternal(rel, BASE + 'T1\n')
  await expectSaved(page, rel, 'A' + BASE + 'T1\n')
  await page.keyboard.type('B')
  await expectSaved(page, rel, 'AB' + BASE + 'T1\n')
  // Another writer changes a line further down; the cursor stays put.
  writeExternal(rel, 'AB' + BASE.replace('line four', 'line 4') + 'T1\n')
  await expect(editor(page)).toContainText('line 4')
  await page.keyboard.type('C')
  await expectSaved(page, rel, 'ABC' + BASE.replace('line four', 'line 4') + 'T1\n')
})

test('edits to the same line raise a conflict and nothing is overwritten', async ({ page }, info) => {
  const rel = unique(info, 'conflict.md')
  const theirs = BASE.replace('line two', 'line two THEIRS').replace('line five', 'line 5')
  const setup = async () => {
    writeExternal(rel, BASE)
    await open(page, rel, 'Edit')
    await editor(page).click()
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('End')
    await page.keyboard.type(' MINE')
    writeExternal(rel, theirs)
    await expect(page.getByRole('heading', { name: 'The file changed on disk while you were editing' })).toBeVisible()
    await expect(status(page)).toHaveAttribute('data-state', 'conflict')
    await page.waitForTimeout(1500)
    expect(disk(rel), 'the disk version must still be intact').toBe(theirs)
  }

  // 1. Take the disk version.
  await setup()
  await page.getByRole('button', { name: /Take the disk version/ }).click()
  await expect(editor(page)).toContainText('line two THEIRS')
  await expect(status(page)).toHaveAttribute('data-state', 'saved')
  expect(disk(rel)).toBe(theirs)

  // 2. Keep mine: my text replaces the disk version, which goes to the safety store.
  await setup()
  await page.getByRole('button', { name: /Keep mine/ }).first().click()
  await expectSaved(page, rel, BASE.replace('line two', 'line two MINE'))
  expect(inSafety(theirs)).toBe(true)

  // 3. Merge by hand: the editor in the conflict view already has the
  //    non-overlapping disk change ("line 5"); save it as it is.
  await setup()
  const merged = page.getByTestId('conflict-editor').locator('.cm-content')
  await expect(merged).toContainText('line two MINE')
  await expect(merged).toContainText('line 5')
  await page.getByRole('button', { name: 'Save the result below' }).click()
  await expectSaved(page, rel, BASE.replace('line two', 'line two MINE').replace('line five', 'line 5'))
})

test('in the conflict view, one difference can be reverted to the disk version', async ({ page }, info) => {
  const rel = unique(info, 'chunk.md')
  const theirs = BASE.replace('line two', 'line two THEIRS')
  writeExternal(rel, BASE)
  await open(page, rel, 'Edit')
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.type(' MINE')
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('my new last line\n')
  writeExternal(rel, theirs)
  await expect(page.getByTestId('conflict-editor')).toBeVisible()
  // Two differences from disk: line two, and my added last line. Give up line two.
  await page.getByTestId('conflict-editor').getByRole('button', { name: 'Take disk' }).first().click()
  await page.getByRole('button', { name: 'Save the result below' }).click()
  await expectSaved(page, rel, theirs + 'my new last line\n')
})

test('a note deleted on disk while being edited can be restored', async ({ page }, info) => {
  const rel = unique(info, 'deleted.md')
  writeExternal(rel, BASE)
  await open(page, rel, 'Edit')
  await typeAtEnd(page, 'my unsaved words')
  fs.unlinkSync(abs(rel))
  await expect(page.getByRole('heading', { name: 'The note was deleted on disk while you were editing' })).toBeVisible()
  expect(exists(rel)).toBe(false)
  await page.getByRole('button', { name: 'Restore the note with my text' }).click()
  await expectSaved(page, rel, BASE + 'my unsaved words')
})

test('a note deleted on disk while only being read is reported as gone', async ({ page }, info) => {
  const rel = unique(info, 'gone.md')
  writeExternal(rel, BASE)
  await open(page, rel, 'Read')
  fs.unlinkSync(abs(rel))
  await expect(page.getByRole('heading', { name: 'There is no such note' })).toBeVisible()
  expect(exists(rel)).toBe(false)
  // It is not silently re-created.
  await page.waitForTimeout(1500)
  expect(exists(rel)).toBe(false)
})

test('two browser tabs editing the same note do not overwrite each other', async ({ page, context }, info) => {
  const rel = unique(info, 'tabs.md')
  writeExternal(rel, BASE)
  const other = await context.newPage()
  await open(page, rel, 'Edit')
  await open(other, rel, 'Edit')
  await typeAtStart(page, 'FIRST ')
  await typeAtEnd(other, 'SECOND')
  await expect.poll(() => disk(rel), { timeout: 10_000 }).toBe('FIRST ' + BASE + 'SECOND')
  await expect(editor(page)).toContainText('SECOND')
  await expect(editor(other)).toContainText('FIRST')
})
