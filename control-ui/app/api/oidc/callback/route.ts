import { CONTROL_ROUTES } from '@constants/routes'
import {
  backToSignIn,
  cancelOidcSignIn,
  clearedBindingCookie,
  completeOidcSignIn,
  failureCode,
  getOidcCallbackUrl,
  parseOidcCallback,
  readBindingCookie,
  redirectWithCookies,
  repeatPage,
} from '@lib/oidcFlow'

export const runtime = 'nodejs'

const MAX_URL_LENGTH = 12_288
const REPEAT_SIGN_IN_TEXT =
  'Your sign-in could not be finished just now. Load this page again to go on with it.'
const REPEAT_CANCEL_TEXT =
  'Your sign-in could not be cancelled just now. Load this page again to cancel it.'

/** Where the identity provider sends the browser of an administrator back to. */
export async function GET(request: Request): Promise<Response> {
  if (request.url.length > MAX_URL_LENGTH) return backToSignIn('unverified')

  // Nothing of this needs an answer from control-api, and loading the page again would
  // change none of it.
  const callback = parseOidcCallback(request)
  const browserBinding = callback && readBindingCookie(request, callback.state)
  if (!callback || !browserBinding) return backToSignIn('unverified')
  // The cookie stays: whoever goes back to the provider can still finish the attempt.
  if (callback.kind === 'provider-unavailable') return backToSignIn('provider_unavailable')

  const { state } = callback
  const cleared = clearedBindingCookie(state)
  try {
    // Only the path: `request.url` names the listener of `next start`, never the public
    // origin. The `__Host-` cookie comes back to that origin alone, and control-api takes an
    // attempt only with the binding from it.
    const configured = await getOidcCallbackUrl(request)
    if (new URL(request.url).pathname !== configured.pathname) return backToSignIn('unverified')

    if (callback.kind === 'denied') {
      await cancelOidcSignIn(request, { state, browserBinding })
      return backToSignIn('cancelled', [cleared])
    }

    const { code, issuer } = callback
    const result = await completeOidcSignIn(request, {
      state,
      code,
      browserBinding,
      ...(issuer !== undefined ? { issuer } : {}),
    })
    return 'refused' in result
      ? backToSignIn(result.refused, [cleared])
      : redirectWithCookies(CONTROL_ROUTES.login, [result.sessionCookie, cleared])
  } catch (error) {
    const text = callback.kind === 'denied' ? REPEAT_CANCEL_TEXT : REPEAT_SIGN_IN_TEXT
    return repeatPage(error, text) ?? backToSignIn(failureCode(error), [cleared])
  }
}
