import { NextFunction, Request, Response } from 'express'
import { verifyToken } from '../authToken.js'
import { sendPublicApiError } from '../http/publicApiError.js'
import { PROFILE_SESSION_COOKIE, readCookie } from '../sessionCookie.js'
import { AuthClaims } from '../types.js'

export type AuthedRequest = Request & {
  auth?: AuthClaims
}

export function extractAuthToken(req: Request): string {
  const raw = String(req.headers.authorization || '').trim()
  if (/^bearer\s+/i.test(raw)) {
    return raw.replace(/^bearer\s+/i, '').trim()
  }
  return readCookie(req, PROFILE_SESSION_COOKIE)
}

/** The edge's own token check: claims for a present, bounded and verified token, else null. */
export function authenticateRequest(req: Request): AuthClaims | null {
  const token = extractAuthToken(req)
  if (!token || token.length > 4096) return null
  return verifyToken(token)
}

/**
 * The user a Profile UI page shows, sent with its changes. All the tabs of a browser share one
 * session cookie, so a page can still show one account when another has signed in from another tab.
 */
const EXPECTED_USER_HEADER = 'x-evenfire-expected-user'

/** Whether the request names somebody else. Node joins a repeated header, so it never matches. */
function expectsAnotherUser(req: Request, claims: AuthClaims): boolean {
  const expected = req.headers[EXPECTED_USER_HEADER]
  return expected !== undefined && expected !== claims.userId
}

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const claims = authenticateRequest(req)
  if (!claims) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  if (expectsAnotherUser(req, claims)) {
    sendPublicApiError(
      req,
      res,
      409,
      'session_account_changed',
      'Another account is signed in on this browser.'
    )
    return
  }
  req.auth = claims
  next()
}

/**
 * `requireAuth` for the session probe (`GET /me`): a missing, malformed, expired or
 * badly signed token ends the session, so this edge answers it with a 401 and the
 * `invalid_session` envelope. Clients decide by the status, not by the envelope.
 */
export function requireSessionAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const claims = authenticateRequest(req)
  if (!claims) {
    sendPublicApiError(req, res, 401, 'invalid_session', 'The session is not valid.')
    return
  }
  req.auth = claims
  next()
}

export function requireSelf(field = 'userId') {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const auth = req.auth
    if (!auth) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const requestedUserId = String(req.body?.[field] || '').trim()
    if (requestedUserId && requestedUserId !== auth.userId) {
      res.status(403).json({ error: 'You can only update your own profile details' })
      return
    }

    next()
  }
}
