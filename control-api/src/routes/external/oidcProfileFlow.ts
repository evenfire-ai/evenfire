import { type Request, type Response, Router } from 'express'
import { createHash } from 'node:crypto'
import { config } from '../../config.js'
import { pool } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import {
  createExternalClientRateLimiters,
  externalClientIp,
} from '../../middleware/externalClientIdentity.js'
import { LogThrottle } from '../../observability/logThrottle.js'
import { type Logger, rootLogger } from '../../observability/logger.js'
import {
  insertDesktopSignInContext,
  insertInvitationSignInContext,
} from '../../oidc/attemptSignInContextStore.js'
import { loadOidcProviderConfiguration } from '../../oidc/configuration.js'
import { memberPolicyEvidenceClaimNames } from '../../oidc/memberEligibility.js'
import { OIDC_MEMBER_ATTEMPT_PURPOSE } from '../../oidc/protocolAttemptStore.js'
import { OidcProtocolEngine, type VerifiedOidcIdentityProof } from '../../oidc/protocolEngine.js'
import {
  OidcAttemptRejectedError,
  OidcCallerCancelledError,
  OidcCredentialConfigurationError,
  OidcPersistenceFailure,
  OidcProviderIncompatibleError,
  OidcProviderUnavailableError,
} from '../../oidc/protocolResult.js'
import { OIDC_OPERATION_DEADLINE_MS } from '../../oidc/protocolTransport.js'
import { resolveEffectiveUserAccessPolicy } from '../../services/access/userAccessRuntimePolicy.js'
import { selectExternalSessionRepresentation } from '../../services/auth/externalSessionIssuance.js'
import type {
  OidcCreatedRecords,
  OidcInvitationContext,
  OidcRefusalCause,
} from '../../services/auth/oidcAccountResolution.js'
import {
  OIDC_INVITATION_TOKEN_RE,
  type OidcInvitationCheck,
  type OidcInvitationCheckInput,
  createOidcInvitationAttemptCheck,
} from '../../services/auth/oidcInvitationAttemptCheck.js'
import {
  type OidcMemberSignInResult,
  signInOidcMember,
} from '../../services/auth/oidcMemberSignIn.js'

const BROWSER_BINDING_RE = /^[A-Za-z0-9_-]{43}$/
const STATE_RE = /^[A-Za-z0-9_-]{32,512}$/
const CODE_RE = /^[\x21-\x7e]{1,4096}$/
const ISSUER_MAX_LENGTH = 2048
const ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/
const OIDC_SETTING_NAME_RE = /CONTROL_API_OIDC_[A-Z_]+/g
/** A PKCE S256 code challenge: 43 base64url characters. */
const DESKTOP_CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/

type Provider = NonNullable<ReturnType<typeof loadOidcProviderConfiguration>>
type Engine = Pick<
  OidcProtocolEngine,
  'beginIdentityProofAttempt' | 'completeIdentityProofAttempt' | 'cancelIdentityProofAttempt'
>

type SignInMember = (
  proof: VerifiedOidcIdentityProof,
  provider: Provider
) => Promise<OidcMemberSignInResult>

export type ExternalOidcProfileFlowDependencies = Readonly<{
  getProvider?: () => Provider | undefined
  createEngine?: (provider: Provider) => Engine
  signInMember?: SignInMember
  /** The clock of the refusal-log throttle, in milliseconds; defaults to `Date.now`. */
  now?: () => number
  /** Records a Desktop sign-in attempt's code challenge; defaults to the service pool. */
  writeDesktopSignInContext?: (attemptId: string, codeChallenge: string) => Promise<void>
  /**
   * Checks an invitation token with the hub; defaults to one check per route
   * set, whose per-client bucket counts across requests.
   */
  checkInvitation?: (input: OidcInvitationCheckInput) => Promise<OidcInvitationCheck>
  /** Records an invitation attempt's invitation; defaults to the service pool. */
  writeInvitationSignInContext?: (
    attemptId: string,
    context: OidcInvitationContext
  ) => Promise<void>
}>

/** The optional `desktopSignIn` field of an `/attempts` request. */
type DesktopSignInField =
  | Readonly<{ status: 'absent' }>
  | Readonly<{ status: 'invalid' }>
  | Readonly<{ status: 'present'; codeChallenge: string }>

/** The optional `invitationToken` field of an `/attempts` request. */
type InvitationTokenField =
  | Readonly<{ status: 'absent' }>
  | Readonly<{ status: 'invalid' }>
  | Readonly<{ status: 'present'; invitationToken: string }>

const logger = rootLogger.child({ component: 'oidc_profile_flow' })

/** What the operator's log says about a refusal for each configuration cause. */
const REFUSAL_CAUSE_LOG: Record<OidcRefusalCause, { message: string; action?: string }> = {
  connection_mismatch: {
    message:
      'the registration id is recorded for another issuer or client; use a new registration id',
    action: 'use a new registration id',
  },
  unknown_new_member_team: {
    message: 'the configured new-member team does not exist',
  },
  email_domain_claim_missing: {
    message:
      'the ID token has no xms_edov claim; add it as an optional claim in the app registration',
    action: 'add the xms_edov optional claim to the ID token',
  },
}

export function defaultProvider(): Provider | undefined {
  return loadOidcProviderConfiguration(process.env, config.oauthEncryptionKey)
}

/**
 * At most one engine, for the current configuration generation, so provider
 * discovery is not repeated on every request. The generation covers every
 * protocol setting, the client credential and the eligibility settings other
 * than the new-member team; a new generation replaces the engine. A new
 * required claim name is therefore a new engine, which collects that claim.
 * The member sign-in switch is not part of the generation and is read from the
 * provider loaded for each request.
 */
const engines = new Map<string, OidcProtocolEngine>()

function defaultEngine(provider: Provider): OidcProtocolEngine {
  const cached = engines.get(provider.configurationGeneration)
  if (cached) return cached
  const engine = new OidcProtocolEngine(provider, {
    purpose: OIDC_MEMBER_ATTEMPT_PURPOSE,
    db: pool,
    getClientSecret: () => process.env[provider.clientSecretRef] ?? '',
    encryptionKeyHex: config.oauthEncryptionKey,
    policyEvidenceClaimNames: memberPolicyEvidenceClaimNames(provider.memberEligibility),
  })
  engines.clear()
  engines.set(provider.configurationGeneration, engine)
  return engine
}

/**
 * Completes an attempt by what it was started for. A plain attempt (no
 * context) issues the Profile UI session exactly as password login does: no
 * requested contract and no client version, so the same representation is
 * selected. An invitation attempt is the invitee signing in to Profile UI, so
 * it issues that same session; the context stays on the proof, and account
 * resolution reads it there for the invitation's account-creation exception.
 * A Desktop sign-in attempt mints a one-use code bound to the Desktop's code
 * challenge. It issues no session here, so no session format is selected: the
 * Desktop's redeem selects one. A context of any other kind throws, so it can
 * never complete as an ordinary sign-in; the route answers that with the
 * terminal 503.
 *
 * `signInOidcMember` runs in its own default transaction runner: it retries a
 * unique-key conflict only when the PostgreSQL error code reaches it unchanged.
 */
async function defaultSignInMember(
  gateway: K8sGateway,
  proof: VerifiedOidcIdentityProof,
  provider: Provider
): Promise<OidcMemberSignInResult> {
  const policy = provider.memberSignIn
  if (!policy) throw new Error('OIDC member sign-in is switched off')
  const context = proof.signInContext
  if (context !== null) {
    switch (context.kind) {
      case 'desktop_sign_in':
        return signInOidcMember({
          gateway,
          proof,
          provider,
          policy,
          completion: { kind: 'desktop_code', codeChallenge: context.codeChallenge },
        })
      case 'invitation':
        // The session below; signInOidcMember reads the invitation from the proof.
        break
      default: {
        const unhandled: never = context
        throw new Error(
          `OIDC sign-in context ${(unhandled as { kind: string }).kind} has no completion`
        )
      }
    }
  }
  const sessionPolicy = await resolveEffectiveUserAccessPolicy()
  const selection = selectExternalSessionRepresentation({}, sessionPolicy)
  if (selection.status !== 'selected') {
    throw new Error('Profile UI session representation is unavailable')
  }
  return signInOidcMember({
    gateway,
    proof,
    provider,
    policy,
    completion: { kind: 'session', contract: selection.contract, sessionPolicy },
  })
}

/** Correlates sign-ins without writing the provider subject itself to logs. */
function subjectFingerprint(proof: VerifiedOidcIdentityProof): string {
  return createHash('sha256').update(`${proof.issuer}\n${proof.subject}`).digest('hex').slice(0, 16)
}

/**
 * The only facts a failure log carries: the error class and, when it has one,
 * its code. A message or a database error's detail can hold an email or a row value.
 */
export function errorSummary(error: unknown): { errorClass: string; code?: string } {
  const errorClass =
    error instanceof Error ? error.constructor.name : error === null ? 'null' : typeof error
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && ERROR_CODE_RE.test(code)
    ? { errorClass, code }
    : { errorClass }
}

/**
 * A provider configuration error fails every OIDC route until it is fixed: the
 * profile-flow routes answer 503, and Desktop sign-in redeem answers 409
 * without spending the code. Its log names the settings at fault (the member
 * sign-in switch set without its release guard names
 * CONTROL_API_OIDC_UNRELEASED), never their values. A caller that throttles the
 * line passes how many were skipped.
 */
export function logConfigurationFailure(error: unknown, suppressed = 0): void {
  const fields =
    error instanceof Error ? [...new Set(error.message.match(OIDC_SETTING_NAME_RE) ?? [])] : []
  logger.error(
    {
      event: 'oidc_configuration_unavailable',
      ...errorSummary(error),
      fields,
      ...(suppressed > 0 ? { suppressed } : {}),
    },
    'OIDC provider configuration is unusable; OIDC routes fail until it is fixed'
  )
}

/**
 * A short identifier of one sign-in attempt for the log: the first 16 hex
 * characters of the state's SHA-256. The state itself is never logged, and the
 * digest cannot be reversed into it.
 */
export function oidcAttemptFingerprint(state: string): string {
  return createHash('sha256').update(state).digest('hex').slice(0, 16)
}

/** What a refused request tells the log; only the fields below are ever written. */
type RefusalContext = Readonly<{
  registrationId: string
  requestId: string | undefined
  /** Only a state that passed the route's own check. */
  state?: string
}>

export const REFUSAL_LOG_INTERVAL_MS = 60_000

export function oidcOperationSignal(req: { get(name: string): string | undefined }): AbortSignal {
  const requested = Number(req.get('x-oidc-operation-deadline-ms'))
  const budget =
    Number.isInteger(requested) && requested > 0
      ? Math.min(requested, OIDC_OPERATION_DEADLINE_MS)
      : OIDC_OPERATION_DEADLINE_MS
  return AbortSignal.timeout(budget)
}

export function validBinding(value: unknown): value is string {
  return typeof value === 'string' && BROWSER_BINDING_RE.test(value)
}

export function validState(value: unknown): value is string {
  return typeof value === 'string' && STATE_RE.test(value)
}

function defaultWriteDesktopSignInContext(attemptId: string, codeChallenge: string): Promise<void> {
  return insertDesktopSignInContext(pool, attemptId, codeChallenge)
}

function defaultWriteInvitationSignInContext(
  attemptId: string,
  context: OidcInvitationContext
): Promise<void> {
  return insertInvitationSignInContext(pool, attemptId, context)
}

/**
 * `invitationToken` is either absent or a hub token: printable ASCII, at most
 * 2048 characters. Any other value, `null` included, is invalid.
 */
function invitationTokenField(value: unknown): InvitationTokenField {
  if (value === undefined) return { status: 'absent' }
  return typeof value === 'string' && OIDC_INVITATION_TOKEN_RE.test(value)
    ? { status: 'present', invitationToken: value }
    : { status: 'invalid' }
}

/**
 * `desktopSignIn` is either absent or an object whose only key is a valid
 * `codeChallenge`. Any other value, `null` included, is invalid, so a
 * malformed Desktop request never starts a plain Profile attempt.
 */
function desktopSignInField(value: unknown): DesktopSignInField {
  if (value === undefined) return { status: 'absent' }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { status: 'invalid' }
  }
  const keys = Object.keys(value)
  const codeChallenge = (value as { codeChallenge?: unknown }).codeChallenge
  if (
    keys.length !== 1 ||
    keys[0] !== 'codeChallenge' ||
    typeof codeChallenge !== 'string' ||
    !DESKTOP_CODE_CHALLENGE_RE.test(codeChallenge)
  ) {
    return { status: 'invalid' }
  }
  return { status: 'present', codeChallenge }
}

/** The attempt's state and browser with what the provider returned, or null when malformed. */
export function oidcCompletionInput(
  body: unknown
): { state: string; code: string; browserBinding: string; issuer?: string } | null {
  const { state, code, browserBinding, issuer } = (body ?? {}) as Record<string, unknown>
  if (
    !validState(state) ||
    !validBinding(browserBinding) ||
    typeof code !== 'string' ||
    !CODE_RE.test(code)
  ) {
    return null
  }
  if (issuer === undefined) return { state, code, browserBinding }
  return typeof issuer === 'string' && issuer.length > 0 && issuer.length <= ISSUER_MAX_LENGTH
    ? { state, code, browserBinding, issuer }
    : null
}

/** What each line about a finished attempt carries: never the subject, an address or a token. */
export function oidcSignInAudit(proof: VerifiedOidcIdentityProof, req: Request) {
  return {
    registrationId: proof.registrationId,
    issuer: proof.issuer,
    subjectFingerprint: subjectFingerprint(proof),
    requestId: req.get('x-request-id'),
  }
}

type SignInAudit = ReturnType<typeof oidcSignInAudit>

export function logOidcRefusal(
  log: Logger,
  who: 'member' | 'admin',
  audit: SignInAudit,
  { reason, cause }: Readonly<{ reason: string; cause?: OidcRefusalCause }>
): void {
  const line = { event: `oidc_${who}_refused`, ...audit, reason }
  const message = `OIDC ${who} sign-in refused`
  if (cause === undefined) {
    log.info(line, message)
    return
  }
  // A configuration refusal names its cause for the operator; the cause
  // never goes into the response.
  const refusal = REFUSAL_CAUSE_LOG[cause]
  log.warn(
    { ...line, cause, ...(refusal.action === undefined ? {} : { action: refusal.action }) },
    `${message}: ${refusal.message}`
  )
}

/** Logs what a sign-in did to the account of a member. It stays, whatever the sign-in ends with. */
export function logOidcAccountChanges(
  log: Logger,
  member: SignInAudit & Readonly<{ userId: string }>,
  result: Readonly<{ created: OidcCreatedRecords; invitationsApplied: number }>
): void {
  if (result.created.account) {
    // An account an invitation created while account creation is off says
    // so, and whether a plain sign-in (no invitation link) took the
    // person's pending invitation. Never the invited address or the
    // invitation token.
    log.info(
      {
        event: 'oidc_member_account_created',
        ...member,
        ...(result.created.byInvitation ? { byInvitation: true } : {}),
        ...(result.created.plainSignIn ? { plainSignIn: true } : {}),
      },
      'OIDC member account created'
    )
  }
  if (result.created.link) {
    log.info({ event: 'oidc_member_link_created', ...member }, 'OIDC member link created')
  }
  if (result.invitationsApplied > 0) {
    log.info(
      { event: 'oidc_member_invitation_applied', ...member, count: result.invitationsApplied },
      'OIDC member invitations applied'
    )
  }
}

/**
 * Answers what the engine throws, and logs the refusals that the answer alone does
 * not explain. Built once per router, because it throttles those lines.
 */
export function createOidcFailureAnswer(log: Logger, now: () => number = Date.now) {
  // One throttle per router: a refused request is logged at most once a minute
  // per cause, and the next line carries how many were skipped.
  const refusalThrottle = new LogThrottle(REFUSAL_LOG_INTERVAL_MS, now)

  /**
   * Writes one value-free line for a refusal the response alone does not
   * explain. Fields are picked one by one: the message is written only for a
   * provider incompatibility, whose messages are fixed text, never for an
   * attempt rejection, whose message can carry provider values.
   */
  function logRefusal(error: unknown, context: RefusalContext): void {
    if (!(error instanceof OidcProviderIncompatibleError)) return
    const common = {
      registrationId: context.registrationId,
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
    }
    if (error instanceof OidcAttemptRejectedError) {
      const suppressed = refusalThrottle.admit(
        JSON.stringify(['oidc_attempt_rejected', error.attemptReason])
      )
      if (suppressed === undefined) return
      log.warn(
        {
          event: 'oidc_attempt_rejected',
          ...common,
          attemptReason: error.attemptReason,
          ...(context.state !== undefined
            ? { attemptFingerprint: oidcAttemptFingerprint(context.state) }
            : {}),
          ...(suppressed > 0 ? { suppressed } : {}),
        },
        'OIDC sign-in attempt rejected'
      )
      return
    }
    const suppressed = refusalThrottle.admit(
      JSON.stringify(['oidc_provider_incompatible', error.reason, error.message, error.name])
    )
    if (suppressed === undefined) return
    log.error(
      {
        event: 'oidc_provider_incompatible',
        ...common,
        errorClass: error.name,
        reason: error.reason,
        detail: error.message,
        ...(suppressed > 0 ? { suppressed } : {}),
      },
      'OIDC provider refused as incompatible'
    )
  }

  function safeFailure(
    error: unknown,
    res: Response,
    context: RefusalContext,
    includeRetryability = false
  ): void {
    logRefusal(error, context)
    if (error instanceof OidcAttemptRejectedError) {
      res.status(400).json({ error: 'oidc_attempt_rejected' })
      return
    }
    if (error instanceof OidcCredentialConfigurationError) {
      res.status(503).json({ error: 'oidc_configuration_unavailable' })
      return
    }
    if (error instanceof OidcProviderUnavailableError) {
      res.status(503).json({
        error: 'oidc_provider_unavailable',
        ...(includeRetryability ? { retrySameAttempt: error.retrySameAttempt } : {}),
      })
      return
    }
    if (error instanceof OidcProviderIncompatibleError) {
      res.status(503).json({ error: 'oidc_provider_incompatible' })
      return
    }
    if (error instanceof OidcPersistenceFailure) {
      res.status(503).json({
        error: 'oidc_storage_unavailable',
        ...(includeRetryability ? { retrySameAttempt: error.retrySameAttempt } : {}),
      })
      return
    }
    if (error instanceof OidcCallerCancelledError) {
      res.status(503).json({
        error: 'oidc_operation_cancelled',
        retrySameAttempt: !error.consumedAttempt,
      })
      return
    }
    res.status(503).json({ error: 'oidc_unavailable' })
  }

  return safeFailure
}

export function createExternalOidcProfileFlowRouter(
  gateway: K8sGateway,
  dependencies: ExternalOidcProfileFlowDependencies = {}
): Router {
  const getProvider = dependencies.getProvider ?? defaultProvider
  const createEngine = dependencies.createEngine ?? defaultEngine
  const signInMember: SignInMember =
    dependencies.signInMember ??
    ((proof, provider) => defaultSignInMember(gateway, proof, provider))
  const writeDesktopSignInContext =
    dependencies.writeDesktopSignInContext ?? defaultWriteDesktopSignInContext
  // Built once for the route set: its bucket counts every request's check.
  const checkInvitation = dependencies.checkInvitation ?? createOidcInvitationAttemptCheck()
  const writeInvitationSignInContext =
    dependencies.writeInvitationSignInContext ?? defaultWriteInvitationSignInContext
  const router = Router()
  const safeFailure = createOidcFailureAnswer(logger, dependencies.now)

  const edgeRateLimits = createExternalClientRateLimiters(
    'oidc_profile_flow',
    config.approvalRlExternalClientIpPerMin,
    config.approvalRlExternalEdgePerMin
  )
  router.use('/external/oidc/profile-flow', ...edgeRateLimits)

  /** The configured provider, or undefined once the 404 or 503 answer is sent. */
  function configuredProvider(res: Response): Provider | undefined {
    let provider: Provider | undefined
    try {
      provider = getProvider()
    } catch (error) {
      logConfigurationFailure(error)
      res.status(503).json({ error: 'oidc_configuration_unavailable' })
      return undefined
    }
    if (!provider) res.status(404).json({ error: 'oidc_not_configured' })
    return provider
  }

  router.get('/external/oidc/profile-flow/configuration', (_req, res) => {
    const provider = configuredProvider(res)
    if (!provider) return
    res.status(200).json({
      redirectUri: provider.redirectUri,
      memberAuthenticationActivated: provider.memberAuthenticationActivated,
      displayLabel: provider.displayLabel,
    })
  })

  router.post('/external/oidc/profile-flow/attempts', async (req, res) => {
    const provider = configuredProvider(res)
    if (!provider) return
    if (!validBinding(req.body?.browserBinding)) {
      return res.status(400).json({ error: 'invalid_oidc_attempt' })
    }
    const desktopSignIn = desktopSignInField(req.body.desktopSignIn)
    const invitation = invitationTokenField(req.body.invitationToken)
    // An attempt is for Desktop or from an invitation, never both, so an
    // invitation refusal never reaches the Desktop handoff page.
    if (
      desktopSignIn.status === 'invalid' ||
      invitation.status === 'invalid' ||
      (desktopSignIn.status === 'present' && invitation.status === 'present')
    ) {
      return res.status(400).json({ error: 'invalid_oidc_attempt' })
    }
    if (desktopSignIn.status === 'present' && !provider.memberAuthenticationActivated) {
      return res.status(409).json({ error: 'desktop_sign_in_unavailable' })
    }
    let result: Awaited<ReturnType<Engine['beginIdentityProofAttempt']>>
    let attempt: Readonly<{ authorizationUrl: string; expiresAt: string }>
    let invitationCheck: OidcInvitationCheck | undefined
    // The answer is built inside the try too: Express 4 does not catch an
    // async handler's throw, so any failure must reach safeFailure.
    try {
      // Started before the hub check, so the check's time comes out of the
      // operation's budget.
      const signal = oidcOperationSignal(req)
      // With member sign-in off the token is ignored and the hub is never
      // called: the attempt is the plain one it would be without the token.
      if (invitation.status === 'present' && provider.memberAuthenticationActivated) {
        invitationCheck = await checkInvitation({
          invitationToken: invitation.invitationToken,
          clientIp: externalClientIp(req),
        })
      }
      result = await createEngine(provider).beginIdentityProofAttempt({
        browserBinding: req.body.browserBinding,
        signal,
      })
      attempt = {
        authorizationUrl: result.authorizationUrl,
        expiresAt: result.expiresAt.toISOString(),
      }
    } catch (error) {
      return safeFailure(error, res, {
        registrationId: provider.registrationId,
        requestId: req.get('x-request-id'),
      })
    }
    // The claim reads the context in its own statement, so an attempt whose
    // context is missing would complete as a plain Profile sign-in. The
    // authorization URL therefore leaves only after the context is stored.
    if (desktopSignIn.status === 'present') {
      try {
        await writeDesktopSignInContext(result.attemptId, desktopSignIn.codeChallenge)
      } catch (error) {
        // A database error's detail can hold the challenge: class and code only.
        logger.error(
          { event: 'oidc_desktop_context_write_failed', ...errorSummary(error) },
          'OIDC Desktop sign-in context was not stored; the authorization URL was withheld'
        )
        return res.status(503).json({ error: 'oidc_storage_unavailable' })
      }
      return res.status(200).json({ ...attempt, signInContext: 'desktop_sign_in' })
    }
    // Only a pending member invitation the hub accepted carries a context. A
    // check that fell back leaves the plain attempt. Nothing is echoed.
    if (invitationCheck?.status === 'qualified') {
      try {
        await writeInvitationSignInContext(result.attemptId, invitationCheck.context)
      } catch (error) {
        // A database error's detail can hold the invited email: class and code only.
        logger.error(
          { event: 'oidc_invitation_context_write_failed', ...errorSummary(error) },
          'OIDC invitation sign-in context was not stored; the authorization URL was withheld'
        )
        return res.status(503).json({ error: 'oidc_storage_unavailable' })
      }
    }
    return res.status(200).json(attempt)
  })

  router.post('/external/oidc/profile-flow/complete', async (req, res) => {
    const provider = configuredProvider(res)
    if (!provider) return
    const input = oidcCompletionInput(req.body)
    if (!input) return res.status(400).json({ error: 'invalid_oidc_attempt' })
    let proof: VerifiedOidcIdentityProof
    try {
      proof = await createEngine(provider).completeIdentityProofAttempt(input, {
        signal: oidcOperationSignal(req),
      })
    } catch (error) {
      return safeFailure(
        error,
        res,
        {
          registrationId: provider.registrationId,
          requestId: req.get('x-request-id'),
          state: input.state,
        },
        true
      )
    }
    if (!provider.memberAuthenticationActivated) {
      return res.status(200).json({
        outcome: 'identity_proof_verified',
        memberAuthenticationActivated: false,
      })
    }
    return completeMemberSignIn(proof, provider, req, res)
  })

  async function completeMemberSignIn(
    proof: VerifiedOidcIdentityProof,
    provider: Provider,
    req: Request,
    res: Response
  ): Promise<void> {
    const audit = oidcSignInAudit(proof, req)
    let result: OidcMemberSignInResult
    try {
      result = await signInMember(proof, provider)
    } catch (error) {
      // The attempt is already consumed: the browser must start a new one.
      logger.error(
        { event: 'oidc_member_sign_in_failed', ...audit, ...errorSummary(error) },
        'OIDC member sign-in failed'
      )
      res.status(503).json({ error: 'oidc_storage_unavailable', retrySameAttempt: false })
      return
    }
    if (result.status === 'refused') {
      logOidcRefusal(logger, 'member', audit, result)
      res.status(200).json({
        outcome: 'refused',
        memberAuthenticationActivated: true,
        reason: result.reason,
      })
      return
    }
    const member = { ...audit, userId: result.userId }
    logOidcAccountChanges(logger, member, result)
    if (result.status === 'desktop_code_issued') {
      // Never the code: with the Desktop's verifier it redeems for a session.
      logger.info(
        { event: 'oidc_desktop_code_minted', ...member, teamless: result.teamless },
        'OIDC Desktop sign-in code minted'
      )
      res.status(200).json({
        outcome: 'desktop_code_issued',
        memberAuthenticationActivated: true,
        code: result.code,
        expiresInSeconds: result.expiresInSeconds,
      })
      return
    }
    logger.info(
      { event: 'oidc_member_signed_in', ...member, sessionContract: result.contract },
      'OIDC member signed in'
    )
    res.status(200).json({
      outcome: 'member_signed_in',
      memberAuthenticationActivated: true,
      token: result.token,
      sessionContract: result.contract,
    })
  }

  router.post('/external/oidc/profile-flow/cancel', async (req, res) => {
    const provider = configuredProvider(res)
    if (!provider) return
    const { state, browserBinding } = req.body ?? {}
    if (!validState(state) || !validBinding(browserBinding)) {
      return res.status(400).json({ error: 'invalid_oidc_attempt' })
    }
    try {
      const cancelled = await createEngine(provider).cancelIdentityProofAttempt({
        state,
        browserBinding,
      })
      if (!cancelled) return res.status(400).json({ error: 'oidc_attempt_rejected' })
      return res.status(200).json({ outcome: 'attempt_cancelled' })
    } catch (error) {
      safeFailure(
        error,
        res,
        {
          registrationId: provider.registrationId,
          requestId: req.get('x-request-id'),
          state,
        },
        true
      )
    }
  })

  return router
}
