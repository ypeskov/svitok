import { expect, test } from '@playwright/test'
import { TOKEN } from './env'
import { login } from './helpers'

test('nothing is served without signing in', async ({ page, request }) => {
  for (const url of ['/api/tree', '/api/file?path=index.md', '/api/raw?path=index.md', '/api/search?q=vault', '/api/events']) {
    expect((await request.get(url)).status(), url).toBe(401)
  }
  await page.goto('/v/index.md')
  await expect(page.getByLabel('Access token')).toBeVisible()
  await expect(page.locator('aside')).toHaveCount(0)
})

test('sign in, sign out', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Access token').fill('definitely-wrong')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText('Wrong token.')

  await page.getByLabel('Access token').fill(TOKEN)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { name: 'Vault' })).toBeVisible()

  const cookies = await page.context().cookies()
  const session = cookies.find((c) => c.name === 'svitok_session')!
  expect(session.httpOnly).toBe(true)
  expect(session.sameSite).toBe('Strict')

  if ((page.viewportSize()?.width ?? 1000) < 768) await page.getByTestId('menu-button').click()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByLabel('Access token')).toBeVisible()
  expect((await page.request.get('/api/tree')).status()).toBe(401)
})

test('a session cookie alone cannot write: the request header is required', async ({ page }) => {
  await login(page)
  const res = await page.request.put('/api/file', { data: { path: 'e2e/csrf.md', content: 'x', base: '' } })
  expect(res.status()).toBe(403)
})
