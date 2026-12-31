import { type Request, type RequestHandler, type Response, Router } from 'express'
import { ipKeyGenerator } from 'express-rate-limit'
import { createHash } from 'node:crypto'
import { config } from '../../config.js'
import { pool } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import { rateLimitMiddleware } from '../../middleware/rateLimitMiddleware.js'
import { LogThrottle } from '../../observability/logThrottle.js'
import { rootLogger } from '../../observability/logger.js'
import {
  type OidcMemberSignInPolicy,
  type OidcProviderConfiguration,
  controlUiOidcCallback,
} from '../../oidc/configuration.js'
import { memberPolicyEvidenceClaimNames } from '../../oidc/memberEligibility.js'
import { OIDC_ADMIN_ATTEMPT_PURPOSE } from '../../oidc/protocolAttemptStore.js'
import { OidcProtocolEngine, type VerifiedOidcIdentityProof } from '../../oidc/protocolEngine.js'
import type { OidcAdminSignInResult } from '../../services/auth/oidcAdminSignIn.js'
import { signInOidcMember } from '../../services/auth/oidcMemberSignIn.js'
import { LegacyAdminAuthorityError } from '../../services/identity/authorityMode.js'
import { currentAuthority } from '../../services/identity/currentAuthority.js'
import {
  type AdminSignInClosedReason,
  adminSignInClosed,
} from '../../services/identity/memberAdministrator.js'
import { setAdminSessionCookie } from '../../utils/auth/sessionCookies.js'
import {
  REFUSAL_LOG_INTERVAL_MS,
  createOidcFailureAnswer,
  defaultProvider,
  errorSummary,
  logConfigurationFailure,
  logOidcAccountChanges,
  logOidcRefusal,
  oidcCompletionInput,
  oidcOperationSignal,
  oidcSignInAudit,
  validBinding,
  validState,
} from '../external/oidcProfileFlow.js'

const logger = rootLogger.child({ component: 'oidc_admin_sign_in' })

/** `readiness` runs before any limiter, so its line has a limit of its own. */
const configurationThrottle = new LogThrottle(REFUSAL_LOG_INTERVAL_MS)

type Ready = Readonly<{
  provider: OidcProviderConfiguration
  policy: OidcMemberSignInPolicy
  redirectUri: string
}>

type NotReady = Readonly<{
  reason:
    | AdminSignInClosedReason
    | 'oidc_not_configured'
    | 'oidc_configuration_unavailable'
    | 'oidc_sign_in_not_activated'
    | 'admin_callback_unready'
}>

/**
 * Whether administrators can sign in through the provider now, and if not, the
 * first reason. Throws while the authority of the deployment cannot be verified.
 * It writes nothing, and without unified accounts it reads only the authority.
 */
async function readiness(): Promise<Ready | NotReady> {
  const closed = adminSignInClosed(await currentAuthority())
  if (closed) return { reason: closed }
  let provider: OidcProviderConfiguration | undefined
  try {
    provider = defaultProvider()
  } catch (error) {
    const suppressed = configurationThrottle.admit(String(error))
    if (suppressed !== undefined) logConfigurationFailure(error, suppressed)
    return { reason: 'oidc_configuration_unavailable' }
  }
  if (!provider) return { reason: 'oidc_not_configured' }
  // The deployment has one switch for signing in through the provider.
  const policy = provider.memberSignIn
  if (!policy) return { reason: 'oidc_sign_in_not_activated' }
  const redirectUri = controlUiOidcCallback(config.controlUiBaseUrl, provider)
  return redirectUri ? { provider, policy, redirectUri } : { reason: 'admin_callback_unready' }
}

const isUnverifiable = (error: unknown) =>
  error instanceof LegacyAdminAuthorityError && error.code === 'authority_unverifiable'

type ReadyHandler = (req: Request, res: Response, ready: Ready) => Promise<void>

/** Refuses before anything is counted or written, then runs the limiters and the handler. */
function whenReady(limiters: RequestHandler[], handler: ReadyHandler): RequestHandler[] {
  const readyOf = new WeakMap<Request, Ready>()
  return [
    async (req, res, next) => {
      try {
        res.setHeader('Cache-Control', 'no-store')
        const state = await readiness()
        if ('reason' in state) {
          res.status(409).json({ error: state.reason })
          return
        }
        readyOf.set(req, state)
        next()
      } catch (error) {
        next(error)
      }
    },
    ...limiters,
    async (req, res, next) => {
      try {
        await handler(req, res, readyOf.get(req)!)
      } catch (error) {
        next(error)
      }
    },
  ]
}

const addressOf = (req: Request) => req.ip || req.socket.remoteAddress || 'unknown'

/**
 * The two buckets that the other public routes of administrators have, with their
 * limits: one attempt from one address, then the address alone. A new attempt has
 * no value to count yet, so starting one has only the second.
 */
function rateLimits(name: string): { perAttempt: RequestHandler; perAddress: RequestHandler } {
  return {
    perAttempt: rateLimitMiddleware({
      bucketType: `control_admin_public_${name}`,
      maxPerMinute: config.adminPublicTokenRlPerMin,
      getBucketKey: req => {
        // Not checked yet and of any length, so only its digest is stored. All that is no
        // text counts as one attempt.
        const state: unknown = req.body?.state
        const attempt = createHash('sha256')
          .update(typeof state === 'string' ? state : '')
          .digest('hex')
        return `control-admin-public:${name}:${addressOf(req)}:${attempt}`
      },
      onBackendUnavailable: 'process-memory',
    }),
    perAddress: rateLimitMiddleware({
      bucketType: `control_admin_public_ip_${name}`,
      maxPerMinute: config.adminPublicTokenIpRlPerMin,
      getBucketKey: req => `control-admin-public-ip:${name}:${ipKeyGenerator(addressOf(req))}`,
      onBackendUnavailable: 'process-memory',
    }),
  }
}

/** At most one engine, so that the provider is not discovered again for every request. */
let current: { key: string; engine: OidcProtocolEngine } | undefined

function engineFor({ provider, redirectUri }: Ready): OidcProtocolEngine {
  const key = `${provider.configurationGeneration} ${redirectUri}`
  if (current?.key !== key) {
    const engine = new OidcProtocolEngine(provider, {
      purpose: OIDC_ADMIN_ATTEMPT_PURPOSE,
      redirectUri,
      db: pool,
      getClientSecret: () => process.env[provider.clientSecretRef] ?? '',
      encryptionKeyHex: config.oauthEncryptionKey,
      policyEvidenceClaimNames: memberPolicyEvidenceClaimNames(provider.memberEligibility),
    })
    current = { key, engine }
  }
  return current.engine
}

/**
 * Sign-in to Control UI through the provider that members use, for a member who
 * is an administrator. It exists only with unified accounts. Whoever asks has no
 * session yet, so these routes are public.
 *
 * Has to be mounted before the router of the old accounts, which closes
 * `/admin/auth` for everybody else.
 */
export function createAdminOidcSignInRouter(gateway: K8sGateway): Router {
  const router = Router()
  const answerFailure = createOidcFailureAnswer(logger)

  router.get('/admin/auth/oidc/configuration', async (_req, res, next) => {
    try {
      const state = await readiness().catch((error: unknown): { reason: string } => {
        if (!isUnverifiable(error)) throw error
        return { reason: 'authority_unverifiable' }
      })
      res.setHeader('Cache-Control', 'no-store')
      res.status(200).json(
        'reason' in state
          ? { ready: false, reason: state.reason, displayLabel: null, redirectUri: null }
          : {
              ready: true,
              reason: null,
              displayLabel: state.provider.displayLabel,
              redirectUri: state.redirectUri,
            }
      )
    } catch (error) {
      next(error)
    }
  })

  const start = rateLimits('oidc_attempts')
  router.post(
    '/admin/auth/oidc/attempts',
    whenReady([start.perAddress], async (req, res, ready) => {
      const browserBinding: unknown = req.body?.browserBinding
      if (!validBinding(browserBinding)) {
        res.status(400).json({ error: 'invalid_oidc_attempt' })
        return
      }
      try {
        const { authorizationUrl, expiresAt } = await engineFor(ready).beginIdentityProofAttempt({
          browserBinding,
          signal: oidcOperationSignal(req),
        })
        res.status(200).json({ authorizationUrl, expiresAt: expiresAt.toISOString() })
      } catch (error) {
        answerFailure(error, res, {
          registrationId: ready.provider.registrationId,
          requestId: req.get('x-request-id'),
        })
      }
    })
  )

  const complete = rateLimits('oidc_complete')
  router.post(
    '/admin/auth/oidc/complete',
    whenReady([complete.perAttempt, complete.perAddress], async (req, res, ready) => {
      const input = oidcCompletionInput(req.body)
      if (!input) {
        res.status(400).json({ error: 'invalid_oidc_attempt' })
        return
      }
      let proof: VerifiedOidcIdentityProof
      try {
        proof = await engineFor(ready).completeIdentityProofAttempt(input, {
          signal: oidcOperationSignal(req),
        })
      } catch (error) {
        const { registrationId } = ready.provider
        const requestId = req.get('x-request-id')
        answerFailure(error, res, { registrationId, requestId, state: input.state }, true)
        return
      }
      await signIn(proof, ready, req, res)
    })
  )

  async function signIn(
    proof: VerifiedOidcIdentityProof,
    { provider, policy }: Ready,
    req: Request,
    res: Response
  ): Promise<void> {
    const audit = oidcSignInAudit(proof, req)
    let result: OidcAdminSignInResult
    try {
      result = await signInOidcMember({
        gateway,
        proof,
        provider,
        policy,
        completion: { kind: 'admin_session' },
      })
    } catch (error) {
      if (isUnverifiable(error)) throw error
      // The attempt is already consumed: the browser must start a new one.
      logger.error(
        { event: 'oidc_admin_sign_in_failed', ...audit, ...errorSummary(error) },
        'OIDC admin sign-in failed'
      )
      res.status(503).json({ error: 'oidc_storage_unavailable', retrySameAttempt: false })
      return
    }
    if (result.status === 'closed') {
      res.status(409).json({ error: result.reason })
      return
    }
    if (result.status === 'refused') {
      logOidcRefusal(logger, 'admin', audit, result)
      res.status(200).json({ outcome: 'refused', reason: result.reason })
      return
    }
    const member = { ...audit, userId: result.userId }
    logOidcAccountChanges(logger, member, result)
    if (result.status === 'not_an_administrator') {
      logOidcRefusal(logger, 'admin', member, { reason: result.status })
      res.status(200).json({ outcome: 'refused', reason: result.status })
      return
    }
    logger.info({ event: 'oidc_admin_signed_in', ...member }, 'OIDC admin signed in')
    setAdminSessionCookie(req, res, result.token)
    res.status(200).json({ outcome: 'administrator_signed_in' })
  }

  const cancel = rateLimits('oidc_cancel')
  router.post(
    '/admin/auth/oidc/cancel',
    whenReady([cancel.perAttempt, cancel.perAddress], async (req, res, ready) => {
      const { state, browserBinding } = (req.body ?? {}) as Record<string, unknown>
      if (!validState(state) || !validBinding(browserBinding)) {
        res.status(400).json({ error: 'invalid_oidc_attempt' })
        return
      }
      try {
        const cancelled = await engineFor(ready).cancelIdentityProofAttempt({
          state,
          browserBinding,
        })
        if (cancelled) res.status(200).json({ outcome: 'attempt_cancelled' })
        else res.status(400).json({ error: 'oidc_attempt_rejected' })
      } catch (error) {
        const { registrationId } = ready.provider
        const requestId = req.get('x-request-id')
        answerFailure(error, res, { registrationId, requestId, state }, true)
      }
    })
  )

  return router
}
