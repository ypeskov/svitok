import fs from 'node:fs'
import { expect, test, type Locator } from '@playwright/test'
import { SAFETY } from './env'
import { abs, disk, editor, exists, expectSaved, isPhone, login, open, openSidebar, preview, setMode, unique, watchForTrouble, writeExternal } from './helpers'

test.beforeEach(async ({ page }) => login(page))

test('the tree shows the vault without excluded and hidden paths', async ({ page }) => {
  await page.goto('/')
  await openSidebar(page)
  const tree = page.getByRole('list', { name: 'Files' })
  await expect(tree.getByRole('link', { name: 'Dev Wiki' })).toBeVisible()
  await tree.getByRole('button', { name: 'Assistant', exact: true }).click()
  await expect(tree.getByRole('link', { name: 'pages' })).toBeVisible()
  const names = await tree.getByRole('link').allInnerTexts()
  expect(names).not.toContain('logs')
  expect(names).not.toContain('mbox')
  expect(names.join('|')).not.toMatch(/\.obsidian|\.trash/)

  for (const p of ['Assistant/logs/2024-01-01.jsonl', '.obsidian/app.json', '.trash/Удалённое.md']) {
    expect((await page.request.get('/api/file?path=' + encodeURIComponent(p))).status(), p).toBe(404)
    expect((await page.request.get('/api/raw?path=' + encodeURIComponent(p))).status(), p).toBe(404)
  }
  const all = await (await page.request.get('/api/tree')).text()
  expect(all).not.toMatch(/Assistant\/logs|Assistant\/mbox|\.obsidian|\.trash/)
})

test('a folder opens its index.md; a folder without one lists its contents', async ({ page }, info) => {
  await page.goto('/v/Dev%20Wiki')
  await expect(preview(page).getByRole('heading', { name: 'Dev Wiki' })).toBeVisible()

  const dir = unique(info, 'folder')
  writeExternal(`${dir}/inside.md`, 'x\n')
  await page.goto('/v/' + dir.split('/').map(encodeURIComponent).join('/'))
  await expect(page.getByRole('main').getByRole('link', { name: 'inside' })).toBeVisible()
  await page.getByRole('main').getByRole('link', { name: 'inside' }).click()
  await expect(preview(page)).toContainText('x')
})

test('wikilinks resolve the way Obsidian resolves them', async ({ page }) => {
  const trouble = watchForTrouble(page)
  await open(page, 'Кухня/Борщ.md', 'Read')
  const md = preview(page)
  // Alias, heading, block reference.
  await expect(md.getByRole('link', { name: 'говяжий бульон' })).toHaveAttribute('data-path', 'Кухня/Бульон.md')
  await expect(md.locator('a[data-heading="Варка"]')).toHaveAttribute('data-path', 'Кухня/Бульон.md')
  // Unresolved link is marked, not broken.
  await expect(md.locator('a.unresolved').first()).toHaveText('Пампушки')
  // Frontmatter is not shown, neither as a block nor as text.
  await expect(md.locator('details.frontmatter')).toHaveCount(0)
  await expect(md).not.toContainText('aliases:')
  // Drive link: plain external link.
  const drive = md.locator('a.external')
  await expect(drive).toHaveText('борщ')
  await expect(drive).toHaveAttribute('href', /^https:\/\/drive\.google\.com\//)
  await expect(drive).toHaveAttribute('target', '_blank')
  await expect(drive).toHaveAttribute('rel', /noopener/)
  // Image embed loads from this server; a missing one degrades to a link.
  await expect(md.locator('img.embed-img')).toHaveAttribute('src', /^\/api\/raw\?path=/)
  await expect.poll(() => md.locator('img.embed-img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(48)

  await md.getByRole('link', { name: 'говяжий бульон' }).click()
  await expect(page).toHaveURL(/%D0%91%D1%83%D0%BB%D1%8C%D0%BE%D0%BD\.md$/)
  await expect(preview(page).getByRole('heading', { name: 'Бульон' })).toBeVisible()
  await page.goBack()
  await expect(preview(page).getByRole('heading', { name: 'Борщ' })).toBeVisible()

  // The same name in two folders: the nearest one wins, a path picks exactly.
  await open(page, 'Dev Wiki/index.md', 'Read')
  await expect(preview(page).getByRole('link', { name: 'Systems/Setup' })).toHaveAttribute('data-path', 'Dev Wiki/Systems/Setup.md')
  await expect(preview(page).getByRole('link', { name: 'Projects/Setup' })).toHaveAttribute('data-path', 'Dev Wiki/Projects/Setup.md')
  expect(trouble).toEqual([])
})

test('a hostile file name and hostile note content are shown as text', async ({ page }, info) => {
  const trouble = watchForTrouble(page)
  const rel = unique(info, 'xss.md')
  writeExternal(
    rel,
    '# probe\n\n<script>window.__pwned = 1</script>\n<img src=x onerror="window.__pwned = 2">\n[click](javascript:window.__pwned=3)\n' +
      '<a href="javascript:window.__pwned=4">a</a>\n[[<img src=x onerror=window.__pwned=5>]]\n![remote](https://example.invalid/pixel.png)\n' +
      '<iframe src="https://example.invalid/"></iframe>\n<form action="https://example.invalid/"><input name="q"></form>\n',
  )
  const requests: string[] = []
  page.on('request', (r) => {
    if (!r.url().startsWith('http://127.0.0.1')) requests.push(r.url())
  })
  await open(page, rel, 'Read')
  await expect(preview(page).getByRole('heading', { name: 'probe' })).toBeVisible()
  for (const a of await preview(page).locator('a').all()) await a.click({ trial: true }).catch(() => {})
  await page.goto('/v/Dev%20Wiki')
  await openSidebar(page)
  await page.getByRole('list', { name: 'Files' }).getByRole('button', { name: 'Dev Wiki', exact: true }).click()
  await expect(page.getByRole('list', { name: 'Files' }).getByText('<img src=x onerror=alert(1)>')).toBeVisible()
  await page.goto('/v/Dev%20Wiki/' + encodeURIComponent('<img src=x onerror=alert(1)>.md'))
  await expect(preview(page)).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined()
  expect(requests, 'nothing may be fetched from another host').toEqual([])
  expect(trouble).toEqual([])
})

test('clicking a checkbox in the reading view checks it and moves it to the top of the checked items', async ({ page }, info) => {
  const rel = unique(info, 'tasks.md')
  writeExternal(rel, '# List\n\n- [ ] milk\n- [ ] bread\n- [x] cheese\n\nafter\n')
  await open(page, rel, 'Read')
  // Checked items are folded into one row at first (taskfold.spec.ts): open it.
  await preview(page).locator('button.task-fold-toggle').click()
  const boxes = preview(page).getByRole('checkbox')
  await expect(boxes).toHaveCount(3)
  await boxes.first().click()
  await expectSaved(page, rel, '# List\n\n- [ ] bread\n- [x] milk\n- [x] cheese\n\nafter\n')
  await expect(preview(page).locator('li.task-item').nth(1)).toContainText('milk')
  // Checking the remaining one puts it above the other checked items.
  await preview(page).getByRole('checkbox').first().click()
  await expectSaved(page, rel, '# List\n\n- [x] bread\n- [x] milk\n- [x] cheese\n\nafter\n')
  // Unchecking the last one moves it above the checked ones.
  await preview(page).getByRole('checkbox').last().click()
  await expectSaved(page, rel, '# List\n\n- [ ] cheese\n- [x] bread\n- [x] milk\n\nafter\n')
  await preview(page).getByRole('checkbox').nth(1).click()
  await expectSaved(page, rel, '# List\n\n- [ ] cheese\n- [ ] bread\n- [x] milk\n\nafter\n')
})

test('checkboxes are big enough for a finger on a touch screen', async ({ page }, info) => {
  const rel = unique(info, 'touch.md')
  writeExternal(rel, '# List\n\n- [ ] milk\n- [ ] bread\n- [x] cheese\n')
  // 24 px is the smallest target WCAG 2.2 allows; a mouse keeps the small box.
  const least = isPhone(page) ? 24 : 0
  const most = isPhone(page) ? 40 : 20
  const check = async (boxes: Locator) => {
    await expect(boxes).toHaveCount(3)
    const rects = []
    for (let i = 0; i < 3; i++) rects.push((await boxes.nth(i).boundingBox())!)
    for (const r of rects) {
      expect(Math.min(r.width, r.height)).toBeGreaterThanOrEqual(least)
      expect(Math.max(r.width, r.height)).toBeLessThanOrEqual(most)
    }
    // Neighbouring boxes do not touch each other.
    expect(rects[1].y).toBeGreaterThan(rects[0].y + rects[0].height)
    expect(rects[2].y).toBeGreaterThan(rects[1].y + rects[1].height)
  }
  await open(page, rel, 'Read')
  // The checked item is folded at first (taskfold.spec.ts): open the row.
  await preview(page).locator('button.task-fold-toggle').click()
  await check(preview(page).getByRole('checkbox'))
  await setMode(page, 'Live')
  await check(editor(page).locator('input.cm-lp-task'))
})

test('quick switcher and full-text search; no backlinks section', async ({ page }) => {
  await page.goto('/')
  if (isPhone(page)) {
    await openSidebar(page)
    await page.getByRole('button', { name: 'Open note…' }).click()
  } else await page.keyboard.press('Control+k')
  await page.getByPlaceholder('Note name…').fill('сырн')
  await expect(page.getByRole('dialog').getByRole('option').first()).toContainText('Сырники')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/%D0%A1%D1%8B%D1%80%D0%BD%D0%B8%D0%BA%D0%B8\.md$/)

  await openSidebar(page)
  await page.getByRole('tab', { name: 'Search' }).click()
  await page.getByRole('searchbox', { name: 'Search' }).fill('SECRET_MARKER')
  await expect(page.getByTestId('search-results')).toContainText('Nothing found')
  await page.getByRole('searchbox', { name: 'Search' }).fill('ГОВЯЖИЙ основа')
  await expect(page.getByTestId('search-results').getByRole('link').first()).toContainText('Борщ')
  await page.getByTestId('search-results').getByRole('link').first().click()
  await expect(preview(page).getByRole('heading', { name: 'Борщ' })).toBeVisible()

  await open(page, 'Кухня/Бульон.md', 'Read')
  // The reading view ends with the note: no list of the notes that link here.
  await expect(preview(page).getByRole('heading', { name: 'Бульон' })).toBeVisible()
  await expect(page.getByText('Linked from')).toHaveCount(0)
})

test('create, rename and delete a note', async ({ page }, info) => {
  const dir = unique(info, 'ops')
  writeExternal(`${dir}/keep.md`, 'keep\n')
  await page.goto('/v/' + dir.split('/').map(encodeURIComponent).join('/'))
  await page.getByRole('main').getByRole('button', { name: 'New note' }).click()
  await page.getByLabel('Note name').fill('Новая заметка')
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click()
  await expect(page).toHaveURL(/%D0%9D%D0%BE%D0%B2%D0%B0%D1%8F%20%D0%B7%D0%B0%D0%BC%D0%B5%D1%82%D0%BA%D0%B0\.md$/)
  const created = `${dir}/Новая заметка.md`
  expect(disk(created)).toBe('')
  await page.locator('.cm-content').click()
  await page.keyboard.type('hello')
  await expectSaved(page, created, 'hello')

  // A name that differs only by case is refused.
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Rename or move' }).click()
  await page.getByLabel('New path').fill(`${dir}/KEEP.md`)
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  await expect(page.getByRole('alert')).toContainText('already exists')
  expect(disk(`${dir}/keep.md`)).toBe('keep\n')

  // Move into a folder that does not exist yet.
  await page.getByLabel('New path').fill(`${dir}/sub/Renamed.md`)
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  await expect(page).toHaveURL(/sub\/Renamed\.md$/)
  expect(disk(`${dir}/sub/Renamed.md`)).toBe('hello')
  expect(() => disk(created)).toThrow()

  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect.poll(() => { try { disk(`${dir}/sub/Renamed.md`); return true } catch { return false } }).toBe(false)
  expect(disk(`${dir}/keep.md`)).toBe('keep\n')
})

test('the interface switches between English, Russian and Ukrainian', async ({ page }) => {
  await page.goto('/v/index.md')
  await openSidebar(page)
  await page.getByLabel('Language').selectOption('ru')
  await expect(page.getByRole('tab', { name: 'Файлы' })).toBeVisible()
  await page.getByLabel('Язык').selectOption('uk')
  await expect(page.getByRole('tab', { name: 'Пошук' })).toBeVisible()
  await page.reload()
  await openSidebar(page)
  await expect(page.getByRole('tab', { name: 'Пошук' })).toBeVisible()
  await page.getByLabel('Мова').selectOption('en')
})

test('the page never scrolls sideways', async ({ page }, info) => {
  const rel = unique(info, 'wide.md')
  writeExternal(rel, '# ' + 'verylongword'.repeat(30) + '\n\n| a | b | c | d | e | f |\n|---|---|---|---|---|---|\n| ' + 'wide cell '.repeat(8) + ' | 2 | 3 | 4 | 5 | 6 |\n\n```\n' + 'x'.repeat(400) + '\n```\n\nhttps://example.invalid/' + 'a'.repeat(300) + '\n')
  for (const mode of ['Read', 'Edit'] as const) {
    await open(page, rel, mode)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow, mode).toBeLessThanOrEqual(0)
  }
})

test('clicking a folder name opens it; clicking it again closes it', async ({ page }) => {
  await page.goto('/')
  await openSidebar(page)
  const tree = page.getByRole('list', { name: 'Files' })
  const folder = tree.getByRole('link', { name: 'Verses', exact: true })
  await folder.click()
  await expect(tree.getByRole('link', { name: 'Осень' })).toBeVisible()
  await expect(page).toHaveURL(/\/v\/Verses$/)
  await folder.click()
  await expect(tree.getByRole('link', { name: 'Осень' })).toHaveCount(0)
  await folder.click()
  await expect(tree.getByRole('link', { name: 'Осень' })).toBeVisible()
})

test('renaming a note updates the links that point to it', async ({ page }, info) => {
  const dir = unique(info, 'relink')
  // Unique in the whole vault, so that the bare name is enough as a link.
  const name = `New name ${info.project.name}`
  const linker = '# Links\n\n[[Target]] and [[Target#Part|shown]]\n![[Target]]\n`[[Target]]` stays, [[Other]] stays\n'
  writeExternal(`${dir}/Target.md`, '# Target\n')
  writeExternal(`${dir}/Other.md`, 'x\n')
  writeExternal(`${dir}/linker.md`, linker)
  await open(page, `${dir}/Target.md`, 'Read')
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Rename or move' }).click()
  await page.getByLabel('New path').fill(`${dir}/${name}.md`)
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(name) + '\\.md$'))
  await expect(page.getByRole('status').filter({ hasText: 'Links updated: 3, in notes: 1' })).toBeVisible()
  expect(disk(`${dir}/linker.md`)).toBe(linker.replace('[[Target]] and [[Target#Part|shown]]\n![[Target]]', `[[${name}]] and [[${name}#Part|shown]]\n![[${name}]]`))
  expect(disk(`${dir}/${name}.md`)).toBe('# Target\n')
  expect(disk(`${dir}/Other.md`)).toBe('x\n')
})

test('rename a folder (links follow), then delete it', async ({ page }, info) => {
  const dir = unique(info, 'fold')
  writeExternal(`${dir}/old/a.md`, 'a links to [[b]]\n')
  writeExternal(`${dir}/old/b.md`, 'b\n')
  writeExternal(`${dir}/old/deep/c.md`, 'c\n')
  writeExternal(`${dir}/ref.md`, `by path [[${dir}/old/a]], by name [[b]]\n`)
  const url = (p: string) => '/v/' + p.split('/').map(encodeURIComponent).join('/')
  await page.goto(url(`${dir}/old`))
  await expect(page.getByRole('main').getByRole('link', { name: 'deep' })).toBeVisible()

  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Rename or move' }).click()
  await page.getByLabel('New path').fill(`${dir}/Новая папка`)
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  await expect(page).toHaveURL(/%D0%9D%D0%BE%D0%B2%D0%B0%D1%8F%20%D0%BF%D0%B0%D0%BF%D0%BA%D0%B0$/)
  expect(disk(`${dir}/Новая папка/deep/c.md`)).toBe('c\n')
  expect(exists(`${dir}/old`)).toBe(false)
  // The path link is rewritten (to the bare name, which is unique); the bare-name link needed nothing.
  await expect.poll(() => disk(`${dir}/ref.md`)).toBe('by path [[a]], by name [[b]]\n')
  expect(disk(`${dir}/Новая папка/a.md`)).toBe('a links to [[b]]\n')

  // A file appears after the tree was drawn: the confirmed count is stale, nothing is deleted.
  await expect(page.getByRole('main').getByRole('link', { name: 'deep' })).toBeVisible()
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await expect(page.getByRole('dialog')).toContainText('files: 3')
  fs.writeFileSync(abs(`${dir}/Новая папка/.late-arrival`), 'x')
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('does not show')
  expect(disk(`${dir}/Новая папка/a.md`)).toBe('a links to [[b]]\n')
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  fs.unlinkSync(abs(`${dir}/Новая папка/.late-arrival`))

  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect.poll(() => exists(`${dir}/Новая папка`)).toBe(false)
  await expect(page).toHaveURL(new RegExp(dir.split('/').pop()! + '$'))
  expect(disk(`${dir}/ref.md`)).toBe('by path [[a]], by name [[b]]\n')
  // The folder is intact in the safety store.
  const kept = fs.readdirSync(SAFETY).filter((n) => n.endsWith('-folder')).some((n) => fs.existsSync(`${SAFETY}/${n}/deep/c.md`) && fs.readFileSync(`${SAFETY}/${n}/a.md`, 'utf8') === 'a links to [[b]]\n')
  expect(kept).toBe(true)
})

test('an embedded note is shown in place; its checkboxes cannot change the host note', async ({ page }, info) => {
  const dir = unique(info, 'embed')
  const part = `Part ${info.project.name}`
  const host = `# Host\n\n- [ ] host task\n\n![[${part}]]\n\n![[${part}#Second]]\n\n![[${part}#^note1]]\n\n![[${part}#Missing]]\n`
  writeExternal(`${dir}/${part}.md`, '---\nk: v\n---\n# First\n\n- [ ] embedded task\n\n## Second\n\nsecond text\n\nA remark. ^note1\n')
  writeExternal(`${dir}/Host.md`, host)
  await open(page, `${dir}/Host.md`, 'Read')
  const embeds = preview(page).locator('.embed-note')
  await expect(embeds).toHaveCount(3)
  await expect(embeds.nth(0)).toContainText('embedded task')
  await expect(embeds.nth(0)).not.toContainText('k: v')
  await expect(embeds.nth(1)).toContainText('second text')
  await expect(embeds.nth(1)).not.toContainText('embedded task')
  await expect(embeds.nth(2)).toContainText('A remark.')
  await expect(embeds.nth(2)).not.toContainText('note1')
  await expect(embeds.nth(2)).not.toContainText('second text')
  // A missing section stays a link.
  await expect(preview(page).locator('a.embed:visible')).toHaveCount(1)

  // The embedded checkbox is inert; the host's own checkbox works.
  await expect(embeds.nth(0).getByRole('checkbox')).toBeDisabled()
  await embeds.nth(0).getByRole('checkbox').click({ force: true })
  await page.waitForTimeout(1500)
  expect(disk(`${dir}/Host.md`)).toBe(host)
  expect(disk(`${dir}/${part}.md`)).toContain('- [ ] embedded task')
  await preview(page).getByRole('checkbox').first().click()
  await expectSaved(page, `${dir}/Host.md`, host.replace('- [ ] host task', '- [x] host task'))
  await expect(embeds).toHaveCount(3)

  // A change in the embedded note shows up without a reload.
  writeExternal(`${dir}/${part}.md`, '# First\n\nrewritten by another program\n')
  await expect(preview(page).locator('.embed-note').first()).toContainText('rewritten by another program')

  await preview(page).locator('.embed-title').first().click()
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(part) + '\\.md$'))
})

test('the text can use the full width of a large screen', async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) < 1024, 'the switch is for large screens')
  await page.setViewportSize({ width: 2200, height: 1000 })
  for (const mode of ['Read', 'Edit'] as const) {
    await open(page, 'Кухня/Борщ.md', mode)
    const text = mode === 'Read' ? preview(page) : page.locator('.cm-content')
    const narrow = (await text.boundingBox())!.width
    expect(narrow).toBeLessThan(900)
    await page.getByRole('button', { name: 'Full width' }).click()
    await expect.poll(async () => (await text.boundingBox())!.width).toBeGreaterThan(1700)
    await page.reload() // the choice is remembered
    await expect.poll(async () => (await text.boundingBox())!.width).toBeGreaterThan(1700)
    await page.getByRole('button', { name: 'Full width' }).click()
    await expect.poll(async () => (await text.boundingBox())!.width).toBeLessThan(900)
  }
})
