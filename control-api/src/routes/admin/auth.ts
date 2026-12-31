import { type ErrorRequestHandler, type Request, type RequestHandler, Router } from 'express'
import bcrypt from 'bcryptjs'
import { ipKeyGenerator } from 'express-rate-limit'
import { createHash, randomUUID } from 'node:crypto'
import { config } from '../../config.js'
import { pool } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import { type UiAuthedRequest, requireAuthForControlUI } from '../../middleware/controlUIAuth.js'
import {
  legacyAdminRefusal,
  requireLegacyAdminAuthority,
} from '../../middleware/legacyAdminAuthority.js'
import { sendPasswordAdmissionError } from '../../middleware/passwordLoginAdmission.js'
import { passwordResetRateLimit } from '../../middleware/passwordResetRateLimit.js'
import { rateLimitMiddleware } from '../../middleware/rateLimitMiddleware.js'
import { rootLogger } from '../../observability/logger.js'
import {
  completeControlAdminEmailChangeRequest,
  completeControlAdminInvitation,
  completeControlAdminPasswordResetRequest,
  createControlAdminPasswordResetRequest,
  findAdminById,
  findAdminByLogin,
  getPendingControlAdminEmailChangeRequest,
  getPendingControlAdminInvitation,
  getPendingControlAdminPasswordResetRequest,
  isInitialAdminSetupPending,
  isValidAdminEmail,
  isValidAdminUsername,
  markControlAdminInvitationOpened,
  registerAdminFailedLogin,
  registerAdminSuccessfulLogin,
  revokeAdminTokenJti,
  revokeCanonicalAdminToken,
  revokeControlAdminPasswordResetRequest,
  setupInitialAdminCredentials,
} from '../../services/adminAuthService.js'
import {
  registerAndSendControlAdminPasswordReset,
  validateControlAdminEmailConfirmationToken,
  validateControlAdminInvitationToken,
  validateControlAdminPasswordResetToken,
} from '../../services/controlAdminInvitationRegistrationService.js'
import {
  acceptInvitationById,
  getPendingMemberInvitationForEmail,
  provisionAdminDesktopWorkspace,
  requestProfilePasswordReset,
  setInvitationPasswordForUser,
} from '../../services/directory/index.js'
import {
  type MemberPasswordWorkLease,
  withMemberPasswordWorkLease,
} from '../../services/directory/membership.js'
import { readOpenChannelAgents } from '../../services/directory/newUserChannelGrants.js'
import {
  canConfirmOwnEmailChange,
  confirmOwnEmailChange,
} from '../../services/identity/accountEmail.js'
import { adminRoute, writeAsAdmin } from '../../services/identity/adminEffect.js'
import {
  type AuthorityState,
  LegacyAdminAuthorityError,
} from '../../services/identity/authorityMode.js'
import { currentAuthority } from '../../services/identity/currentAuthority.js'
import { findMemberAdministrator } from '../../services/identity/memberAdministrator.js'
import { setupInitialAdminWithDesktopWorkspace } from '../../services/initialAdminSetupService.js'
import { memberRegistrationErrorResponse } from '../../services/memberRegistrationErrors.js'
import { signAdminToken } from '../../utils/auth/adminAuthToken.js'
import {
  CONTROL_UI_ADMIN_SESSION_COOKIE,
  clearHttpOnlySessionCookie,
  setHttpOnlySessionCookie,
} from '../../utils/auth/sessionCookies.js'
import { acceptInvitation, openInvitation } from './administratorInvitations.js'
import { firstSetup } from './firstSetup.js'
import { administratorPasswordSignIn } from './passwordSignIn.js'

const ADMIN_PASSWORD_MIN_LENGTH = 8
const ADMIN_PASSWORD_MAX_LENGTH = 256
// A replay proves another request already consumed the Desktop invitation and
// established its password. This completion therefore reports that it did not
// complete Desktop access instead of overwriting the password that request set.
const DESKTOP_ACCESS_ALREADY_ACCEPTED_REASON = 'desktop_invitation_already_accepted'

const logger = rootLogger.child({ module: 'admin-auth' })

/**
 * The sign-out while nobody can verify which accounts administer the installation. The
 * session cannot be ended on the server then, but the person wants to leave this browser,
 * so the cookie goes all the same.
 */
const signOutUnverified: ErrorRequestHandler = (error, req, res, next) => {
  if (
    res.headersSent ||
    !(error instanceof LegacyAdminAuthorityError) ||
    error.code !== 'authority_unverifiable'
  ) {
    next(error)
    return
  }
  const correlationId = req.correlationId ?? randomUUID()
  logger.warn(
    { event: 'admin_sign_out_unverified', correlationId },
    'the session of an administrator was ended in the browser only'
  )
  clearHttpOnlySessionCookie(req, res, CONTROL_UI_ADMIN_SESSION_COOKIE)
  res.setHeader('Cache-Control', 'no-store')
  res.status(error.status).json({
    error: error.code,
    message:
      'You are signed out in this browser. The session was not ended on the server, because ' +
      'control-api cannot verify who administers this installation. It opens nothing while ' +
      'that lasts, and afterwards it stays valid until it expires.',
    correlationId,
  })
}

function remoteAddressOf(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown'
}

/**
 * Two buckets per public token route, applied in this order:
 *
 * 1. Source IP + submitted value (email, login or token prefix), at
 *    `adminPublicTokenRlPerMin`: one person retrying the same value.
 * 2. Source IP alone (IPv6 grouped by /56), at `adminPublicTokenIpRlPerMin`:
 *    the ceiling on rotating values from one source, which the first bucket
 *    cannot see because every new value gets a fresh key.
 *
 * Many admins can share one public IP (a corporate VPN egress, an office
 * NAT), so the second ceiling is several times the first. A request the first
 * bucket refuses never reaches the second, so one person's retry loop costs
 * the shared IP at most `adminPublicTokenRlPerMin` per minute.
 */
function publicAdminTokenRateLimits(routeName: string): [RequestHandler, RequestHandler] {
  const perValue = rateLimitMiddleware({
    bucketType: `control_admin_public_${routeName}`,
    maxPerMinute: config.adminPublicTokenRlPerMin,
    getBucketKey: req => {
      const token = String(req.body?.token || '').trim()
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase()
      const login = String(req.body?.username || req.body?.login || '').trim()
      // The submitted value has no length bound before this point, and the key
      // is stored per window, so it enters the key as a fixed-size digest. The
      // digest also keeps emails out of the bucket table.
      const submitted = email || login || token.slice(0, 48) || 'missing'
      return `control-admin-public:${routeName}:${remoteAddressOf(req)}:${createHash('sha256').update(submitted).digest('hex')}`
    },
    onBackendUnavailable: 'process-memory',
  })
  const perIp = rateLimitMiddleware({
    bucketType: `control_admin_public_ip_${routeName}`,
    maxPerMinute: config.adminPublicTokenIpRlPerMin,
    getBucketKey: req =>
      `control-admin-public-ip:${routeName}:${ipKeyGenerator(remoteAddressOf(req))}`,
    onBackendUnavailable: 'process-memory',
  })
  return [perValue, perIp]
}

async function isSetupPending(authority: AuthorityState): Promise<boolean> {
  if (authority.mode === 'legacy') return isInitialAdminSetupPending(config.adminBootstrapUsername)
  return authority.mode === 'canonical' && authority.setup === 'setup_pending'
}

// These two answer for a session, which authenticateAdminSession judges.
const ADMIN_SESSION_PATHS = new Set(['/me', '/logout'])
/** The links that somebody gets by mail and opens without a session. */
const MAILED_LINK_PATHS = new Set([
  '/control-admin-email-confirmations/validate',
  '/control-admin-email-confirmations/complete',
  '/control-admin-invitations/validate',
  '/control-admin-invitations/complete',
])

// This one is for the old accounts and for unified ones, and reads the authority itself.
const PASSWORD_RESET_REQUEST_PATH = '/password-reset/request'

/** Refuses while the authority cannot be verified, and says which accounts there are. */
const authorityOfPasswordReset: RequestHandler = async (_req, res, next) => {
  try {
    const authority = await currentAuthority()
    res.locals.unifiedAccounts = authority.mode === 'canonical'
    next(authority.mode === 'canonical' ? undefined : (legacyAdminRefusal(authority) ?? undefined))
  } catch (error) {
    next(error)
  }
}

const addressPasswordResetLimit = passwordResetRateLimit(req => req.body?.username)

/**
 * With unified accounts the password of an administrator is the one of their member
 * account, so this asks for the reset that Profile UI asks for. The answer is the same
 * whether the address has an account or not.
 */
const resetOfMemberAccount: RequestHandler[] = [
  (req, res, next) => {
    if (res.locals.unifiedAccounts) addressPasswordResetLimit(req, res, next)
    else next()
  },
  async (req, res, next) => {
    if (!res.locals.unifiedAccounts) {
      next()
      return
    }
    try {
      await requestProfilePasswordReset(String(req.body?.username || ''))
      res.status(202).json({ requested: true })
    } catch (error) {
      next(error)
    }
  },
]

export function createAdminAuthRouter(gateway: K8sGateway): Router {
  const router = Router()

  // Public: says how to sign in, and nothing about why administration is closed.
  router.get('/admin/auth/capabilities', async (_req, res, next) => {
    try {
      const authority = await currentAuthority()
      const pending = await isSetupPending(authority)
      res.setHeader('Cache-Control', 'no-store')
      res.status(200).json({
        identityMode: authority.mode === 'unverifiable' ? 'unavailable' : authority.mode,
        setup: pending ? 'pending' : 'done',
      })
    } catch (error) {
      next(error)
    }
  })

  // With unified accounts the first of the two answers. It reads the authority for both.
  router.post('/admin/auth/login', ...administratorPasswordSignIn)

  router.post('/admin/auth/login', async (req, res, next) => {
    try {
      const username = String(req.body?.username || '').trim()
      const password = String(req.body?.password || '')
      if (!username || !password) {
        res.status(400).json({ error: 'username and password are required' })
        return
      }

      const user = await findAdminByLogin(username)
      if (!user || user.status !== 'active') {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
        res.status(423).json({ error: 'Account is temporarily locked' })
        return
      }

      const ok = await bcrypt.compare(password, user.passwordHash)
      if (!ok) {
        await registerAdminFailedLogin(
          user.id,
          config.adminAuthLockMinutes,
          config.adminAuthMaxFailures
        )
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      await registerAdminSuccessfulLogin(user.id)
      const token = signAdminToken(user.id, 'admin', user.sessionVersion)
      setHttpOnlySessionCookie(
        req,
        res,
        CONTROL_UI_ADMIN_SESSION_COOKIE,
        token,
        config.adminJwtTtlSeconds
      )
      res.status(200).json({
        me: {
          id: user.id,
          username: user.username,
          email: user.email,
          role: 'admin',
        },
      })
    } catch (error) {
      next(error)
    }
  })

  // The same: with unified accounts the first of the two answers.
  router.post('/admin/auth/setup', firstSetup(gateway))

  router.post('/admin/auth/setup', async (req, res, next) => {
    try {
      const username = String(req.body?.username || '').trim()
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase()
      const password = String(req.body?.password || '')
      if (!email || !username || !password) {
        res.status(400).json({ error: 'email, username and password are required' })
        return
      }
      if (!isValidAdminEmail(email)) {
        res.status(400).json({ error: 'email must be valid' })
        return
      }
      if (!isValidAdminUsername(username)) {
        res.status(400).json({
          error:
            'username must be 3-64 characters and use letters, numbers, dots, dashes or underscores',
        })
        return
      }
      if (
        password.length < ADMIN_PASSWORD_MIN_LENGTH ||
        password.length > ADMIN_PASSWORD_MAX_LENGTH
      ) {
        res.status(400).json({ error: 'password must be between 8 and 256 characters' })
        return
      }

      const passwordHash = await bcrypt.hash(password, 12)
      // Only a literal false opts out (fail-safe toward the human first-run
      // flow, where one credential for Control UI + desktop is the feature).
      // Managed installs send false: the desktop password then comes only
      // from the directory invitation email.
      const seedDesktopPassword = req.body?.seedDesktopPassword !== false
      let created
      if (config.desktopGfsOperatorLinkingEnabled) {
        try {
          created = await setupInitialAdminWithDesktopWorkspace({
            bootstrapUsername: config.adminBootstrapUsername,
            email,
            username,
            passwordHash,
            displayName: username,
            agentNames: config.adminDefaultAgentNames,
            contextIds: config.adminDefaultContextIds,
            seedPassword: seedDesktopPassword,
            linkDesktopOperator: true,
            requestId: req.correlationId ?? null,
          })
        } catch (err) {
          logger.error(
            { err, email, requestId: req.correlationId ?? null },
            'self-hosted initial admin setup rolled back; retry is required'
          )
          res.status(503).json({ error: 'Initial admin setup is incomplete; retry' })
          return
        }
      } else {
        created = await setupInitialAdminCredentials(
          config.adminBootstrapUsername,
          email,
          username,
          passwordHash
        )
      }
      if (!created) {
        res.status(409).json({ error: 'Initial admin setup is no longer available' })
        return
      }

      if (!config.desktopGfsOperatorLinkingEnabled) {
        try {
          await provisionAdminDesktopWorkspace({
            controlAdminId: created.id,
            email,
            displayName: username,
            passwordHash,
            agentNames: config.adminDefaultAgentNames,
            contextIds: config.adminDefaultContextIds,
            seedPassword: seedDesktopPassword,
            linkDesktopOperator: false,
            requestId: req.correlationId ?? null,
          })
        } catch (err) {
          // Managed/base installs retain the existing admin-first onboarding
          // contract because Desktop operator linking is explicitly disabled.
          logger.error(
            { err, email },
            'admin desktop workspace provisioning failed; control admin still created'
          )
        }
      }

      const token = signAdminToken(created.id, 'admin', created.sessionVersion)
      setHttpOnlySessionCookie(
        req,
        res,
        CONTROL_UI_ADMIN_SESSION_COOKIE,
        token,
        config.adminJwtTtlSeconds
      )
      res.status(200).json({
        me: {
          id: created.id,
          username: created.username,
          email: created.email,
          role: 'admin',
        },
      })
    } catch (error) {
      next(error)
    }
  })

  // Everything below is for the old administrator accounts, except for the two paths of
  // a session, the request of a password reset, which reads the authority itself, and
  // the links that confirm a new address or accept an invitation. Those are for both
  // kinds of accounts, and `unifiedAccounts` tells their routes which one administers.
  router.use('/admin/auth', async (req, res, next) => {
    if (ADMIN_SESSION_PATHS.has(req.path) || req.path === PASSWORD_RESET_REQUEST_PATH) {
      next()
      return
    }
    if (!MAILED_LINK_PATHS.has(req.path)) {
      await requireLegacyAdminAuthority(req, res, next)
      return
    }
    try {
      const authority = await currentAuthority()
      res.locals.unifiedAccounts = authority.mode === 'canonical'
      next((!res.locals.unifiedAccounts && legacyAdminRefusal(authority)) || undefined)
    } catch (error) {
      next(error)
    }
  })

  router.post(
    '/admin/auth/password-reset/request',
    authorityOfPasswordReset,
    ...publicAdminTokenRateLimits('password_reset_request'),
    ...resetOfMemberAccount,
    async (req, res, next) => {
      try {
        const username = String(req.body?.username || '').trim()
        if (!username) {
          res.status(202).json({ requested: true })
          return
        }

        const reset = await createControlAdminPasswordResetRequest(username)
        if ('skipped' in reset) {
          res.status(202).json({ requested: true })
          return
        }

        try {
          await registerAndSendControlAdminPasswordReset(
            reset.email,
            reset.id,
            reset.createdAt.toISOString(),
            reset.expiresAt.toISOString()
          )
        } catch (sendError) {
          await revokeControlAdminPasswordResetRequest(reset.id)
          throw sendError
        }

        res.status(202).json({ requested: true })
      } catch (error) {
        next(error)
      }
    }
  )

  router.post(
    '/admin/auth/password-reset/validate',
    ...publicAdminTokenRateLimits('password_reset_validate'),
    async (req, res, next) => {
      try {
        const token = String(req.body?.token || '').trim()
        const email = String(req.body?.email || '')
          .trim()
          .toLowerCase()
        if (!token) {
          res.status(400).json({ error: 'token is required' })
          return
        }

        const validation = await validateControlAdminPasswordResetToken(token, email || undefined)
        const reset = await getPendingControlAdminPasswordResetRequest(
          pool,
          validation.resetUuid,
          validation.email
        )
        if (!reset) {
          res.status(404).json({ error: 'invalid_password_reset' })
          return
        }

        res.status(200).json({
          valid: true,
          email: validation.email,
          resetUuid: validation.resetUuid,
        })
      } catch (error) {
        if (memberRegistrationErrorResponse(error)) return next(error)
        res.status(400).json({ error: 'invalid_password_reset' })
      }
    }
  )

  router.post(
    '/admin/auth/password-reset/complete',
    ...publicAdminTokenRateLimits('password_reset_complete'),
    async (req, res, next) => {
      try {
        const token = String(req.body?.token || '').trim()
        const email = String(req.body?.email || '')
          .trim()
          .toLowerCase()
        const password = String(req.body?.password || '')
        if (!token || !email || !password) {
          res.status(400).json({ error: 'token, email and password are required' })
          return
        }
        if (!isValidAdminEmail(email)) {
          res.status(400).json({ error: 'email must be valid' })
          return
        }
        if (
          password.length < ADMIN_PASSWORD_MIN_LENGTH ||
          password.length > ADMIN_PASSWORD_MAX_LENGTH
        ) {
          res.status(400).json({
            error: 'password must be between 8 and 256 characters',
            code: 'invalid_password',
          })
          return
        }

        let validation: { email: string; resetUuid: string }
        try {
          validation = await validateControlAdminPasswordResetToken(token, email)
        } catch (error) {
          if (memberRegistrationErrorResponse(error)) throw error
          res.status(400).json({ error: 'invalid_password_reset' })
          return
        }
        const passwordHash = await bcrypt.hash(password, 12)
        const result = await completeControlAdminPasswordResetRequest({
          requestId: validation.resetUuid,
          email: validation.email,
          passwordHash,
        })
        if ('error' in result) {
          res.status(404).json({ error: 'invalid_password_reset' })
          return
        }

        res.status(200).json({
          completed: true,
          login: {
            username: result.email || result.username,
          },
        })
      } catch (error) {
        next(error)
      }
    }
  )

  router.post(
    '/admin/auth/control-admin-invitations/validate',
    ...publicAdminTokenRateLimits('invitation_validate'),
    openInvitation,
    async (req, res, next) => {
      try {
        const token = String(req.body?.token || '').trim()
        const email = String(req.body?.email || '')
          .trim()
          .toLowerCase()
        if (!token) {
          res.status(400).json({ error: 'token is required' })
          return
        }

        const validation = await validateControlAdminInvitationToken(token, email || undefined)
        const invitation = await getPendingControlAdminInvitation(
          pool,
          validation.invitationUuid,
          validation.email
        )
        if (!invitation) {
          res.status(404).json({ error: 'invalid_invitation' })
          return
        }
        await markControlAdminInvitationOpened(invitation.id)
        const desktopAccess = await getPendingMemberInvitationForEmail(validation.email)
        res.status(200).json({
          valid: true,
          email: validation.email,
          invitationUuid: validation.invitationUuid,
          desktopAccess,
        })
      } catch (error) {
        if (memberRegistrationErrorResponse(error)) return next(error)
        res.status(400).json({ error: 'invalid_invitation' })
      }
    }
  )

  router.post(
    '/admin/auth/control-admin-invitations/complete',
    ...publicAdminTokenRateLimits('invitation_complete'),
    acceptInvitation(gateway),
    async (req, res, next) => {
      try {
        const token = String(req.body?.token || '').trim()
        const email = String(req.body?.email || '')
          .trim()
          .toLowerCase()
        const username = String(req.body?.username || '').trim()
        const password = String(req.body?.password || '')
        const useSameMemberPassword = req.body?.useSameMemberPassword !== false
        const memberPassword = useSameMemberPassword
          ? password
          : String(req.body?.memberPassword || '')
        if (!token || !email || !username || !password) {
          res.status(400).json({ error: 'token, email, username and password are required' })
          return
        }
        if (!isValidAdminEmail(email)) {
          res.status(400).json({ error: 'email must be valid' })
          return
        }
        if (!isValidAdminUsername(username)) {
          res.status(400).json({
            error:
              'username must be 3-64 characters and use letters, numbers, dots, dashes or underscores',
            code: 'invalid_username',
          })
          return
        }
        if (
          password.length < ADMIN_PASSWORD_MIN_LENGTH ||
          password.length > ADMIN_PASSWORD_MAX_LENGTH
        ) {
          res.status(400).json({
            error: 'password must be between 8 and 256 characters',
            code: 'invalid_password',
          })
          return
        }
        const desktopAccess = await getPendingMemberInvitationForEmail(email)
        if (desktopAccess && (memberPassword.length < 8 || memberPassword.length > 256)) {
          res.status(400).json({
            error: 'member password must be between 8 and 256 characters',
            code: 'invalid_member_password',
          })
          return
        }

        const validation = await validateControlAdminInvitationToken(token, email)
        const passwordHash = await bcrypt.hash(password, 12)
        // Read before the first commit below, so a failed read leaves nothing
        // half done, and before a password work slot is taken. It follows the
        // token validation: a refused token reads nothing.
        const openChannelAgents = desktopAccess ? await readOpenChannelAgents(gateway) : []
        const completeInvitation = async (passwordWorkLease?: MemberPasswordWorkLease) => {
          const result = await completeControlAdminInvitation({
            email: validation.email,
            invitationId: validation.invitationUuid,
            username,
            passwordHash,
          })
          if ('error' in result) {
            return {
              status: result.error === 'not_found' ? 404 : 409,
              body: { error: result.error },
            }
          }

          const acceptedDesktopAccess = desktopAccess
            ? await acceptInvitationById(openChannelAgents, validation.email, desktopAccess.id)
            : null
          if (acceptedDesktopAccess && 'error' in acceptedDesktopAccess) {
            // The control-admin invitation is already committed. A failed desktop
            // acceptance leaves that admin in place and, for a hand-over, the
            // inviter already retired. Record the code without the invitee email.
            rootLogger.error(
              {
                event: 'control_admin_desktop_acceptance_failed',
                invitationId: validation.invitationUuid,
                adminId: result.id,
                errorCode: acceptedDesktopAccess.error,
              },
              'desktop invitation acceptance failed after the control admin invitation committed'
            )
            return { status: 409, body: { error: acceptedDesktopAccess.error } }
          }
          // An acceptance replay consumed no pending Desktop invitation: another
          // request already accepted it, possibly setting its own password. The
          // replay must not write a password over that request's credential.
          const desktopAccessReplayed = acceptedDesktopAccess?.data?.replay === true
          if (acceptedDesktopAccess?.data?.userId && desktopAccess && !desktopAccessReplayed) {
            const passwordResult = await setInvitationPasswordForUser(
              acceptedDesktopAccess.data.userId,
              validation.email,
              desktopAccess.id,
              memberPassword,
              passwordWorkLease
            )
            if ('error' in passwordResult) {
              return { status: 409, body: { error: passwordResult.error } }
            }
          }

          return {
            status: 200,
            body: {
              completed: true,
              desktopAccessCompleted: Boolean(
                acceptedDesktopAccess &&
                !('error' in acceptedDesktopAccess) &&
                !desktopAccessReplayed
              ),
              ...(desktopAccessReplayed
                ? { desktopAccessReason: DESKTOP_ACCESS_ALREADY_ACCEPTED_REASON }
                : {}),
              login: {
                username: result.email || result.username,
              },
            },
          }
        }
        const completion = desktopAccess
          ? await withMemberPasswordWorkLease(lease => completeInvitation(lease))
          : await completeInvitation()
        res.status(completion.status).json(completion.body)
      } catch (error) {
        if (sendPasswordAdmissionError(error, res)) return
        next(error)
      }
    }
  )

  router.post(
    '/admin/auth/control-admin-email-confirmations/validate',
    ...publicAdminTokenRateLimits('email_confirmation_validate'),
    async (req, res, next) => {
      try {
        const token = String(req.body?.token || '').trim()
        const email = String(req.body?.email || '')
          .trim()
          .toLowerCase()
        if (!token) {
          res.status(400).json({ error: 'token is required' })
          return
        }

        const validation = await validateControlAdminEmailConfirmationToken(
          token,
          email || undefined
        )
        const { confirmationUuid } = validation
        const canBeConfirmed = res.locals.unifiedAccounts
          ? await canConfirmOwnEmailChange(confirmationUuid, validation.email)
          : await getPendingControlAdminEmailChangeRequest(pool, confirmationUuid, validation.email)
        if (!canBeConfirmed) {
          res.status(404).json({ error: 'invalid_confirmation' })
          return
        }

        res.status(200).json({
          valid: true,
          email: validation.email,
          confirmationUuid: validation.confirmationUuid,
        })
      } catch (error) {
        if (memberRegistrationErrorResponse(error)) return next(error)
        res.status(400).json({ error: 'invalid_confirmation' })
      }
    }
  )

  router.post(
    '/admin/auth/control-admin-email-confirmations/complete',
    ...publicAdminTokenRateLimits('email_confirmation_complete'),
    async (req, res, next) => {
      try {
        const token = String(req.body?.token || '').trim()
        const email = String(req.body?.email || '')
          .trim()
          .toLowerCase()
        if (!token) {
          res.status(400).json({ error: 'token is required' })
          return
        }
        if (email && !isValidAdminEmail(email)) {
          res.status(400).json({ error: 'email must be valid' })
          return
        }

        let validation: { email: string; confirmationUuid: string }
        try {
          validation = await validateControlAdminEmailConfirmationToken(token, email || undefined)
        } catch (error) {
          if (memberRegistrationErrorResponse(error)) throw error
          res.status(400).json({ error: 'invalid_confirmation' })
          return
        }
        if (res.locals.unifiedAccounts) {
          const confirmed = await confirmOwnEmailChange(
            validation.confirmationUuid,
            validation.email
          )
          if ('error' in confirmed) {
            const status = confirmed.error === 'not_found' ? 404 : 409
            res.status(status).json({ error: confirmed.error })
            return
          }
          res.status(200).json({
            completed: true,
            alreadyConfirmed: confirmed.status === 'already_confirmed',
            login: { username: confirmed.email },
          })
          return
        }
        const result = await completeControlAdminEmailChangeRequest({
          requestId: validation.confirmationUuid,
          email: validation.email,
        })
        if ('alreadyConfirmed' in result) {
          res.status(200).json({
            completed: true,
            alreadyConfirmed: true,
            login: {
              username: result.admin.email || result.admin.username,
            },
          })
          return
        }
        if ('error' in result) {
          const status = result.error === 'not_found' ? 404 : 409
          res.status(status).json({ error: result.error })
          return
        }

        res.status(200).json({
          completed: true,
          alreadyConfirmed: false,
          login: {
            username: result.email || result.username,
          },
        })
      } catch (error) {
        next(error)
      }
    }
  )

  router.get('/admin/auth/me', requireAuthForControlUI, async (req: UiAuthedRequest, res, next) => {
    try {
      const { sub: adminId, proof } = req.adminAuth ?? {}
      const admin = proof
        ? await findMemberAdministrator(pool, proof.userId)
        : adminId
          ? await findAdminById(adminId)
          : null
      if (!admin) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      res.status(200).json({
        me: {
          id: admin.id,
          username: admin.username,
          email: admin.email,
          role: admin.role,
          // An old account has no name.
          ...('name' in admin && { name: admin.name }),
        },
        // The recipe-secret namespaces this control-api enforces (see
        // WORKFLOW_RECIPE_SECRET_NAMESPACES in the recipes route). In a managed
        // per-tenant deployment these are suffixed (sandbox-recipes-<slug> /
        // mcp-server-<slug>); control-ui needs them to write recipe-secret VALUES
        // to the correct namespace at CREATE time (the recipe namespace does not
        // exist yet). Same source of truth as the POST /admin/recipes/secrets
        // validator, so the UI and validator can never disagree.
        namespaces: {
          sandbox: config.sandboxNamespace,
          mcpServer: config.mcpServersNamespace,
        },
      })
    } catch (error) {
      next(error)
    }
  })

  router.post(
    '/admin/auth/logout',
    requireAuthForControlUI,
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      const { proof, jti, exp } = req.adminAuth!
      if (proof) await revokeCanonicalAdminToken(proof)
      else await writeAsAdmin(req, () => revokeAdminTokenJti(jti, exp))
      clearHttpOnlySessionCookie(req, res, CONTROL_UI_ADMIN_SESSION_COOKIE)
      res.status(200).json({ ok: true })
    }),
    signOutUnverified
  )

  return router
}
