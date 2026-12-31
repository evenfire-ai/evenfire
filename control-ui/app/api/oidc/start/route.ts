import {
  backToSignIn,
  beginOidcSignIn,
  failureCode,
  getOidcCallbackUrl,
  redirectWithCookies,
} from '@lib/oidcFlow'

export const runtime = 'nodejs'

/** Sends the browser of an administrator to the identity provider. */
export async function POST(request: Request): Promise<Response> {
  try {
    const callback = await getOidcCallbackUrl(request)
    // Only a page of this app may bind a browser to an attempt. `request.url` names the
    // listener of `next start`, so the configured origin is the one to compare with.
    if (request.headers.get('origin') !== callback.origin) return backToSignIn('wrong_address')
    const { location, cookie } = await beginOidcSignIn(request, callback)
    return redirectWithCookies(location, [cookie])
  } catch (error) {
    return backToSignIn(failureCode(error))
  }
}
