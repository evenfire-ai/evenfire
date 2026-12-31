import type { RequestHandler, Response } from 'express'
import { pool } from '../../db.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { sendPasswordAdmissionError } from '../../middleware/passwordLoginAdmission.js'
import { rootLogger } from '../../observability/logger.js'
import { isValidAdminEmail } from '../../services/adminAuthService.js'
import {
  ControlAdminOnboardingNotSupportedError,
  registerAndSendControlAdminInvitation,
  registerAndSendControlAdminOnboarding,
  validateControlAdminInvitationToken,
} from '../../services/controlAdminInvitationRegistrationService.js'
import type { NewUserChannelGrantsGateway } from '../../services/directory/newUserChannelGrants.js'
import { beforeAdminEffect } from '../../services/identity/adminEffect.js'
import type { CanonicalAdminProof } from '../../services/identity/adminProof.js'
import {
  type AcceptanceRefusal,
  type InvitationLink,
  acceptAdministratorInvitation,
  openAdministratorInvitation,
} from '../../services/identity/administratorInvitationAcceptance.js'
import {
  inviteAdministrator,
  lookUpAddress,
  revokeAdministratorInvitation,
} from '../../services/identity/administratorInvitations.js'
import {
  prepareAdministratorOnboarding,
  requireObservedAdministrator,
} from '../../services/identity/administratorOnboarding.js'
import {
  DesignationError,
  type Observed,
  isGeneration,
} from '../../services/identity/designationRules.js'
import { memberRegistrationErrorResponse } from '../../services/memberRegistrationErrors.js'
import { answerRefusal } from './answerRefusal.js'
import { nameOrPasswordError } from './firstSetup.js'

/**
 * The invitations of administrators with unified accounts, and the mail to a member who
 * became one. The routes themselves are in controlAdmins.ts and auth.ts, which have the
 * ones of the old accounts too.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const textOf = (value: unknown) => (typeof value === 'string' ? value : '')

const bodyOf = (req: UiAuthedRequest) => (req.body ?? {}) as Record<string, unknown>

/** Says whose address it is, for the page that then asks to confirm it. */
export async function answerLookup(req: UiAuthedRequest, res: Response): Promise<void> {
  if (!req.adminAuth?.proof) {
    res.status(409).json({ error: 'unified_accounts_required' })
    return
  }
  const email = textOf(bodyOf(req).email).trim()
  if (!email) {
    res.status(400).json({ error: 'email is required' })
    return
  }
  try {
    const found = await lookUpAddress(email)
    if (found) res.status(200).json(found)
    else res.status(400).json({ error: 'email must be valid' })
  } catch (error) {
    answerRefusal(res, error)
  }
}

/** What the lookup has answered, or null when the request does not repeat it. */
function parseExpected(value: unknown): 'new_account' | Observed | null {
  if (value === 'new_account') return value
  if (!value || typeof value !== 'object') return null
  const { userId, adminGeneration } = value as Record<string, unknown>
  return typeof userId === 'string' && UUID_RE.test(userId) && isGeneration(adminGeneration)
    ? { userId, generation: adminGeneration }
    : null
}

const isAskedFor = (option: unknown) => option !== undefined && option !== false

/**
 * Promotes a member, or invites somebody who has no account. The mail goes out after
 * the commit. If it is not sent, the invitation ends, and a new request starts again. A
 * repeated request ends nothing then, because the first mail may have arrived, and it can
 * be repeated once more.
 */
export async function invite(
  req: UiAuthedRequest,
  res: Response,
  proof: CanonicalAdminProof
): Promise<void> {
  const body = bodyOf(req)
  const email = textOf(body.email).trim()
  if (!email) {
    res.status(400).json({ error: 'email is required' })
    return
  }
  // Nobody hands over their account by inviting, and there is one account for each
  // person, so none is paired with it.
  if (isAskedFor(body.replaceInviter) || isAskedFor(body.createDesktopAccess)) {
    res.status(400).json({ error: 'not_available_with_unified_accounts' })
    return
  }
  const expected = parseExpected(body.expected)
  if (!expected) {
    res.status(400).json({ error: 'expected_required' })
    return
  }
  const idempotencyKey = String(req.header('Idempotency-Key') || '').trim()
  if (!idempotencyKey) {
    res.status(400).json({ error: 'idempotency_key_required' })
    return
  }

  let outcome: Awaited<ReturnType<typeof inviteAdministrator>>
  try {
    outcome = await inviteAdministrator(proof, {
      email,
      expected,
      idempotencyKey,
      requestId: req.correlationId ?? null,
    })
  } catch (error) {
    answerRefusal(res, error)
    return
  }
  if (!outcome) {
    res.status(400).json({ error: 'email must be valid' })
    return
  }
  if (outcome.kind === 'promoted') {
    res.status(200).json(outcome)
    return
  }

  const { kind, invitation, needsMail, repeated } = outcome
  if (needsMail) {
    try {
      await registerAndSendControlAdminInvitation(
        invitation.email,
        invitation.id,
        invitation.createdAt,
        invitation.expiresAt,
        { check: () => beforeAdminEffect(req) }
      )
    } catch (sendError) {
      if (!repeated) await revokeAdministratorInvitation(invitation.id)
      throw sendError
    }
  }
  res.status(201).json({ kind, invitation })
}

/**
 * Tells a member that they are an administrator now. It is a request of its own, so that
 * the promotion stays whatever happens here. The same key sends the same mail again.
 */
export async function sendOnboardingEmail(req: UiAuthedRequest, res: Response): Promise<void> {
  const proof = req.adminAuth?.proof
  if (!proof) {
    res.status(409).json({ error: 'unified_accounts_required' })
    return
  }
  const userId = req.params.adminId
  if (!UUID_RE.test(userId)) {
    res.status(400).json({ error: 'Invalid user id format' })
    return
  }
  const { observedGeneration, observedEmail } = bodyOf(req)
  if (typeof observedEmail !== 'string') {
    res.status(400).json({ error: 'observedEmail is required' })
    return
  }
  const idempotencyKey = String(req.header('Idempotency-Key') || '').trim()
  if (!idempotencyKey) {
    res.status(400).json({ error: 'idempotency_key_required' })
    return
  }
  const target = { userId, generation: observedGeneration as string, email: observedEmail }
  try {
    const onboarding = await prepareAdministratorOnboarding(proof, target, idempotencyKey)
    // Again, because the locks are gone: nobody who was demoted since gets the mail, and
    // it goes to no address that the account does not have any more.
    const check = async () => {
      const { email } = await requireObservedAdministrator(pool, target)
      if (email !== onboarding.email) throw new DesignationError('target_changed')
      await beforeAdminEffect(req)
    }
    // Point of no return: whoever is demoted after the check, the mail goes out.
    await registerAndSendControlAdminOnboarding(onboarding, { check })
  } catch (error) {
    if (error instanceof ControlAdminOnboardingNotSupportedError) {
      const log = req.log ?? rootLogger
      log.warn({ event: error.code }, 'the member registration service is too old for this mail')
      res.status(error.status).json({ error: error.code, message: error.message })
      return
    }
    answerRefusal(res, error)
    return
  }
  res.status(200).json({ sent: true })
}

const STATUS: Record<AcceptanceRefusal, number> = {
  invalid_invitation: 404,
  already_accepted: 409,
  account_exists: 409,
  account_rules_not_in_force: 503,
}

const refuse = (res: Response, error: AcceptanceRefusal) =>
  res.status(STATUS[error]).json({ error })

/** What the signed link names, or null when the service that signed it refuses it. */
async function readLink(token: string, email: string): Promise<InvitationLink | null> {
  try {
    const link = await validateControlAdminInvitationToken(token, email || undefined)
    return { invitationId: link.invitationUuid, email: link.email }
  } catch (error) {
    if (memberRegistrationErrorResponse(error)) throw error
    // Every other error of the service is a refusal. The page gets the same answer for
    // each invitation that is not valid.
    return null
  }
}

/** Leaves the request to the route of the old accounts while those are in use. */
const withUnifiedAccounts =
  (handler: (...request: Parameters<RequestHandler>) => Promise<unknown>): RequestHandler =>
  async (req, res, next) => {
    if (!res.locals.unifiedAccounts) {
      next()
      return
    }
    try {
      await handler(req, res, next)
    } catch (error) {
      next(error)
    }
  }

/** The page of the link asks whether it can still be used. */
export const openInvitation = withUnifiedAccounts(async (req, res) => {
  const body = bodyOf(req)
  const token = textOf(body.token).trim()
  if (!token) return res.status(400).json({ error: 'token is required' })
  const link = await readLink(token, textOf(body.email).trim().toLowerCase())
  if (!link) return refuse(res, 'invalid_invitation')
  const opened = await openAdministratorInvitation(link)
  if ('error' in opened) return refuse(res, opened.error)
  return res.status(200).json({ valid: true, email: opened.email, invitationUuid: opened.id })
})

/** Creates the account. Whoever has it signs in afterwards, as at every other time. */
export const acceptInvitation = (gateway: NewUserChannelGrantsGateway): RequestHandler =>
  withUnifiedAccounts(async (req, res) => {
    const body = bodyOf(req)
    if (body.username !== undefined) return res.status(400).json({ error: 'username_not_used' })
    const token = textOf(body.token).trim()
    const email = textOf(body.email).trim().toLowerCase()
    const name = textOf(body.name).trim()
    const password = textOf(body.password)
    if (!token || !email || !name || !password) {
      return res.status(400).json({ error: 'token, email, name and password are required' })
    }
    if (!isValidAdminEmail(email)) return res.status(400).json({ error: 'email must be valid' })
    const error = nameOrPasswordError(name, password)
    if (error) return res.status(400).json({ error })

    const link = await readLink(token, email)
    if (!link) return refuse(res, 'invalid_invitation')
    try {
      const accepted = await acceptAdministratorInvitation(
        { ...link, name, password, requestId: req.correlationId ?? null },
        gateway
      )
      if ('error' in accepted) return refuse(res, accepted.error)
      return res.status(200).json({ completed: true, login: { email: accepted.email } })
    } catch (admissionError) {
      if (sendPasswordAdmissionError(admissionError, res)) return
      throw admissionError
    }
  })
