import type { RequestHandler } from 'express'
import {
  passwordLoginSourceAdmission,
  sendPasswordAdmissionError,
  validatePasswordLogin,
} from '../../middleware/passwordLoginAdmission.js'
import { rootLogger } from '../../observability/logger.js'
import { signInAdministratorWithPassword } from '../../services/auth/administratorPassword.js'
import { currentAuthority } from '../../services/identity/currentAuthority.js'
import { adminSignInClosed } from '../../services/identity/memberAdministrator.js'
import { setAdminSessionCookie } from '../../utils/auth/sessionCookies.js'

const logger = rootLogger.child({ component: 'admin_password_sign_in' })

/** While the old accounts are in use, this leaves the request to the next route. */
const whenUnified: RequestHandler = async (_req, res, next) => {
  try {
    const authority = await currentAuthority()
    if (authority.mode === 'legacy') {
      next('route')
      return
    }
    res.setHeader('Cache-Control', 'no-store')
    const closed = adminSignInClosed(authority)
    if (closed) res.status(409).json({ error: closed })
    else next()
  } catch (error) {
    next(error)
  }
}

/** Control UI sends what was typed as `username`. Here it can only be an address. */
const addressFromUsername: RequestHandler = (req, _res, next) => {
  const { email, username } = (req.body ?? {}) as { email?: unknown; username?: unknown }
  req.body = { ...req.body, email: email ?? username }
  next()
}

/**
 * Signs an administrator who is a member account in to Control UI, with the address
 * and the password of the member. The limits are those of the member's own sign-in,
 * and so is the answer when one of them refuses.
 *
 * Whoever is refused for any other reason gets one answer after the same work. Only
 * the log says why.
 */
export const administratorPasswordSignIn: RequestHandler[] = [
  whenUnified,
  addressFromUsername,
  validatePasswordLogin,
  passwordLoginSourceAdmission,
  async (req, res, next) => {
    try {
      const { email, password } = req.body as { email: string; password: string }
      const result = await signInAdministratorWithPassword(email, password)
      if (result.status === 'closed') {
        res.status(409).json({ error: result.reason })
        return
      }
      const requestId = req.correlationId ?? null
      if (result.status === 'refused') {
        const { reason, userId } = result
        logger.info(
          { event: 'admin_password_sign_in_refused', reason, userId, requestId },
          'administrator password sign-in refused'
        )
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      logger.info(
        { event: 'admin_password_signed_in', userId: result.me.id, requestId },
        'administrator signed in with a password'
      )
      setAdminSessionCookie(req, res, result.token)
      res.status(200).json({ me: result.me })
    } catch (error) {
      if (!sendPasswordAdmissionError(error, res)) next(error)
    }
  },
]
