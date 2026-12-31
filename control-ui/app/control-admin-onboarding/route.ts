import { CONTROL_ROUTES } from '@constants/routes'
import { sameOriginRedirect } from '@lib/sameOriginRedirect'

/**
 * The link in the mail to somebody who became an administrator. Its token is not used, and
 * this answer takes it out of the address before any page loads. A redirect() of a page
 * would not: the root loading.tsx makes it a page of its own, which contains the address.
 */
export function GET() {
  const response = sameOriginRedirect(CONTROL_ROUTES.controlAdminOnboarding)
  response.headers.set('Cache-Control', 'no-store')
  response.headers.set('Referrer-Policy', 'no-referrer')
  return response
}
