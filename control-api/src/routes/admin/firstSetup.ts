import type { RequestHandler } from 'express'
import { safeErrorLogMessage, safeErrorLogStack } from '../../http/errorHandler.js'
import { sendPasswordAdmissionError } from '../../middleware/passwordLoginAdmission.js'
import { rootLogger } from '../../observability/logger.js'
import { isPlausibleEmail } from '../../oidc/memberEligibility.js'
import type { NewUserChannelGrantsGateway } from '../../services/directory/newUserChannelGrants.js'
import {
  type AuthorityState,
  LegacyAdminAuthorityError,
} from '../../services/identity/authorityMode.js'
import { currentAuthority } from '../../services/identity/currentAuthority.js'
import {
  type FirstSetupRefusal,
  type FirstSetupRequest,
  completeFirstSetup,
  isFirstSetupDone,
} from '../../services/identity/firstSetup.js'
import { setAdminSessionCookie } from '../../utils/auth/sessionCookies.js'

const logger = rootLogger.child({ component: 'first_setup' })

const STATUS: Record<FirstSetupRefusal, number> = {
  setup_unavailable: 409,
  setup_account_not_verified: 409,
  account_rules_not_in_force: 503,
  setup_state_conflict: 503,
}

const MAX_NAME_LENGTH = 120
const CONTROL_CHARACTER = /\p{Cc}/u

const textOf = (value: unknown) => (typeof value === 'string' ? value : '')

/**
 * What is wrong with the name or the password of a new administrator, or null. Both are
 * there. It is one rule for each way to become one with a new account.
 */
export function nameOrPasswordError(name: string, password: string): string | null {
  if (name.length > MAX_NAME_LENGTH || CONTROL_CHARACTER.test(name)) {
    return 'name must be 1 to 120 characters without control characters'
  }
  return password.length < 8 || password.length > 256
    ? 'password must be between 8 and 256 characters'
    : null
}

/**
 * What the request asks for, or what is wrong with it. The name is needed for every
 * address, also for one of a member who keeps their own: otherwise the answer would
 * show that there is an account.
 */
function parseSetup(body: unknown): Omit<FirstSetupRequest, 'requestId'> | { error: string } {
  const sent = (body ?? {}) as Record<string, unknown>
  if (sent.username !== undefined) return { error: 'username_not_used' }
  const address = textOf(sent.email).trim()
  const name = textOf(sent.name).trim()
  const password = textOf(sent.password)
  if (!address || !name || !password) return { error: 'email, name and password are required' }
  // Before the change to lower case, which makes ASCII of some other letters.
  if (!isPlausibleEmail(address)) return { error: 'email must be valid' }
  const error = nameOrPasswordError(name, password)
  if (error) return { error }
  const { setupOnly = false } = sent
  if (typeof setupOnly !== 'boolean') return { error: 'setupOnly must be true or false' }
  return { email: address.toLowerCase(), name, password, setupOnly }
}

/**
 * Creates the first administrator of an installation with unified accounts and signs
 * them in. While the old accounts are in use, it leaves the request to the next route.
 *
 * `seedDesktopPassword` of the body is not read: there is one account with one password.
 */
export function firstSetup(gateway: NewUserChannelGrantsGateway): RequestHandler {
  return async (req, res, next) => {
    const requestId = req.correlationId ?? null
    let authority: AuthorityState
    try {
      authority = await currentAuthority()
    } catch (error) {
      // As in requireLegacyAdminAuthority: until this is known, it may be the old accounts.
      next(error)
      return
    }
    if (authority.mode === 'legacy') {
      next('route')
      return
    }
    try {
      res.setHeader('Cache-Control', 'no-store')
      if (isFirstSetupDone(authority)) {
        res.status(STATUS.setup_unavailable).json({ error: 'setup_unavailable' })
        return
      }
      const asked = parseSetup(req.body)
      if ('error' in asked) {
        res.status(400).json({ error: asked.error })
        return
      }
      const result = await completeFirstSetup({ ...asked, requestId }, gateway)
      if (result.status === 'refused') {
        res.status(STATUS[result.code]).json({ error: result.code })
        return
      }
      setAdminSessionCookie(req, res, result.token)
      res.status(200).json({ me: result.me })
    } catch (error) {
      if (sendPasswordAdmissionError(error, res)) return
      if (error instanceof LegacyAdminAuthorityError) {
        next(error)
        return
      }
      // Not the error itself: PostgreSQL adds the refused row to it, and with that the
      // address and the hash of the password.
      logger.error(
        {
          event: 'first_setup_failed',
          reason: safeErrorLogMessage(error),
          code: (error as { code?: unknown } | null)?.code,
          stack: safeErrorLogStack(error),
          requestId,
        },
        'first setup failed; it can be repeated while it is pending'
      )
      res.status(503).json({ error: 'Initial admin setup is incomplete; retry' })
    }
  }
}
