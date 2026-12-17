import { expect, test, type Page } from '@playwright/test'
import { TOKEN } from './env'
import { disk, editor, expectSaved, login, open, status, typeAtEnd, unique, watchForTrouble, writeExternal } from './helpers'

/**
 * A tab left open across an upgrade: the page on screen comes from one
 * build of the frontend, the server is another. Here the server stays and
 * the page's requests are rewritten to look like an older build's.
 */
type Old = 'build' | 'header'

async function makeStale(page: Page, how: Old) {
  await page.route('**/api/**', async (route) => {
    const headers = { ...route.request().headers() }
    if (how === 'build') {
      if (headers['x-svitok-build']) headers['x-svitok-build'] = '0123456789abcdef'
    } else {
      // A bundle from before the rename: another header value, no build id.
      delete headers['x-svitok-build']
      if (headers['x-requested-with']) headers['x-requested-with'] = 'vault-webui'
    }
    await route.continue({ headers })
  })
}

const banner = (page: Page) => page.getByTestId('stale-banner')

test('the page carries the build id and sends it with its requests', async ({ page }) => {
  const sent: string[] = []
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/session') sent.push(r.headers()['x-svitok-build'] ?? '')
  })
  await page.goto('/')
  await expect(page.getByLabel('Access token')).toBeVisible()
  const id = await page.locator('meta[name="svitok-build"]').getAttribute('content')
  expect(id).toMatch(/^[0-9a-f]{16}$/)
  expect(sent).toEqual([id])
  await expect(banner(page)).toHaveCount(0)
})

for (const how of ['build', 'header'] as Old[]) {
  test(`a stale sign-in page says it is stale, not that the token is wrong (${how})`, async ({ page }) => {
    await page.goto('/')
    await expect(page.getByLabel('Access token')).toBeVisible()
    await makeStale(page, how)

    for (const token of [TOKEN, 'definitely-wrong']) {
      await page.getByLabel('Access token').fill(token)
      await page.getByRole('button', { name: 'Sign in' }).click()
      await expect(banner(page)).toContainText('This page is out of date')
      // The banner is the only alert: no "Wrong token", no "Could not sign in".
      await expect(page.getByRole('alert')).toHaveCount(1)
      await expect(page.getByText('Wrong token')).toHaveCount(0)
      await expect(page.getByText('Could not sign in')).toHaveCount(0)
    }
    expect((await page.context().cookies()).find((c) => c.name === 'svitok_session')).toBeUndefined()

    // The reload gets the current page, which signs in.
    await page.unroute('**/api/**')
    await banner(page).getByRole('button', { name: 'Reload the page' }).click()
    await expect(page.getByLabel('Access token')).toBeVisible()
    await expect(banner(page)).toHaveCount(0)
    await page.getByLabel('Access token').fill(TOKEN)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('heading', { name: 'Vault' })).toBeVisible()
  })
}

test('a stale page opened on the sign-in form says so at once', async ({ page }) => {
  await makeStale(page, 'build')
  await page.goto('/')
  await expect(banner(page)).toContainText('Reload the page')
  await expect(page.getByText('Could not sign in')).toHaveCount(0)
})

test('a stale editor still saves the note, says it is stale and offers to copy the text', async ({ page, context }, info) => {
  const trouble = watchForTrouble(page)
  const rel = unique(info, 'stale-build.md')
  writeExternal(rel, 'saved line\n')
  await login(page)
  await open(page, rel, 'Edit')
  await typeAtEnd(page, 'first')
  await expectSaved(page, rel, 'saved line\nfirst')

  // Text typed around the upgrade is not lost: the save goes through, and
  // its answer is what tells the page that it is stale.
  await makeStale(page, 'build')
  await expect(banner(page)).toHaveCount(0)
  await typeAtEnd(page, ' and second')
  await expectSaved(page, rel, 'saved line\nfirst and second')
  await expect(banner(page)).toContainText('This page is out of date')
  await expect(banner(page)).toContainText('This note is still being saved')
  await typeAtEnd(page, '!')
  await expectSaved(page, rel, 'saved line\nfirst and second!')

  if (info.project.name !== 'iphone') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await banner(page).getByRole('button', { name: 'Copy the note text' }).click()
    await expect(page.getByText('The note text is copied')).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('saved line\nfirst and second!')
  }
  // Still signed in: a stale page is not an expired session.
  await expect(page.getByLabel('Access token')).toHaveCount(0)
  expect(trouble).toEqual([])
})

test('a page from before the build id cannot save: the text stays on screen and can be copied', async ({ page, context }, info) => {
  const rel = unique(info, 'stale-header.md')
  writeExternal(rel, 'saved line\n')
  await login(page)
  await open(page, rel, 'Edit')
  await makeStale(page, 'header')
  await typeAtEnd(page, 'not saved')
  await expect(banner(page)).toContainText('This page is out of date')
  await expect(status(page)).toHaveAttribute('data-state', 'error')
  await expect(page.getByText('Your text is kept here')).toBeVisible()
  expect(disk(rel)).toBe('saved line\n')
  await typeAtEnd(page, '!')
  await expect(editor(page)).toContainText('not saved!')
  if (info.project.name !== 'iphone') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await banner(page).getByRole('button', { name: 'Copy the note text' }).click()
    await expect(page.getByText('The note text is copied')).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('saved line\nnot saved!')
  }
  expect(disk(rel)).toBe('saved line\n')
})

test('a stale page that only reads is told as well', async ({ page }, info) => {
  const rel = unique(info, 'stale-read.md')
  writeExternal(rel, 'one\n')
  await login(page)
  await open(page, rel, 'Read')
  await expect(banner(page)).toHaveCount(0)
  await makeStale(page, 'build')
  // Another program changes the note; the page asks for the new version.
  writeExternal(rel, 'two\n')
  await expect(banner(page)).toContainText('This page is out of date')
})
