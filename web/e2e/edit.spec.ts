import fs from 'node:fs'
import { expect, test } from '@playwright/test'
import { abs, disk, editor, exists, expectSaved, login, open, preview, setMode, status, typeAtEnd, typeAtStart, unique, watchForTrouble, writeExternal } from './helpers'

test.beforeEach(async ({ page }) => login(page))

test('typing is saved automatically, and only what was typed changes', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const rel = unique(info, 'plain.md')
  const before = '---\ntitle:   "keep  my   spacing"\ntags: [a,  b]\n---\n# Title\n\n\tindented with a tab\ntrailing spaces   \n'
  writeExternal(rel, before)
  await open(page, rel, 'Edit')
  await typeAtEnd(page, 'added line')
  await expect(status(page)).toHaveAttribute('data-state', /dirty|saving|saved/)
  await expectSaved(page, rel, before + 'added line')
  expect(trouble).toEqual([])
})

test('CRLF line endings survive an edit', async ({ page }, info) => {
  const rel = unique(info, 'crlf.md')
  writeExternal(rel, 'first\r\nsecond\r\nthird\r\n')
  await open(page, rel, 'Edit')
  await typeAtEnd(page, 'fourth')
  await page.keyboard.press('Enter')
  await expectSaved(page, rel, 'first\r\nsecond\r\nthird\r\nfourth\r\n')
})

test('a missing final newline and mixed endings survive an edit', async ({ page }, info) => {
  const rel = unique(info, 'nonl.md')
  writeExternal(rel, 'one\r\ntwo\nthree')
  await open(page, rel, 'Edit')
  await typeAtStart(page, '> ')
  await expectSaved(page, rel, '> one\r\ntwo\nthree')
})

test('file permissions survive an edit', async ({ page }, info) => {
  for (const mode of [0o600, 0o664]) {
    const rel = unique(info, `mode${mode.toString(8)}.md`)
    writeExternal(rel, 'secret\n', mode)
    await open(page, rel, 'Edit')
    await typeAtEnd(page, 'more')
    await expectSaved(page, rel, 'secret\nmore')
    expect(fs.statSync(abs(rel)).mode & 0o777).toBe(mode)
  }
})

test('a note with a decomposed (NFD) name is edited in place, no twin appears', async ({ page }) => {
  const dir = 'Кухня/Блюда'
  const nfd = 'Йогурт домашний.md'.normalize('NFD')
  const before = fs.readdirSync(abs(dir)).sort()
  expect(before).toContain(nfd)
  const original = disk(`${dir}/${nfd}`)

  // The address uses the composed form, as a link typed on a phone would.
  await open(page, `${dir}/${'Йогурт домашний.md'.normalize('NFC')}`, 'Edit')
  await expect(editor(page)).toContainText('Йогурт'.normalize('NFC').slice(1, 4))
  await typeAtEnd(page, 'x')
  await expect.poll(() => disk(`${dir}/${nfd}`)).toBe(original + 'x')
  expect(fs.readdirSync(abs(dir)).sort()).toEqual(before)

  // Put it back for the other browser projects.
  await page.keyboard.press('Backspace')
  await expect.poll(() => disk(`${dir}/${nfd}`)).toBe(original)
})

test('opening and reading notes does not touch the files', async ({ page }) => {
  const files = ['index.md', 'Dev Wiki/Windows.md', '_Перечни/Фильмы.md', 'Dev Wiki/Tabs.md', 'Кухня/Борщ.md', 'Dev Wiki/private.md']
  const snapshot = () => files.map((f) => {
    const st = fs.statSync(abs(f))
    return [f, st.ino, st.mtimeMs, st.size, st.mode].join('|')
  })
  const before = snapshot()
  for (const f of files) {
    await open(page, f, 'Edit')
    await editor(page).click()
    await page.keyboard.press('ArrowDown')
    await open(page, f, 'Read')
    await expect(preview(page)).toBeVisible()
  }
  await page.waitForTimeout(2000) // longer than the autosave delay
  expect(snapshot()).toEqual(before)
})

test('non-markdown text is shown read-only; binary files are not shown as text', async ({ page }) => {
  await page.goto('/v/Dev%20Wiki/data.json')
  await expect(page.getByText('Read-only')).toBeVisible()
  await expect(editor(page)).toHaveAttribute('contenteditable', 'false')
  const before = disk('Dev Wiki/data.json')
  await editor(page).click({ force: true })
  await page.keyboard.type('zzz')
  await page.waitForTimeout(1500)
  expect(disk('Dev Wiki/data.json')).toBe(before)

  await page.goto('/v/' + encodeURIComponent('Кухня') + '/borsch.jpg')
  await expect(page.getByRole('link', { name: 'Download' })).toBeVisible()
})

test('the formatting toolbar edits the text', async ({ page }, info) => {
  const rel = unique(info, 'toolbar.md')
  writeExternal(rel, 'word\n')
  await open(page, rel, 'Edit')
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.getByRole('button', { name: 'Bold' }).click()
  await expectSaved(page, rel, '**word\n**')
  await page.getByRole('button', { name: 'Undo' }).click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.getByRole('button', { name: 'Checkbox', exact: true }).click()
  await expectSaved(page, rel, '- [ ] word\n')
  await page.getByRole('button', { name: 'Heading 2' }).click()
  await expectSaved(page, rel, '## word\n')
  expect(exists(rel)).toBe(true)
})

test('live preview draws the markup, edits the same text, and changes nothing by itself', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const dir = unique(info, 'live')
  const target = `Target ${info.project.name}`
  const text = `---\ntitle:  "x"\n---\n# Heading\r\n\r\nsome **bold** and [[${target}|the link]] here\r\n\r\n- [ ] first\r\n- [ ] second\r\n- [x] third\r\n\r\n> quoted\r\n\r\nend`
  writeExternal(`${dir}/note.md`, text)
  writeExternal(`${dir}/${target}.md`, '# Target note\n')
  await open(page, `${dir}/note.md`, 'Live')
  const ed = editor(page)
  await expect(ed).toContainText('some bold and the link here')
  await expect(ed).not.toContainText('**')
  await expect(ed).not.toContainText('[[')
  await expect(ed.locator('input.cm-lp-task')).toHaveCount(3)
  await expect(ed).toContainText('title:  "x"')
  await expect(page.getByTestId('preview')).toHaveCount(0) // one pane, not two

  // Looking is not editing.
  await page.waitForTimeout(1500)
  expect(disk(`${dir}/note.md`)).toBe(text)

  // The cursor reveals the markup it stands on.
  await ed.getByText('bold', { exact: true }).click()
  await expect(ed).toContainText('**bold**')

  // Typing edits the plain text; line endings stay CRLF.
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('!')
  await expectSaved(page, `${dir}/note.md`, text + '!')

  // A checkbox click checks the task and moves it above the checked ones.
  await ed.locator('input.cm-lp-task').first().click()
  await expectSaved(page, `${dir}/note.md`, (text + '!').replace('- [ ] first\r\n- [ ] second\r\n- [x] third', '- [ ] second\r\n- [x] first\r\n- [x] third'))

  // Switching to plain text and back keeps the undo history.
  await setMode(page, 'Edit')
  await expect(editor(page)).toContainText('**bold**')
  await setMode(page, 'Live')
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+z')
  await expectSaved(page, `${dir}/note.md`, text + '!')

  // A click on a link opens the note.
  await editor(page).locator('.cm-lp-wikilink').click()
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(target) + '\\.md$'))
  expect(trouble).toEqual([])
})
