/**
 * Control UI — administrators with unified accounts: sign in, promote, demote, invite.
 *
 * It changes who administers, so it runs only when all four are given: an administrator
 * (ADMIN_EMAIL, TEST_ADMIN_PASSWORD) and a member with a password who is none
 * (E2E_PROMOTED_EMAIL, E2E_PROMOTED_PASSWORD). Afterwards the member is an ordinary member
 * again.
 *
 * 1. "promotes and demotes" needs an installation with unified accounts, and no mail.
 * 2. "invites" also needs the member registration service, which sends the mail. control-api
 *    does not say whether that is there. Set E2E_NO_MAIL=1 where it is not. Without that the
 *    test runs, and fails when the invitation cannot be sent.
 *
 * Both need CONTROL_UI_URL with localhost, or https. The default of the suite is 127.0.0.1,
 * because its stored session belongs to that host. The browser sends the Secure cookie of an
 * administrator there too, but the requests that a test makes itself get it only on localhost.
 *
 * A cluster of scripts/e2e/unified-identity-cutover.sh cannot send mail. After its last step,
 * when it was started with --keep, this runs the first test there. WORK is its --work-dir and
 * PROFILE its --profile. Each port-forward needs a terminal of its own.
 *
 *   kubectl --kubeconfig "$WORK/kubeconfig" --context "$PROFILE" -n control-plane \
 *     port-forward service/control-ui 3000:3000
 *   kubectl --kubeconfig "$WORK/kubeconfig" --context "$PROFILE" -n control-plane \
 *     port-forward deployment/control-api 8090:8090
 *
 *   cd tests/e2e/playwright
 *   ADMIN_EMAIL="$(cat "$WORK/private/secrets/admin-email")" \
 *   TEST_ADMIN_PASSWORD="$(cat "$WORK/private/secrets/password")" \
 *   E2E_PROMOTED_EMAIL="$(cat "$WORK/private/secrets/member-email")" \
 *   E2E_PROMOTED_PASSWORD="$(cat "$WORK/private/secrets/password")" \
 *   CONTROL_UI_URL=http://localhost:3000 E2E_NO_MAIL=1 \
 *     npx playwright test --project=control-ui unified-administrators
 */
import { type Browser, type Page, expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { awaitPasswordPace } from '../helpers/password-pace'
import { CUI_AUTH, CUI_DASHBOARD } from '../helpers/selectors'

const ADMINISTRATOR = {
  email: process.env.ADMIN_EMAIL ?? '',
  password: process.env.TEST_ADMIN_PASSWORD ?? '',
}
const MEMBER = {
  email: process.env.E2E_PROMOTED_EMAIL ?? '',
  password: process.env.E2E_PROMOTED_PASSWORD ?? '',
}
const API = '/control-api/api/v1/admin'
const NO_ADMINISTRATOR =
  'The email and password do not match an account that can sign in to Control UI.'

type Administrators = {
  admins: { id: string; email: string; adminGeneration: string }[]
  invitations: { id: string; email: string }[]
}

async function signIn(page: Page, { email, password }: typeof MEMBER) {
  // E2E_GUARDIAN_NAVIGATION: root-entry — the sign-in page is the first page of everybody
  await page.goto('/')
  await expect(page.getByLabel('Email')).toHaveAttribute('id', 'cu-login-user')
  await page.fill(CUI_AUTH.USERNAME_INPUT, email)
  await page.fill(CUI_AUTH.PASSWORD_INPUT, password)
  await awaitPasswordPace()
  const answer = page.waitForResponse(response => response.url().endsWith(`${API}/auth/login`))
  await page.click(CUI_AUTH.SIGN_IN_BUTTON)
  return (await answer).status()
}

async function signInElsewhere(browser: Browser, account: typeof MEMBER) {
  const { baseURL } = test.info().project.use
  const page = await (await browser.newContext({ baseURL })).newPage()
  return { page, status: await signIn(page, account) }
}

async function readAdministrators(page: Page): Promise<Administrators> {
  const answer = await page.request.get(`${API}/control-admins`)
  expect(answer.status()).toBe(200)
  return (await answer.json()) as Administrators
}

/**
 * Presses the button that asks, and then the one of its confirmation. After a promotion it
 * closes the question about the mail, which this test does not send.
 */
async function confirmChange(page: Page, change: 'promote' | 'demote') {
  const name = change === 'promote' ? /^Make administrator/ : /^Demote/
  await page.getByRole('button', { name }).click()
  const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog'))
  await expect(dialog).toContainText(MEMBER.email)
  const answer = page.waitForResponse(
    response => response.request().method() === 'POST' && response.url().endsWith(`/${change}`)
  )
  await dialog.getByRole('button', { name }).click()
  expect((await answer).status()).toBe(200)
  if (change === 'demote') return
  const question = page.getByRole('dialog', { name: /is an administrator now/ })
  await question.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(question).toBeHidden()
}

/** Does nothing when the test has demoted the member already. */
async function demoteAgain(page: Page) {
  const { admins } = await readAdministrators(page)
  for (const { id, adminGeneration } of admins.filter(({ email }) => email === MEMBER.email)) {
    const answer = await page.request.post(`${API}/users/${id}/demote`, {
      headers: { 'Idempotency-Key': randomUUID() },
      data: { observedGeneration: adminGeneration, confirm: { action: 'demote', userId: id } },
    })
    expect(answer.status()).toBe(200)
  }
}

async function cancelInvitation(page: Page, invited: string) {
  const { invitations } = await readAdministrators(page)
  for (const { id } of invitations.filter(({ email }) => email === invited)) {
    const answer = await page.request.delete(`${API}/control-admin-invitations/${id}`)
    expect(answer.status()).toBe(200)
  }
}

/** Playwright's list says that a test was skipped, and not why. Before the browser starts. */
function skipWhen(condition: boolean, reason: string) {
  test.beforeEach(() => {
    if (condition) console.log(`[skipped] ${test.info().title}: ${reason}`)
    test.skip(condition, reason)
  })
}

/**
 * What the running test has to take back, and what to do by hand when that fails. A hook does
 * it: that runs after a test that ran out of time too, and with a time limit of its own.
 */
let cleanUp: { run: () => Promise<void>; byHand: string } | null = null

/** Playwright's rule for a Secure cookie in the requests of a test (isLocalHostname). */
function requireHostWithSession() {
  const { baseURL = '' } = test.info().project.use
  const { protocol, hostname, port } = new URL(baseURL)
  if (protocol === 'https:' || /(^|\.)localhost$/.test(hostname)) return
  throw new Error(
    `CONTROL_UI_URL is ${baseURL}. There this test could not use the session that it gets, and ` +
      `could not take back what it changes. Set CONTROL_UI_URL=http://localhost:${port || 80}`
  )
}

test.describe('Control UI — administrators with unified accounts', () => {
  skipWhen(
    !ADMINISTRATOR.email || !ADMINISTRATOR.password || !MEMBER.email || !MEMBER.password,
    'needs ADMIN_EMAIL, TEST_ADMIN_PASSWORD, E2E_PROMOTED_EMAIL and E2E_PROMOTED_PASSWORD'
  )

  test.beforeEach(requireHostWithSession)

  test.afterEach(async () => {
    if (!cleanUp) return
    const { run, byHand } = cleanUp
    cleanUp = null
    await run().catch(error => {
      throw new Error(`The test could not clean up. ${byHand}\n${error}`)
    })
  })

  test('an administrator promotes and demotes', async ({ page, browser }) => {
    // Four sign-ins, with 13 seconds before each of them.
    test.setTimeout(240_000)

    expect(await signIn(page, ADMINISTRATOR)).toBe(200)
    await expect(page.locator(CUI_DASHBOARD.HEADING)).toBeVisible()

    // Before: the member is signed in nowhere, and the page does not say why.
    const before = await signInElsewhere(browser, MEMBER)
    expect(before.status).toBe(401)
    await expect(before.page.locator(CUI_AUTH.ERROR_MESSAGE)).toHaveText(NO_ADMINISTRATOR)

    // Promote the member. They sign in with the password that they have already.
    await page.click(CUI_DASHBOARD.TAB_USERS_TEAMS)
    await page.getByRole('tab', { name: /^Members/ }).click()
    await page.getByPlaceholder('Search members').fill(MEMBER.email)
    await page.getByRole('row').filter({ hasText: MEMBER.email }).click()
    cleanUp = {
      run: () => demoteAgain(page),
      byHand: `${MEMBER.email} can still be an administrator. Demote this person in Control UI.`,
    }
    await confirmChange(page, 'promote')
    const promoted = await signInElsewhere(browser, MEMBER)
    expect(promoted.status).toBe(200)
    await expect(promoted.page.locator(CUI_DASHBOARD.HEADING)).toBeVisible()

    // Demote them. That ends the session that they have, and they get no other one.
    await confirmChange(page, 'demote')
    await promoted.page.click(CUI_DASHBOARD.TAB_USERS_TEAMS)
    await expect(promoted.page.locator(CUI_AUTH.USERNAME_INPUT)).toBeVisible()
    expect((await signInElsewhere(browser, MEMBER)).status).toBe(401)
  })

  test.describe('with mail', () => {
    skipWhen(process.env.E2E_NO_MAIL === '1', 'E2E_NO_MAIL=1 says that nothing can send mail here')

    test('an administrator invites an address that nobody has', async ({ page }) => {
      // One sign-in, with 13 seconds before it.
      test.setTimeout(90_000)
      const invited = `e2e-invited-${randomUUID()}@example.test`

      expect(await signIn(page, ADMINISTRATOR)).toBe(200)
      await expect(page.locator(CUI_DASHBOARD.HEADING)).toBeVisible()

      cleanUp = {
        run: () => cancelInvitation(page, invited),
        byHand: `The invitation to ${invited} can still be open. Cancel it in Control UI.`,
      }
      await page.click(CUI_DASHBOARD.TAB_USERS_TEAMS)
      await page.getByRole('tab', { name: /^Admins/ }).click()
      await page.getByRole('button', { name: 'Invite admin' }).click()
      const lookup = page.waitForResponse(response => response.url().endsWith('/lookup'))
      await page.getByRole('textbox', { name: 'Email' }).fill(invited)
      await page.getByRole('button', { name: 'Continue' }).click()
      expect(await (await lookup).json()).toMatchObject({ kind: 'new_account' })
      const invitation = page.waitForResponse(response =>
        response.url().endsWith('/control-admin-invitations')
      )
      await page.getByRole('button', { name: /^Send invit/ }).click()
      expect(
        (await invitation).status(),
        'the invitation was not sent. Set E2E_NO_MAIL=1 where nothing can send mail'
      ).toBe(201)
      expect((await readAdministrators(page)).invitations.map(({ email }) => email)).toContain(
        invited
      )
    })
  })
})
