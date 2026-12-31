/**
 * Control UI — Authentication flow tests
 *
 * Tests the login/logout lifecycle of the Clerum Control UI.
 * Prerequisites: make minikube-pf-all
 */
import { type Cookie, type Page, expect, test } from '@playwright/test'
import { adminSignInNameOn } from '../../helpers/adminLogin.js'
import { awaitPasswordPace } from '../helpers/password-pace'
import { CUI_AUTH, CUI_DASHBOARD } from '../helpers/selectors'

const ADMIN_USERNAME = process.env.TEST_ADMIN_USERNAME ?? 'admin'
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD ?? 'changeme123!'

// The session of the sign-in here. The sign-out ends this one, and never the session of the
// global setup, which the other files use.
let session: Cookie[] = []

async function signIn(page: Page) {
  await page.fill(CUI_AUTH.USERNAME_INPUT, await adminSignInNameOn(page, ADMIN_USERNAME))
  await page.fill(CUI_AUTH.PASSWORD_INPUT, ADMIN_PASSWORD)
  await awaitPasswordPace()
  await page.click(CUI_AUTH.SIGN_IN_BUTTON)
  await expect(page.locator(CUI_DASHBOARD.HEADING)).toBeVisible({ timeout: 15_000 })
  session = await page.context().cookies()
}

test.describe('Control UI — Auth', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('shows login form on initial load', async ({ page }) => {
    await expect(page.locator(CUI_AUTH.PAGE_HEADING)).toBeVisible()
    await expect(page.locator(CUI_AUTH.USERNAME_INPUT)).toBeVisible()
    await expect(page.locator(CUI_AUTH.PASSWORD_INPUT)).toBeVisible()
    await expect(page.locator(CUI_AUTH.SIGN_IN_BUTTON)).toBeVisible()
  })

  test('unauthenticated deep-link to a host detail page shows the login form, not host data', async ({
    page,
  }) => {
    // E2E_GUARDIAN_NAVIGATION: negative-route-guard — unauthenticated protected host detail
    await page.goto('/hosts/chatllm')
    await expect(page.locator(CUI_AUTH.USERNAME_INPUT)).toBeVisible()
    await expect(page.locator(CUI_AUTH.SIGN_IN_BUTTON)).toBeVisible()
    await expect(page.getByText('Agent: chatllm')).toHaveCount(0)
  })

  test("shows 'Forgot my password' flow and returns to sign in", async ({ page }) => {
    // The login page toggles between 'login' and 'forgot-password' modes
    // (control-ui/app/page.tsx); the old "Account creation" tab is gone.
    await expect(page.locator(CUI_AUTH.FORGOT_PASSWORD_LINK)).toBeVisible()
    await page.click(CUI_AUTH.FORGOT_PASSWORD_LINK)
    // Password-reset form shows different fields
    await expect(page.locator(CUI_AUTH.RESET_USERNAME_INPUT)).toBeVisible()
    await expect(page.locator(CUI_AUTH.SEND_RESET_BUTTON)).toBeVisible()
    // Back to sign in
    await page.click(CUI_AUTH.BACK_TO_SIGN_IN_LINK)
    await expect(page.locator(CUI_AUTH.USERNAME_INPUT)).toBeVisible()
  })

  test('sign in button is disabled when fields are empty', async ({ page }) => {
    await expect(page.locator(CUI_AUTH.SIGN_IN_BUTTON)).toBeDisabled()
  })

  test('shows error on invalid credentials', async ({ page }) => {
    test.setTimeout(60_000)
    await page.fill(CUI_AUTH.USERNAME_INPUT, await adminSignInNameOn(page, 'admin'))
    await page.fill(CUI_AUTH.PASSWORD_INPUT, 'wrong-password-12345')
    await awaitPasswordPace()
    await page.click(CUI_AUTH.SIGN_IN_BUTTON)
    await expect(page.locator(CUI_AUTH.ERROR_MESSAGE)).toBeVisible({
      timeout: 10_000,
    })
  })

  test('logs in with valid credentials and shows dashboard', async ({ page }) => {
    test.setTimeout(60_000)
    // Waits for the heading of the dashboard.
    await signIn(page)

    // All main tabs visible
    await expect(page.locator(CUI_DASHBOARD.TAB_AGENTS)).toBeVisible()
    await expect(page.locator(CUI_DASHBOARD.TAB_MARKETPLACE)).toBeVisible()
    await expect(page.locator(CUI_DASHBOARD.TAB_MCP_SERVERS)).toBeVisible()
    await expect(page.locator(CUI_DASHBOARD.TAB_CHANNELS)).toBeVisible()
    await expect(page.locator(CUI_DASHBOARD.TAB_MEMBERS_TEAMS)).toBeVisible()
  })

  test('login hint shows sign-in guidance without exposing a password', async ({ page }) => {
    // Wait for the auth page to fully render (React hydration)
    await page.locator(CUI_AUTH.USERNAME_INPUT).waitFor({ state: 'visible' })
    const pageText = await page.locator('main').textContent()
    // The second one with unified accounts, where an administrator is a member.
    expect(pageText).toMatch(
      /Sign in with (your configured operator account|the email address and password of your Evenfire account)\./
    )
    // Should NOT expose a hardcoded password like 'changeme123!' in the UI
    expect(pageText).not.toContain('changeme123!')
    expect(pageText).not.toContain('clerum-admin-2026')
  })

  test('logs out and returns to login form', async ({ page }) => {
    test.setTimeout(60_000)
    // With the session of the test above. Alone, or after a failure, it signs in itself.
    if (session.length > 0) {
      await page.context().addCookies(session)
      session = []
      // E2E_GUARDIAN_NAVIGATION: root-entry — the same first page, now with the session
      await page.goto('/')
      await expect(page.locator(CUI_DASHBOARD.HEADING)).toBeVisible({ timeout: 15_000 })
    } else {
      await signIn(page)
    }

    // Logout
    await page.click(CUI_DASHBOARD.SETTINGS_MENU_BUTTON)
    await page.click(CUI_DASHBOARD.LOGOUT_BUTTON)
    await expect(page.locator(CUI_AUTH.PAGE_HEADING)).toBeVisible({
      timeout: 10_000,
    })
    await expect(page.locator(CUI_AUTH.USERNAME_INPUT)).toBeVisible()
  })
})
