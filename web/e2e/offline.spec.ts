import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { TOKEN } from './env'
import { abs, disk, editor, exists, href, isPhone, login, open, pdf, png, preview, sha, status, typeAtEnd, unique, writeExternal } from './helpers'

// The offline mode: the vault kept on the device, the app starting without
// the server, and changes made meanwhile reaching the disk afterwards the
// same way every save does. Results are checked on disk byte for byte.

test.beforeEach(async ({ page }) => login(page))

/** Fails the test on a page error or a dialog. Unlike watchForTrouble it
 *  lets failed requests pass: without the server they are the point. */
function watch(page: Page): string[] {
  const trouble: string[] = []
  page.on('pageerror', (e) => trouble.push('pageerror: ' + e.message))
  page.on('dialog', (d) => {
    trouble.push('dialog: ' + d.message())
    void d.dismiss()
  })
  return trouble
}

/** On a phone the sidebar is a drawer that is slid off the screen when closed. */
const drawerOpen = async (page: Page) => ((await page.getByTestId('offline-switch').boundingBox())?.x ?? -1) >= 0
const sidebar = async (page: Page) => {
  if (isPhone(page) && !(await drawerOpen(page))) {
    await page.getByTestId('menu-button').click()
    await expect.poll(() => drawerOpen(page)).toBe(true)
  }
}
const closeSidebar = async (page: Page) => {
  if (isPhone(page) && (await drawerOpen(page))) {
    await page.getByRole('button', { name: 'Close' }).click()
    await expect.poll(() => drawerOpen(page)).toBe(false)
  }
}

/** Turns "Available offline" on and waits for the whole vault to arrive. */
async function enable(page: Page) {
  await sidebar(page)
  await page.getByTestId('offline-switch').check()
  await expect(page.getByTestId('offline-status')).toHaveAttribute('data-state', 'ready', { timeout: 30_000 })
  await closeSidebar(page)
}

/** What this origin keeps in the browser. */
const kept = (page: Page) =>
  page.evaluate(async () => ({
    workers: (await navigator.serviceWorker.getRegistrations()).length,
    caches: await caches.keys(),
    databases: (await indexedDB.databases()).map((d) => d.name).sort(),
    flag: localStorage.getItem('svitok.offline'),
  }))

const goOffline = async (page: Page) => {
  await page.context().setOffline(true)
  await expect.poll(() => page.evaluate(() => fetch('/api/session').then(() => 'up', () => 'down'))).toBe('down')
}
const goOnline = (page: Page) => page.context().setOffline(false)
const pending = (page: Page) => page.getByTestId('pending')

test('nothing is kept on the device unless the switch is on', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  await open(page, 'Verses/Осень.md')
  expect(await kept(page)).toEqual({ workers: 0, caches: [], databases: [], flag: null })
})

test('with the switch on, the app starts and reads without the server', async ({ page }, info) => {
  const trouble = watch(page)
  const rel = unique(info, 'read.md')
  writeExternal(rel, '# Kept on the device\n\nfindable-' + info.project.name + ' text and a link to [[Осень]]\n')
  await page.goto('/')
  await enable(page)
  const k = await kept(page)
  expect(k.workers).toBe(1)
  expect(k.databases).toContain('svitok-mirror')

  await goOffline(page)
  await page.reload()
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  await page.goto(href(rel))
  await expect(preview(page).getByRole('heading', { name: 'Kept on the device' })).toBeVisible()

  // Search comes from the copy.
  await sidebar(page)
  await page.getByRole('tab', { name: 'Search' }).click()
  await page.getByRole('searchbox', { name: 'Search' }).fill('FINDABLE-' + info.project.name)
  await expect(page.getByTestId('search-results').getByRole('link')).toHaveCount(1)
  await page.getByRole('searchbox', { name: 'Search' }).fill('SECRET_MARKER')
  await expect(page.getByTestId('search-results')).toContainText('Nothing found')
  await page.getByRole('tab', { name: 'Files' }).click()
  await closeSidebar(page)
  await page.goto(href('Verses/Осень.md'))
  // Another note opens from the copy too, and ends with its own text: no
  // list of the notes that link here.
  await expect(preview(page)).toContainText('Унылая пора')
  await expect(page.getByText('Linked from')).toHaveCount(0)
  expect(trouble).toEqual([])
})

test('an edit made without the server survives a restart and reaches the disk', async ({ page }, info) => {
  const trouble = watch(page)
  const rel = unique(info, 'edit.md')
  const before = '---\ntitle:  "spacing  kept"\n---\nfirst\r\nsecond\n\ttabbed\n'
  writeExternal(rel, before)
  await page.goto('/')
  await enable(page)
  await open(page, rel, 'Edit')
  await goOffline(page)
  await typeAtEnd(page, 'typed offline')
  await expect(status(page)).toHaveAttribute('data-state', 'local', { timeout: 15_000 })
  expect(disk(rel)).toBe(before)

  // Close and start again, still without the server: the text is there.
  await page.reload()
  await expect(editor(page)).toContainText('typed offline')
  await expect(status(page)).toHaveAttribute('data-state', 'local', { timeout: 15_000 })
  await typeAtEnd(page, ' and more')
  await goOnline(page)
  await expect.poll(() => disk(rel), { timeout: 20_000 }).toBe(before + 'typed offline and more')
  await expect(status(page)).toHaveAttribute('data-state', 'saved')
  await expect(pending(page)).toHaveCount(0)
  expect(trouble).toEqual([])
})

/** Leaves the open note without loading a page: a page load would make the
 *  closing page send its text on the way out, and that one request gets
 *  past the test's simulated loss of network. */
async function leaveInApp(page: Page) {
  await page.getByRole('navigation', { name: 'Path' }).getByRole('link').first().click()
  await expect(page).toHaveURL(/\/$/)
}

const BASE = 'alpha\nbeta\ngamma\ndelta\n'

/** Opens a note, cuts the network and appends a line. */
async function editOffline(page: Page, rel: string, text: string) {
  await open(page, rel, 'Edit')
  await goOffline(page)
  await typeAtEnd(page, text)
  await expect(status(page)).toHaveAttribute('data-state', 'local', { timeout: 15_000 })
}

test('a note edited without the server and changed elsewhere meanwhile is merged when the server is back', async ({ page }, info) => {
  const trouble = watch(page)
  const rel = unique(info, 'merge.md')
  writeExternal(rel, BASE)
  await page.goto('/')
  await enable(page)
  await editOffline(page, rel, 'epsilon (offline)')
  await leaveInApp(page) // no dialog: the text is kept on the device
  await sidebar(page)
  await expect(pending(page).locator('li')).toHaveCount(1)
  await closeSidebar(page)
  expect(disk(rel)).toBe(BASE)

  writeExternal(rel, 'ALPHA (another program)\nbeta\ngamma\ndelta\n')
  await goOnline(page)
  await expect.poll(() => disk(rel), { timeout: 20_000 }).toBe('ALPHA (another program)\nbeta\ngamma\ndelta\nepsilon (offline)')
  await expect(page.getByRole('status').filter({ hasText: 'after merging' })).toBeVisible()
  await sidebar(page)
  await expect(pending(page)).toHaveCount(0)
  expect(trouble).toEqual([])
})

test('when both sides changed the same line nothing is written until the user decides', async ({ page }, info) => {
  const trouble = watch(page)
  const rel = unique(info, 'conflict.md')
  writeExternal(rel, BASE)
  await page.goto('/')
  await enable(page)
  await open(page, rel, 'Edit')
  await goOffline(page)
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('mine ')
  await expect(status(page)).toHaveAttribute('data-state', 'local', { timeout: 15_000 })
  await leaveInApp(page)

  const theirs = 'theirs alpha\nbeta\ngamma\ndelta\n'
  writeExternal(rel, theirs)
  await goOnline(page)
  await sidebar(page)
  await expect(pending(page).locator('li[data-state="conflict"]')).toHaveCount(1, { timeout: 20_000 })
  expect(disk(rel)).toBe(theirs)

  // Opening it shows the usual conflict view, from my text and the version it started from.
  await pending(page).getByRole('link').click()
  await expect(page.getByRole('heading', { name: 'The file changed on disk while you were editing' })).toBeVisible()
  expect(disk(rel)).toBe(theirs)
  await page.getByRole('button', { name: /Keep mine/ }).first().click()
  await expect.poll(() => disk(rel), { timeout: 10_000 }).toBe('mine alpha\nbeta\ngamma\ndelta\n')
  await sidebar(page)
  await expect(pending(page)).toHaveCount(0)
  expect(trouble).toEqual([])
})

test('a note created without the server appears on disk when the server is back', async ({ page }, info) => {
  const trouble = watch(page)
  const rel = unique(info, 'made-offline.md')
  writeExternal(unique(info, 'sibling.md'), 'so that the folder exists\n')
  await page.goto('/')
  await enable(page)
  await goOffline(page)
  await sidebar(page)
  await page.getByRole('button', { name: 'New note' }).first().click()
  await page.getByRole('dialog').getByRole('textbox').fill(rel)
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click()
  await expect(editor(page)).toBeVisible()
  await closeSidebar(page)
  await editor(page).click()
  await page.keyboard.type('written with no server')
  await expect(status(page)).toHaveAttribute('data-state', 'local', { timeout: 15_000 })
  expect(exists(rel)).toBe(false)
  await sidebar(page)
  await expect(pending(page).locator('li[data-kind="create"]')).toHaveCount(1)
  await closeSidebar(page)

  // A folder that does not exist yet cannot be made without the server.
  await sidebar(page)
  await page.getByRole('button', { name: 'New note' }).first().click()
  await page.getByRole('dialog').getByRole('textbox').fill('no-such-folder-' + info.project.name + '/x')
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('folder that already exists')
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await closeSidebar(page)

  await goOnline(page)
  await expect.poll(() => exists(rel) && disk(rel), { timeout: 20_000 }).toBe('written with no server')
  await expect(status(page)).toHaveAttribute('data-state', 'saved')
  expect(trouble).toEqual([])
})

test('a note deleted without the server is deleted when the server is back, unless it changed', async ({ page }, info) => {
  const trouble = watch(page)
  const gone = unique(info, 'delete-me.md')
  const kept = unique(info, 'delete-me-not.md')
  writeExternal(gone, BASE)
  writeExternal(kept, BASE)
  await page.goto('/')
  await enable(page)
  await goOffline(page)
  for (const rel of [gone, kept]) {
    await page.goto(href(rel))
    await expect(status(page)).toBeVisible()
    await page.getByRole('button', { name: 'Actions', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Delete' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
  await sidebar(page)
  await expect(pending(page).locator('li[data-kind="delete"]')).toHaveCount(2)
  expect(exists(gone)).toBe(true)

  await closeSidebar(page)

  writeExternal(kept, BASE + 'changed by another program\n')
  await goOnline(page)
  await expect.poll(() => exists(gone), { timeout: 20_000 }).toBe(false)
  await expect(page.getByRole('status').filter({ hasText: 'Not deleted' })).toBeVisible()
  expect(disk(kept)).toBe(BASE + 'changed by another program\n')
  await sidebar(page)
  await expect(pending(page)).toHaveCount(0)
  expect(trouble).toEqual([])
})

/** How many notes and unsent changes the device holds. */
const held = (page: Page) =>
  page.evaluate(async () => {
    const count = (db: string, store: string) =>
      new Promise<number>((resolve) => {
        const r = indexedDB.open(db)
        r.onerror = () => resolve(-1)
        r.onsuccess = () => {
          if (!r.result.objectStoreNames.contains(store)) {
            r.result.close()
            resolve(0)
            return
          }
          const q = r.result.transaction(store).objectStore(store).count()
          q.onsuccess = () => {
            r.result.close()
            resolve(q.result)
          }
        }
      })
    return { notes: await count('svitok-mirror', 'files'), unsent: await count('svitok-outbox', 'entries'), raw: (await caches.keys()).includes('svitok-raw') }
  })

test('attachments are kept as the server sent them, sandbox header included', async ({ page }, info) => {
  const rel = unique(info, 'pic.svg')
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>document.title = "ran"</script><rect width="4" height="4"/></svg>'
  writeExternal(rel, svg)
  await page.goto('/')
  await enable(page)
  await goOffline(page)
  const got = await page.evaluate(async (url) => {
    const res = await fetch(url)
    return { status: res.status, csp: res.headers.get('content-security-policy'), type: res.headers.get('content-type'), body: await res.text() }
  }, '/api/raw?path=' + encodeURIComponent(rel))
  expect(got.status).toBe(200)
  expect(got.body).toBe(svg)
  expect(got.csp).toContain('sandbox')
  expect(got.type).toBe('image/svg+xml')
  // No other /api/ answer is ever kept by the worker.
  const other = await page.evaluate(() => fetch('/api/tree').then((r) => r.status, () => 'no answer'))
  expect(other).toBe('no answer')
})

test('a picture in a note is shown without the server, from the one copy kept of its file', async ({ page }, info) => {
  const trouble = watch(page)
  const pic = unique(info, 'kept picture.png')
  const note = unique(info, 'kept-picture.md')
  writeExternal(pic, png(10, 10))
  writeExternal(note, `![[${path.basename(pic)}]]\n`)
  await page.goto('/')
  await enable(page)
  await page.goto(href(note))
  const img = preview(page).locator('img.embed-img')
  const width = () => img.evaluate((el: HTMLImageElement) => (el.complete ? el.naturalWidth : 0))
  await expect.poll(width).toBe(10)
  // The file changes, and the page asks for it by a new address.
  fs.writeFileSync(abs(pic), png(20, 10))
  await expect.poll(width).toBe(20)
  // The copy is still named by the file alone, as the sync names it.
  const copies = () =>
    page.evaluate(async (rel) => {
      const keys = await (await caches.open('svitok-raw')).keys()
      return keys.map((r) => new URL(r.url)).filter((u) => u.searchParams.get('path') === rel).map((u) => u.search)
    }, pic)
  expect(await copies()).toEqual(['?path=' + encodeURIComponent(pic)])
  await goOffline(page)
  await page.reload()
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  await page.goto(href(note))
  await expect.poll(width).toBe(20)
  expect(await copies()).toEqual(['?path=' + encodeURIComponent(pic)])
  // The same copy answers a download, whatever version the link names:
  // the width is read from the bytes of the answer.
  const downloaded = (v = '') =>
    page.evaluate(
      (url) => fetch(url).then(async (r) => (r.ok ? new DataView(await r.arrayBuffer()).getUint32(16) : r.status), () => 'no answer'),
      `/api/raw?path=${encodeURIComponent(pic)}&download=1${v}`,
    )
  expect(await downloaded()).toBe(20)
  expect(await downloaded('&v=abc.1')).toBe(20)
  expect(trouble).toEqual([])
})

test('a PDF is drawn without the server: its bytes, and the scripts that draw it, are on the device', async ({ page }, info) => {
  const trouble = watch(page)
  const rel = unique(info, 'kept.pdf')
  writeExternal(rel, pdf(2))
  await page.goto('/')
  await enable(page)
  // Never opened while the server was there: the viewer's scripts come
  // from the worker's cache like the rest of the app.
  await goOffline(page)
  await page.reload()
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  await page.goto(href(rel))
  const drawn = page.getByRole('main').locator('.pdf-page canvas')
  await expect(drawn).toHaveCount(2)
  const middle = await drawn.first().evaluate((el: HTMLCanvasElement) => [...el.getContext('2d')!.getImageData(el.width >> 1, el.height >> 1, 1, 1).data].join())
  expect(middle).toBe('0,0,255,255')
  expect(trouble).toEqual([])
})

test('a picture shown from the copy is asked for again when the server is back', async ({ page }, info) => {
  const trouble = watch(page)
  const pic = unique(info, 'behind.png')
  const note = unique(info, 'behind.md')
  const plain = '?path=' + encodeURIComponent(pic)
  writeExternal(pic, png(10, 10))
  writeExternal(note, `![[${path.basename(pic)}]]\n`)
  await page.goto('/')
  await enable(page)
  const copies = () =>
    page.evaluate(async (rel) => {
      const keys = await (await caches.open('svitok-raw')).keys()
      return keys.map((r) => new URL(r.url)).filter((u) => u.searchParams.get('path') === rel).map((u) => u.search)
    }, pic)
  // A copy an earlier worker stored under an address with a version, and
  // one made by a download.
  for (const more of ['&v=old.1', '&download=1']) {
    await page.evaluate((url) => caches.open('svitok-raw').then((c) => c.put(url, new Response('old'))), '/api/raw' + plain + more)
  }
  expect((await copies()).sort()).toEqual([plain, plain + '&download=1', plain + '&v=old.1'])

  // The file changes while the page shows something else. The page hears
  // of it; the connection is lost; the note is opened from what is kept.
  const listed = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/tree')
  fs.writeFileSync(abs(pic), png(20, 10))
  await listed
  await goOffline(page)
  await page.reload()
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  await page.goto(href(note))
  const img = preview(page).locator('img.embed-img')
  const width = () => img.evaluate((el: HTMLImageElement) => (el.complete ? el.naturalWidth : 0))
  await expect.poll(width).toBeGreaterThan(0)

  // Whatever the copy held, with the server back the page shows the file.
  await goOnline(page)
  await expect.poll(width, { timeout: 20_000 }).toBe(20)
  await expect.poll(async () => (await copies()).sort(), { timeout: 20_000 }).toEqual([plain, plain + '&download=1'])

  // A file that is gone loses its copies, whatever version was asked for.
  fs.rmSync(abs(pic))
  await expect.poll(() => page.evaluate((url) => fetch(url).then((r) => r.status), '/api/raw' + plain + '&download=1&v=abc.1')).toBe(404)
  expect(await copies()).toEqual([])
  expect(trouble).toEqual([])
})

test('signing out removes the copy; with unsent changes it asks first', async ({ page }, info) => {
  const rel = unique(info, 'signout.md')
  writeExternal(rel, BASE)
  await page.goto('/')
  await enable(page)
  expect((await held(page)).notes).toBeGreaterThan(20)
  await editOffline(page, rel, 'never sent')
  await leaveInApp(page)
  await sidebar(page)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('dialog')).toContainText('not been sent')
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  expect((await held(page)).unsent).toBe(1)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  expect(await held(page)).toEqual({ notes: 0, unsent: 0, raw: false })

  // The server was not told (no connection); it is told at the next start.
  await goOnline(page)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await expect.poll(async () => (await page.request.get('/api/session')).status()).toBe(401)
  expect(disk(rel)).toBe(BASE)
})

test('a session that ended while away costs the copy, not the unsent changes', async ({ page }, info) => {
  const rel = unique(info, 'expired.md')
  writeExternal(rel, BASE)
  await page.goto('/')
  await enable(page)
  await editOffline(page, rel, 'typed before the session ended')
  await leaveInApp(page)

  // Every session is ended on the server ("sign out on all devices" elsewhere).
  const res = await page.request.post('/api/logout-all', { headers: { 'X-Requested-With': 'svitok' }, data: {} })
  expect(res.status()).toBe(204)
  await goOnline(page)
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('login-unsent')).toBeVisible()
  await expect.poll(async () => (await held(page)).notes).toBe(0)
  expect((await held(page)).unsent).toBe(1)
  expect(disk(rel)).toBe(BASE)

  await login(page)
  await page.reload()
  await expect.poll(() => disk(rel), { timeout: 20_000 }).toBe(BASE + 'typed before the session ended')
  await expect.poll(async () => (await held(page)).unsent).toBe(0)
})

test('turning the switch off removes everything from the device', async ({ page }) => {
  await page.goto('/')
  await enable(page)
  expect((await kept(page)).workers).toBe(1)
  await sidebar(page)
  await page.getByTestId('offline-switch').uncheck()
  await expect(page.getByTestId('offline-status')).toHaveAttribute('data-state', 'off')
  await expect.poll(() => kept(page)).toEqual({ workers: 0, caches: [], databases: [], flag: null })
})

/** Loads a picture the way a note does; its width, or 0 if it did not load. */
const loadPicture = (page: Page, rel: string) =>
  page.evaluate(
    (url) =>
      new Promise<number>((done) => {
        const img = new Image()
        img.onload = () => done(img.naturalWidth)
        img.onerror = () => done(0)
        img.src = url
      }),
    '/api/raw?path=' + encodeURIComponent(rel),
  )

test('once the switch is off the page that is still open keeps nothing more', async ({ page }, info) => {
  const pic = unique(info, 'after-off.png')
  await page.goto('/')
  await enable(page)
  await sidebar(page)
  await page.getByTestId('offline-switch').uncheck()
  await expect(page.getByTestId('offline-status')).toHaveAttribute('data-state', 'off')
  await expect.poll(() => kept(page)).toEqual({ workers: 0, caches: [], databases: [], flag: null })

  // The worker is unregistered but goes on answering this page until it
  // is reloaded. A picture the page loads now must not be kept.
  writeExternal(pic, png(10, 10))
  expect(await loadPicture(page, pic)).toBe(10)
  expect((await kept(page)).caches).toEqual([])
  await page.reload()
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  expect(await kept(page)).toEqual({ workers: 0, caches: [], databases: [], flag: null })
})

/** Puts on the device what a build with the leak, or a tab caught in the
 *  middle of a sync, could leave there with the switch off. */
const leaveBehind = (page: Page) =>
  page.evaluate(async () => {
    await (await caches.open('svitok-raw')).put('/api/raw?path=left.png', new Response('left behind'))
    await new Promise<void>((done, fail) => {
      const r = indexedDB.open('svitok-mirror', 1)
      r.onupgradeneeded = () => {
        r.result.createObjectStore('files')
        r.result.createObjectStore('meta')
      }
      r.onsuccess = () => {
        const tx = r.result.transaction('files', 'readwrite')
        tx.objectStore('files').put({ path: 'left.md', content: 'left behind', hash: 'x', size: 11, mtimeNs: 1 }, 'left.md')
        tx.oncomplete = () => {
          r.result.close()
          done()
        }
      }
      r.onerror = () => fail(r.error)
    })
  })
const leftovers = async (page: Page) => {
  const k = await kept(page)
  return { caches: k.caches, databases: k.databases }
}

test('what was left on a device whose switch is off is removed when the page starts, at sign-out and at a 401', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  await leaveBehind(page)
  expect(await leftovers(page)).toEqual({ caches: ['svitok-raw'], databases: ['svitok-mirror'] })
  await page.reload()
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  await expect.poll(() => leftovers(page)).toEqual({ caches: [], databases: [] })

  // The session ends on the server: the page hears of it and is refused.
  await leaveBehind(page)
  const res = await page.request.post('/api/logout-all', { headers: { 'X-Requested-With': 'svitok' }, data: {} })
  expect(res.status()).toBe(204)
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => leftovers(page)).toEqual({ caches: [], databases: [] })

  // Signing out on purpose.
  await login(page)
  await page.reload()
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  await leaveBehind(page)
  await sidebar(page)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await expect.poll(() => leftovers(page)).toEqual({ caches: [], databases: [] })
})

test('after a sign-out and a sign-in on the same page attachments are kept again', async ({ page }, info) => {
  const pic = unique(info, 'again.png')
  writeExternal(pic, png(10, 10))
  await page.goto('/')
  await enable(page)
  const copyOf = (rel: string) =>
    page.evaluate(async (url) => ((await caches.has('svitok-raw')) ? !!(await (await caches.open('svitok-raw')).match(url)) : false), '/api/raw?path=' + encodeURIComponent(rel))
  expect(await copyOf(pic)).toBe(true)
  await sidebar(page)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  expect(await held(page)).toEqual({ notes: 0, unsent: 0, raw: false })

  await page.getByLabel('Access token').fill(TOKEN)
  await page.getByRole('button', { name: 'Sign in' }).click()
  // The pass that follows the sign-in brings the copy back. (The status
  // is no help here: it still says "ready" from before the sign-out.)
  await expect.poll(() => copyOf(pic), { timeout: 30_000 }).toBe(true)
  await expect.poll(async () => (await held(page)).notes, { timeout: 30_000 }).toBeGreaterThan(20)
  await goOffline(page)
  expect(await loadPicture(page, pic)).toBe(10)
})

/** What of the vault the device holds, looking inside the databases. */
const content = (p: Page) =>
  p.evaluate(async () => {
    const names = (await indexedDB.databases()).map((d) => d.name)
    let notes = 0
    let tree = false
    if (names.includes('svitok-mirror')) {
      ;[notes, tree] = await new Promise<[number, boolean]>((done) => {
        const r = indexedDB.open('svitok-mirror')
        r.onsuccess = () => {
          const db = r.result
          if (!db.objectStoreNames.contains('files') || !db.objectStoreNames.contains('meta')) {
            db.close()
            done([0, false])
            return
          }
          const tx = db.transaction(['files', 'meta'])
          const files = tx.objectStore('files').count()
          const listing = tx.objectStore('meta').get('tree')
          tx.oncomplete = () => {
            db.close()
            done([files.result, listing.result !== undefined])
          }
        }
        r.onerror = () => done([-1, false])
      })
    }
    return { caches: await caches.keys(), notes, tree, flag: localStorage.getItem('svitok.offline') }
  })

/** Lets the server answer the requests that match, and hands the answers
 *  to the page only when told to: they were allowed when they were asked. */
async function holdAnswers(page: Page, match: RegExp) {
  let release = () => {}
  const gate = new Promise<void>((done) => (release = done))
  let asked = 0
  let cut = false
  await page.route(match, async (route) => {
    if (cut) {
      await route.abort('internetdisconnected').catch(() => {})
      return
    }
    asked++
    const response = await route.fetch()
    await gate
    await route.fulfill({ response }).catch(() => {})
  })
  return {
    release: () => release(),
    asked: () => asked,
    /** From now on such a request gets no answer, as with the connection gone. */
    cut: () => void (cut = true),
  }
}

test('an answer that arrives after a sign-out is not kept, and the app does not start from it', async ({ page }, info) => {
  const rel = unique(info, 'late.md')
  writeExternal(rel, '# Late\n\ntext that arrives late\n')
  await page.goto('/')
  await enable(page)
  // A note and the file list are on their way when Sign out is clicked.
  const late = await holdAnswers(page, /\/api\/(tree$|file\?path=.*late\.md)/)
  await page.goto(href(rel))
  await expect.poll(late.asked).toBeGreaterThanOrEqual(1)
  await sidebar(page)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  expect(await held(page)).toEqual({ notes: 0, unsent: 0, raw: false })
  // The connection goes right then, so that no later refusal by the
  // server tidies up; the answers that were on their way still arrive.
  await page.context().setOffline(true)
  late.cut()
  late.release()
  await page.waitForTimeout(1500)
  expect(await content(page)).toMatchObject({ notes: 0, tree: false })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
})

test('an answer that arrives after the switch was turned off is not kept', async ({ page }, info) => {
  const rel = unique(info, 'late-off.md')
  writeExternal(rel, '# Late\n\ntext that arrives late\n')
  await page.goto('/')
  await enable(page)
  const late = await holdAnswers(page, /\/api\/(tree$|file\?path=.*late-off\.md)/)
  await page.goto(href(rel))
  await expect.poll(late.asked).toBeGreaterThanOrEqual(1)
  await sidebar(page)
  await page.getByTestId('offline-switch').uncheck()
  await expect(page.getByTestId('offline-status')).toHaveAttribute('data-state', 'off')
  late.release()
  await page.waitForTimeout(1500)
  expect(await content(page)).toEqual({ caches: [], notes: 0, tree: false, flag: null })
})

test('a sign-out in one tab stops a sync that runs in another, and nothing comes back', async ({ page, context }) => {
  await page.goto('/')
  await enable(page) // this tab does the syncing
  const other = await context.newPage()
  await other.goto('/')
  await expect(other.getByRole('list', { name: 'Files' })).toBeVisible()
  const late = await holdAnswers(page, /\/api\/tree\?hashes=1$/)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(late.asked).toBeGreaterThanOrEqual(1)
  await sidebar(other)
  await other.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(other.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  late.release()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await page.waitForTimeout(3000)
  expect(await content(page)).toMatchObject({ notes: 0, tree: false })
  expect((await held(page)).raw).toBe(false)
})

test('attachments kept by an earlier build are still shown without the server', async ({ page }, info) => {
  const pic = unique(info, 'earlier.png')
  writeExternal(pic, png(10, 10))
  await page.goto('/')
  await enable(page)
  // As an earlier build left the cache: with the files, without the mark.
  expect(await page.evaluate(() => caches.open('svitok-raw').then((c) => c.delete('/svitok-raw-kept')))).toBe(true)
  await goOffline(page)
  await page.reload()
  await expect(page.getByRole('list', { name: 'Files' })).toBeVisible()
  await expect.poll(() => loadPicture(page, pic)).toBe(10)
})

test('the switch turned off in one tab stops a sync that runs in another, and nothing comes back', async ({ page, context }, info) => {
  const note = unique(info, 'two-tabs.md')
  const pic = unique(info, 'two-tabs.png')
  await page.goto('/')
  await enable(page) // this tab does the syncing
  const other = await context.newPage()
  await other.goto('/')
  await expect(other.getByRole('list', { name: 'Files' })).toBeVisible()

  // A full pass starts here and waits for the listing; meanwhile the
  // switch is turned off in the other tab, and the vault gets new files.
  let asked = () => {}
  const waiting = new Promise<void>((done) => (asked = done))
  let release = () => {}
  const held2 = new Promise<void>((done) => (release = done))
  await page.route('**/api/tree?hashes=1', async (route) => {
    asked()
    await held2
    await route.continue()
  })
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await waiting
  await sidebar(other)
  await other.getByTestId('offline-switch').uncheck()
  await expect(other.getByTestId('offline-status')).toHaveAttribute('data-state', 'off')
  writeExternal(note, 'written after the switch was turned off\n')
  writeExternal(pic, png(10, 10))
  release()

  // Both tabs are still open and load pictures; time passes.
  expect(await loadPicture(page, pic)).toBe(10)
  expect(await loadPicture(other, pic)).toBe(10)
  await page.waitForTimeout(3000)
  expect(await content(other)).toEqual({ caches: [], notes: 0, tree: false, flag: null })
  expect(await content(page)).toEqual({ caches: [], notes: 0, tree: false, flag: null })
  // And after both were started again nothing at all is left.
  await page.reload()
  await other.reload()
  await expect(other.getByRole('list', { name: 'Files' })).toBeVisible()
  await expect.poll(() => kept(other)).toEqual({ workers: 0, caches: [], databases: [], flag: null })
})

test('renaming and folders need the server and say so', async ({ page }, info) => {
  const rel = unique(info, 'rename.md')
  writeExternal(rel, BASE)
  await page.goto('/')
  await enable(page)
  await open(page, rel)
  await goOffline(page)
  // The browser tells the page that the network is gone.
  await sidebar(page)
  await expect(page.getByText('No connection to the server')).toBeVisible({ timeout: 15_000 })
  await closeSidebar(page)
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Rename or move' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'needs a connection' })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(exists(rel)).toBe(true)
  expect(sha(fs.readFileSync(abs(rel)))).toBe(sha(BASE))
})
