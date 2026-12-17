import { expect, test, type Page } from '@playwright/test'
import { PASSWORD, PASSWORD_URL } from './env'
import { currentStep, freshCode, totp } from './totp'

test.use({ baseURL: PASSWORD_URL })

async function fill(page: Page, password: string, code: string) {
  await page.getByLabel('Password').fill(password)
  await page.getByLabel('Code from the authenticator app').fill(code)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
}

test('password and one-time code: sign in, replay refused, sign out everywhere', async ({ page, browser }, info) => {
  test.setTimeout(120_000)
  await page.goto('/')
  await expect(page.getByLabel('Password')).toBeVisible()
  await expect(page.getByLabel('Access token')).toHaveCount(0)
  expect((await page.request.get('/api/tree')).status()).toBe(401)
  expect((await page.request.get('/api/tree', { headers: { Authorization: 'Bearer e2e-token-0123456789abcdef-e2e' } })).status()).toBe(401)

  // Right password, wrong code; wrong password, right code. Same answer.
  // Only in one project: failed attempts from one address are rate limited.
  if (info.project.name === 'desktop') {
    await fill(page, PASSWORD, '000000')
    await expect(page.getByRole('alert')).toHaveText('Wrong password or code.')
    await fill(page, 'not the password', totp(currentStep()))
    await expect(page.getByRole('alert')).toHaveText('Wrong password or code.')
    await expect(page.locator('aside')).toHaveCount(0)
  }

  const code = await freshCode()
  await fill(page, PASSWORD, code)
  await expect(page.getByRole('heading', { name: 'Vault' })).toBeVisible()

  // A second device signs in; the code just used is refused there.
  const other = await browser.newContext({ baseURL: PASSWORD_URL, locale: 'en-US' })
  const page2 = await other.newPage()
  await page2.goto('/')
  await fill(page2, PASSWORD, code)
  await expect(page2.getByRole('alert')).toHaveText('Wrong password or code.')
  await fill(page2, PASSWORD, await freshCode())
  await expect(page2.getByRole('heading', { name: 'Vault' })).toBeVisible()

  // The session survives a reload.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Vault' })).toBeVisible()

  // Sign out everywhere, from the first device.
  if ((page.viewportSize()?.width ?? 1000) < 768) await page.getByTestId('menu-button').click()
  await page.getByRole('button', { name: 'Sign out on all devices' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out on all devices' }).click()
  await expect(page.getByLabel('Password')).toBeVisible()
  expect((await page.request.get('/api/tree')).status()).toBe(401)
  expect((await page2.request.get('/api/tree')).status(), 'the second device must be signed out too').toBe(401)
  await other.close()
})
