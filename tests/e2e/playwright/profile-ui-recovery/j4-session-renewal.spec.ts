import { type Page, expect, test } from '@playwright/test'
import {
  EXPIRING_INVITEE,
  LOGOUT_MEMBER,
  RENEWAL_MEMBER,
  expectBrowserRoute,
  expireSessionToken,
  fetchMeWithCookie,
  holdRenewals,
  readControlApiMetrics,
  releaseRenewals,
  sessionCookieValue,
  signInThroughUi,
} from './journeys'

test.afterEach(async ({ page }) => {
  await releaseRenewals(page)
})

async function renewalsOf(page: Page, userId: string) {
  const { renewRequests } = await readControlApiMetrics(page)
  return renewRequests.filter(entry => entry.userId === userId).map(entry => entry.outcome)
}

/** Who renews and who waits for its turn, in every tab of the browser. */
const sessionLocks = (page: Page) =>
  page.evaluate(async () => {
    const { held = [], pending = [] } = await navigator.locks.query()
    return { held: held.length, pending: pending.length }
  })

test('J4 two tabs with an expired token renew it once and both keep the session', async ({
  page,
}) => {
  await page.goto('/')
  await signInThroughUi(page, RENEWAL_MEMBER.email, RENEWAL_MEMBER.password)
  await expect(page.getByRole('heading', { name: 'Social channels', exact: true })).toBeVisible()
  const other = await page.context().newPage()
  await other.goto('/')
  await expect(other.getByRole('heading', { name: 'Social channels', exact: true })).toBeVisible()
  const before = await renewalsOf(page, RENEWAL_MEMBER.id)

  const expired = await expireSessionToken(page)
  expect((await fetchMeWithCookie(page, expired)).status).toBe(401)
  // The page gives up on a held renewal after two tries of 4 s, so only what the other tab needs to
  // get in line happens in between.
  await holdRenewals(page)
  await page.reload({ waitUntil: 'commit' })
  await expect.poll(() => sessionLocks(other)).toEqual({ held: 1, pending: 0 })
  await other.reload({ waitUntil: 'commit' })
  await expect.poll(() => sessionLocks(page)).toEqual({ held: 1, pending: 1 })
  await releaseRenewals(page)

  for (const tab of [page, other]) {
    await expect(tab.getByRole('heading', { name: 'Social channels', exact: true })).toBeVisible()
    await expectBrowserRoute(tab, { pathname: '/channels/telegram' })
  }
  // A slow run may ask again for the answer that was held. That gives the same token.
  const renewals = (await renewalsOf(page, RENEWAL_MEMBER.id)).slice(before.length)
  expect(renewals.filter(outcome => outcome !== 'same-successor')).toEqual(['rotated'])
  const renewed = await sessionCookieValue(page)
  expect(renewed).toBeTruthy()
  expect(renewed).not.toBe(expired)
  expect(await fetchMeWithCookie(page, renewed!)).toMatchObject({
    status: 200,
    body: { id: RENEWAL_MEMBER.id },
  })
})

test('J4 signing out ends the session with a request sent in the click itself', async ({
  page,
}) => {
  await page.goto('/')
  await signInThroughUi(page, RENEWAL_MEMBER.email, RENEWAL_MEMBER.password)
  await expect(page.getByRole('heading', { name: 'Social channels', exact: true })).toBeVisible()
  const session = await sessionCookieValue(page)
  expect(session).toBeTruthy()
  const tab = await page.context().newPage()
  await tab.goto('/')
  const logOut = tab.locator('aside').getByRole('button', { name: 'Log out' })
  await expect(logOut).toBeVisible()
  expect((await fetchMeWithCookie(page, session!)).status).toBe(200)

  // The Next dev server drops a request whose connection closes while it is still resolving the
  // route, so the tab closes once the sign-out is answered. That does not help a late sign-out:
  // fetch is replaced in the same task as the click, so only what the click itself sends can count.
  const signedOut = tab.waitForResponse(
    response =>
      response.url().endsWith('/api/v1/auth/logout') && response.request().method() === 'POST',
    { timeout: 15_000 }
  )
  await logOut.evaluate((button: HTMLElement) => {
    button.click()
    window.fetch = () => new Promise(() => {})
  })
  await signedOut
  await tab.close()

  await expect.poll(async () => (await fetchMeWithCookie(page, session!)).status).toBe(401)
})

test('J4 a sign-in waits for the renewal of another account and keeps its own session', async ({
  page,
}) => {
  const other = await page.context().newPage()
  await other.goto('/')
  await expect(other.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await page.goto('/')
  await signInThroughUi(page, RENEWAL_MEMBER.email, RENEWAL_MEMBER.password)
  await expect(page.getByRole('heading', { name: 'Social channels', exact: true })).toBeVisible()
  const before = await renewalsOf(page, RENEWAL_MEMBER.id)

  // Written before: the page gives up on a held renewal after two tries of 4 s, and then the sign-in
  // would leave. Only the click and what it shows happen in between.
  await other.getByLabel('Email', { exact: true }).fill(LOGOUT_MEMBER.email)
  await other.getByLabel('Password', { exact: true }).fill(LOGOUT_MEMBER.password)
  await expireSessionToken(page)
  await holdRenewals(page)
  await page.reload({ waitUntil: 'commit' })
  await expect
    .poll(async () => (await renewalsOf(page, RENEWAL_MEMBER.id)).length)
    .toBeGreaterThan(before.length)

  const signIns: string[] = []
  other.on('request', request => {
    if (request.url().endsWith('/api/v1/auth/password-login')) signIns.push(request.method())
  })
  const signedIn = other.waitForResponse(
    response =>
      response.url().endsWith('/api/v1/auth/password-login') &&
      response.request().method() === 'POST'
  )
  await other.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(other.getByRole('button', { name: 'Signing in...' })).toBeVisible()
  expect(signIns).toEqual([])

  await releaseRenewals(page)
  expect((await signedIn).status()).toBe(200)
  await expect(other.getByRole('heading', { name: 'Social channels', exact: true })).toBeVisible()
  const session = await sessionCookieValue(other)
  expect(await fetchMeWithCookie(other, session!)).toMatchObject({
    status: 200,
    body: { id: LOGOUT_MEMBER.id },
  })
})

/** Saves another display name in Settings, which is open, and returns the status of the answer. */
async function saveDisplayName(page: Page, name: string) {
  const dialog = page.getByRole('dialog', { name: 'Edit profile' })
  await dialog.getByLabel('Display name').fill(name)
  const saved = page.waitForResponse(
    response =>
      response.url().endsWith('/api/v1/me/profile') && response.request().method() === 'PUT'
  )
  await dialog.getByRole('button', { name: 'Save' }).click()
  return (await saved).status()
}

test('J4 a change asked for in the page of one account is not made in the account that signed in since', async ({
  page,
}) => {
  await page.goto('/')
  await signInThroughUi(page, RENEWAL_MEMBER.email, RENEWAL_MEMBER.password)
  const other = await page.context().newPage()
  await other.goto('/')
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Edit profile' })).toBeVisible()

  await other.locator('aside').getByRole('button', { name: 'Log out' }).click()
  await signInThroughUi(other, LOGOUT_MEMBER.email, LOGOUT_MEMBER.password)
  await expect(other.getByRole('heading', { name: 'Social channels', exact: true })).toBeVisible()

  expect(await saveDisplayName(page, 'Typed for the first account')).toBe(409)
  await expect(
    page.getByText(
      `Another account signed in from a different tab. This page now shows ${LOGOUT_MEMBER.email}.`
    )
  ).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Edit profile' })).toHaveCount(0)
  expect((await readControlApiMetrics(page)).profileUpdates).toEqual([])

  // The page is now of the other account, and what it asks for is done there.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  expect(await saveDisplayName(page, 'Typed for the second account')).toBe(200)
  expect((await readControlApiMetrics(page)).profileUpdates).toEqual([
    { userId: LOGOUT_MEMBER.id, displayName: 'Typed for the second account' },
  ])
})

test('J4 an invited person whose token expired still sets the password', async ({ page }) => {
  // E2E_GUARDIAN_NAVIGATION: email-reset-entry — the synthetic emailed invitation link
  await page.goto('/invitations/synthetic-expiring-session-invitation')
  const accepted = page.waitForResponse(
    response =>
      response.url().endsWith('/api/v1/invitations/accept') &&
      response.request().method() === 'POST'
  )
  await page.getByRole('button', { name: 'Accept invitation' }).click()
  expect((await accepted).status()).toBe(200)
  await expect(
    page.getByText('Set your password to finish joining Synthetic Expiring Team.')
  ).toBeVisible()
  const expired = await expireSessionToken(page)
  expect((await fetchMeWithCookie(page, expired)).status).toBe(401)

  const answers: number[] = []
  page.on('response', response => {
    if (response.url().endsWith('/api/v1/invitations/password')) answers.push(response.status())
  })
  await page.getByLabel('Password', { exact: true }).fill(EXPIRING_INVITEE.password)
  await page.getByLabel('Confirm password').fill(EXPIRING_INVITEE.password)
  await page.getByRole('button', { name: 'Set password and continue' }).click()

  await expect(page.getByRole('heading', { name: 'Password updated' })).toBeVisible()
  expect(answers).toEqual([401, 200])
  expect(await renewalsOf(page, EXPIRING_INVITEE.id)).toEqual(['rotated'])
  expect(await sessionCookieValue(page)).toBeNull()

  await page.getByRole('link', { name: 'Sign in' }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await signInThroughUi(page, EXPIRING_INVITEE.email, EXPIRING_INVITEE.password)
  await expect(page.getByRole('heading', { name: 'Social channels', exact: true })).toBeVisible()
  const { passwordUpdates } = await readControlApiMetrics(page)
  expect(passwordUpdates.filter(entry => entry.userId === EXPIRING_INVITEE.id)).toHaveLength(1)
})
