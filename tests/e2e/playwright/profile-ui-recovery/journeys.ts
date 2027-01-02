import { type Page, expect } from '@playwright/test'

export const LOGOUT_FENCE_KEY = 'profile_logout_unconfirmed'
export const RECOVERY_MEMBER = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'recovery-member@example.invalid',
  password: 'Synthetic-Recovery-Password-123',
  replacementPassword: 'Synthetic-Replacement-Password-123',
}
export const LOGOUT_MEMBER = {
  id: '44444444-4444-4444-8444-444444444444',
  email: 'logout-member@example.invalid',
  password: 'Synthetic-Logout-Password-123',
}
export const ONBOARDING_MEMBER = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'onboarding-member@example.invalid',
  password: 'Synthetic-Onboarding-Password-123',
  teamId: '22222222-2222-4222-8222-222222222222',
  teamName: 'Synthetic Member Team',
}

export const RENEWAL_MEMBER = {
  id: '88888888-8888-4888-8888-888888888888',
  email: 'renewal-member@example.invalid',
  password: 'Synthetic-Renewal-Password-123',
}
export const EXPIRING_INVITEE = {
  id: '66666666-6666-4666-8666-666666666666',
  email: 'expiring-invitee@example.invalid',
  password: 'Synthetic-Onboarding-Password-123',
}

type ControlApiMetrics = {
  meRequests: Array<{ userId: string }>
  passwordTokenRequests: Array<{ token: string; invitationId: string }>
  loginSuccesses: Array<{ userId: string }>
  passwordUpdates: Array<{ userId: string; invitationId: string | null }>
  profileUpdates: Array<{ userId: string; displayName: string | null }>
  logoutRequests: Array<{ hasToken: boolean }>
  renewRequests: Array<{ userId: string | null; outcome: string }>
  unauthorizedMeRequests: Array<{ userId: string }>
  invitations: Array<{
    id: string
    token: string
    purpose: string
    status: string
    acceptedUserId: string | null
    passwordPending: boolean
  }>
}

const TEST_CONTROLS = `http://127.0.0.1:${process.env.PROFILE_UI_RECOVERY_METRICS_PORT || '31874'}/__test`

export async function readControlApiMetrics(page: Page): Promise<ControlApiMetrics> {
  const response = await page.request.get(`${TEST_CONTROLS}/metrics`)
  expect(response.status()).toBe(200)
  return (await response.json()) as ControlApiMetrics
}

export async function expectBrowserRoute(
  page: Page,
  expected: { pathname: string; query?: Record<string, string> }
) {
  const current = new URL(page.url())
  expect(current.pathname).toBe(expected.pathname)
  expect(Object.fromEntries(current.searchParams.entries())).toEqual(expected.query ?? {})
}

export async function sessionCookieValue(page: Page): Promise<string | null> {
  const cookies = await page.context().cookies()
  const cookie = cookies.find(candidate => candidate.name === 'profile_session')
  return cookie ? cookie.value : null
}

async function control(page: Page, name: string, data: object = {}) {
  const response = await page.request.post(`${TEST_CONTROLS}/${name}`, { data })
  expect(response.status(), await response.text()).toBe(200)
  return (await response.json()) as { token?: string }
}

/**
 * Lets more than an hour pass for the token of the browser: the same session and claims, signed
 * again with an older date. It only takes a V2 token that the product issued to this browser.
 */
export async function expireSessionToken(page: Page): Promise<string> {
  const context = page.context()
  const cookie = (await context.cookies()).find(({ name }) => name === 'profile_session')
  if (!cookie) throw new Error('the browser has no profile session to expire')
  const { token } = await control(page, 'expire-token', { token: cookie.value })
  if (!token) throw new Error('the fixture returned no expired token')
  await context.addCookies([{ ...cookie, value: token }])
  return token
}

/** From here on a renewal takes effect, and its answer waits for `releaseRenewals`. */
export async function holdRenewals(page: Page) {
  await control(page, 'hold-renewals')
}

export async function releaseRenewals(page: Page) {
  await control(page, 'release-renewals')
}

export async function signInThroughUi(page: Page, email: string, password: string) {
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  const loginResponse = page.waitForResponse(
    response =>
      response.url().endsWith('/api/v1/auth/password-login') &&
      response.request().method() === 'POST'
  )
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  expect((await loginResponse).status()).toBe(200)
}

// Read-only view of the logout fence. The lane never seeds it: J2 produces it
// through a real logout whose revocation request is aborted.
export async function readLogoutFence(page: Page): Promise<string | null> {
  return page.evaluate(key => window.localStorage.getItem(key), LOGOUT_FENCE_KEY)
}

export async function fetchMeWithCookie(page: Page, cookieValue: string) {
  const response = await page.request.get('/external-rest-api/api/v1/me', {
    headers: { cookie: `profile_session=${cookieValue}` },
  })
  const text = await response.text()
  return {
    status: response.status(),
    body: text ? (JSON.parse(text) as unknown) : null,
  }
}
