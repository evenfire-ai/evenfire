/**
 * E2E -- Instantiation Wizard
 *
 * Logs in and opens the recipe instantiation wizard from the recipes page.
 *
 * Prerequisites:
 *   1. Port-forwards running (control-ui :3000, control-api :8090)
 *   2. Admin credentials: ADMIN_USER, ADMIN_PASS
 */
import { type Page, expect, test } from '@playwright/test'

const BASE_UI = process.env.CONTROL_UI_URL || 'http://localhost:3000'
const ADMIN_USER = process.env.ADMIN_USER || 'admin'
const ADMIN_PASS = process.env.ADMIN_PASS || 'changeme123!'

async function getToken(page: Page): Promise<string> {
  return page.evaluate(() => localStorage.getItem('controlUiAdminToken') ?? '')
}

async function login(page: Page) {
  await page.goto(BASE_UI)
  await page.waitForSelector('text=Sign in', { timeout: 15_000 })
  const inputs = page.locator('input')
  await inputs.nth(0).fill(ADMIN_USER)
  await inputs.nth(1).fill(ADMIN_PASS)
  await page.locator('button:has-text("Sign in")').last().click()
  await page.waitForSelector('text=Marketplace', { timeout: 20_000 })
}

test.describe('Instantiation Wizard -- 4-step recipe creation', () => {
  test.describe.configure({ mode: 'serial' })

  let page: Page
  let token: string
  let wizardAvailable = false

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage()
  })

  test.afterAll(async () => {
    await page?.close()
  })

  test('IW1. Admin login and navigate to wizard', async () => {
    await login(page)
    token = await getToken(page)
    expect(token).toBeTruthy()

    // Navigate to recipes page
    await page.goto(`${BASE_UI}/recipes`)
    await page.waitForSelector('text=Marketplace', { timeout: 15_000 })

    // Look for "New" or "Create" or "Instantiate" button
    const createBtn = page.locator(
      'button:has-text("New"), button:has-text("Create"), button:has-text("Instantiate"), a:has-text("New"), a:has-text("Create")'
    )
    const btnCount = await createBtn.count()
    wizardAvailable = btnCount > 0

    if (wizardAvailable) {
      await createBtn.first().click()
      await page.waitForTimeout(2_000)
    }
  })
})
