import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type Page } from '@playwright/test'
import { DIR, PASSWORD, PASSWORD_URL } from './env'
import { isPhone, login } from './helpers'
import { freshCode } from './totp'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

test('the window title is the product name, so the home-screen app is called Svitok', async ({ page }) => {
  await login(page)
  await page.goto('/')
  await expect(page).toHaveTitle('Svitok')
  await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute('content', 'Svitok')
  await page.goto('/v/index.md')
  await expect(page).toHaveTitle('index · Svitok')
})

test('a session that ended by itself says so on the sign-in screen; signing out does not', async ({ page }) => {
  await login(page)
  await page.goto('/')
  await expect(page.locator('aside')).toHaveCount(1)
  // The session ends on the server while the page is away.
  expect((await page.request.post('/api/logout-all', { headers: { 'X-Requested-With': 'svitok' }, data: {} })).status()).toBe(204)
  await page.reload()
  await expect(page.getByTestId('login-session-ended')).toBeVisible()

  // A deliberate sign-out is not an ended session.
  await login(page)
  await page.reload()
  if (isPhone(page)) await page.getByTestId('menu-button').click()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByLabel('Access token')).toBeVisible()
  await expect(page.getByTestId('login-session-ended')).toHaveCount(0)
  await page.reload()
  await expect(page.getByLabel('Access token')).toBeVisible()
  await expect(page.getByTestId('login-session-ended')).toHaveCount(0)
})

// --- ended from the server: `vaultd sessions revoke-all` --------------------

async function signIn(page: Page) {
  await page.goto('/')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByLabel('Code from the authenticator app').fill(await freshCode())
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.locator('aside')).toHaveCount(1)
}

test.describe('ended from the server', () => {
  test.use({ baseURL: PASSWORD_URL })

  test('revoke-all sends open tabs to the sign-in screen, and says why', async ({ page, browser }) => {
    test.setTimeout(120_000)
    await signIn(page)
    const other = await browser.newContext({ baseURL: PASSWORD_URL, locale: 'en-US' })
    const page2 = await other.newPage()
    await signIn(page2)

    // The settings file of the password server, as `vaultd config` would
    // have written it; only the state folder matters to the command.
    const env = path.join(DIR + '-password', 'session-e2e.env')
    fs.writeFileSync(env, `VAULT_STATE_DIR=${path.join(DIR + '-password', 'state')}\n`, { mode: 0o600 })
    const list = execFileSync(path.join(repo, 'bin', 'vaultd'), ['sessions', env]).toString()
    expect(list).toMatch(/\d+ open sessions? in /)
    const out = execFileSync(path.join(repo, 'bin', 'vaultd'), ['sessions', 'revoke-all', env]).toString()
    expect(out).toMatch(/^Ended [1-9]\d* session/)

    // Both tabs, without being touched: the event stream ends with the session.
    for (const p of [page, page2]) {
      await expect(p.getByLabel('Password')).toBeVisible({ timeout: 20_000 })
      await expect(p.getByTestId('login-session-ended')).toBeVisible()
      expect((await p.request.get('/api/tree')).status()).toBe(401)
    }
    await other.close()

    // Signing in again works.
    await signIn(page)
  })
})
