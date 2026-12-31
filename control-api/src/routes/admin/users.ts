import { type Response, Router } from 'express'
import type { K8sGateway } from '../../k8s.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import {
  createAdminUser,
  createPasswordSetupInvitationForUser,
  findMembership,
  getAdminUserContext,
  listTeams,
  listUsers,
  retireDesktopUser,
  saveMemberProfile,
  updateAdminUserContext,
} from '../../services/directory/index.js'
import { withOpenChannelAgents } from '../../services/directory/newUserChannelGrants.js'
import {
  excludeMember,
  listExclusions,
  parseExclusionScope,
  revertExclusion,
} from '../../services/externalChannelExclusionService.js'
import {
  disableIdentityByIdForUser,
  listActiveIdentitiesWithoutAccount,
  listEndedIdentities,
} from '../../services/externalChannelIdentityRevocationService.js'
import { changeEmail, newAddressOf } from '../../services/identity/accountEmail.js'
import { actingAdmin } from '../../services/identity/adminActor.js'
import { adminRoute, beforeAdminEffect, writeAsAdmin } from '../../services/identity/adminEffect.js'
import type { CanonicalAdminProof } from '../../services/identity/adminProof.js'
import {
  type DesignationResult,
  demoteUser,
  promoteUser,
  retireUser,
} from '../../services/identity/designation.js'
import type { Observed } from '../../services/identity/designationRules.js'
import type { LockRequest } from '../../services/identity/principalLocks.js'
import { disableVerifiedMediumAccount } from '../../services/workflowApprovalMediumIdentityService.js'
import {
  listVerifiedMediumAccountsWithPreference,
  preferVerifiedMediumAccount,
} from '../../services/workflowApprovalMediumPreferenceService.js'
import { answerRefusal } from './answerRefusal.js'
import { registerAdminUserAccessRoutes } from './userAccess.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Who is an administrator is shown to an administrator who is a member account. */
const showsDesignation = (req: UiAuthedRequest) => req.adminAuth?.proof !== undefined

/**
 * The part that promoting and demoting have in common: who asks, about whom, what they
 * saw, and which request it is. An old account cannot do either.
 */
async function changeDesignation(
  req: UiAuthedRequest,
  res: Response,
  change: (request: {
    proof: CanonicalAdminProof
    target: Observed
    idempotencyKey: string
    requestId: string | null
  }) => Promise<DesignationResult>
): Promise<void> {
  const proof = req.adminAuth?.proof
  if (!proof) {
    res.status(409).json({ error: 'unified_accounts_required' })
    return
  }
  const idempotencyKey = String(req.header('Idempotency-Key') || '').trim()
  if (!idempotencyKey) {
    res.status(400).json({ error: 'idempotency_key_required' })
    return
  }
  try {
    const result = await change({
      proof,
      target: { userId: req.params.userId, generation: req.body?.observedGeneration },
      idempotencyKey,
      requestId: req.correlationId ?? null,
    })
    res.status(200).json(result)
  } catch (error) {
    answerRefusal(res, error)
  }
}

/** The locks of a write that changes something of one person. */
const only = (userId: string): LockRequest => ({ population: false, userIds: [userId] })

async function userExists(userId: string): Promise<boolean> {
  return Boolean(await getAdminUserContext(userId))
}

/**
 * Stores the invitation, then sends the mail for it. A member administrator is asked
 * before each of the two. Point of no return: once the mail is out, the invitation is
 * made valid, whoever they are by then.
 */
async function sendPasswordSetup(req: UiAuthedRequest) {
  const { userId } = req.params
  if (req.adminAuth?.proof) {
    return createPasswordSetupInvitationForUser(userId, {
      store: insert => writeAsAdmin(req, db => insert(db!), only(userId)),
      beforeMail: () => beforeAdminEffect(req),
    })
  }
  await beforeAdminEffect(req)
  return writeAsAdmin(req, () => createPasswordSetupInvitationForUser(userId))
}

export function createAdminUsersRouter(gateway: K8sGateway): Router {
  const router = Router()

  // Every route of this router with a :userId or :teamId segment, including the access and
  // agent-grant routes registered below, refuses a malformed id before its handler runs.
  router.param('userId', (_req, res, next, value: string) => {
    if (!UUID_RE.test(value)) {
      res.status(400).json({ error: 'Invalid user id format' })
      return
    }
    next()
  })
  router.param('teamId', (_req, res, next, value: string) => {
    if (!UUID_RE.test(value)) {
      res.status(400).json({ error: 'Invalid team id format' })
      return
    }
    next()
  })

  router.get('/admin/users', async (req: UiAuthedRequest, res, next) => {
    try {
      const q = String(req.query.q || '')
      const activeOnly = req.query.active === 'true'
      const items = await listUsers(q, {
        includeRetired: !activeOnly,
        ...(showsDesignation(req) ? { withDesignation: true } : {}),
      })
      res.status(200).json({ items })
    } catch (error) {
      next(error)
    }
  })

  router.post(
    '/admin/users',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      const typed = String(req.body?.email || '').trim()
      const name = String(req.body?.name || '').trim()
      if (!typed) {
        res.status(400).json({ error: 'email is required' })
        return
      }
      const email = req.adminAuth?.proof ? await newAddressOf(typed) : typed.toLowerCase()
      if (!email) {
        res.status(400).json({ error: 'email must be valid' })
        return
      }
      const input = { gateway, operatorSub: actingAdmin(req.adminAuth!), email, name }
      try {
        // The cluster is read between two transactions, never inside of one.
        const user = await withOpenChannelAgents(gateway, openChannelAgents =>
          writeAsAdmin(req, db =>
            createAdminUser(db ? { ...input, within: { db, openChannelAgents } } : input)
          )
        )
        res.status(201).json(user)
      } catch (error) {
        // With unified accounts another spelling of an address conflicts as well.
        if ((error as { code?: string } | null)?.code !== '23505') throw error
        res
          .status(409)
          .json({ error: 'email_already_exists', message: 'A user with this email already exists' })
      }
    })
  )

  router.get('/admin/users/:userId/teams', async (req, res, next) => {
    try {
      res
        .status(200)
        .json(await listTeams(req.params.userId, String(req.query.currentTeamId || '')))
    } catch (error) {
      next(error)
    }
  })

  router.get('/admin/users/:userId/workflow-approval-mediums', async (req, res, next) => {
    try {
      if (!(await userExists(req.params.userId))) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      res.status(200).json({
        items: await listVerifiedMediumAccountsWithPreference(req.params.userId),
        identities: await listActiveIdentitiesWithoutAccount(req.params.userId),
        endedIdentities: await listEndedIdentities(req.params.userId),
      })
    } catch (error) {
      next(error)
    }
  })

  router.delete(
    '/admin/users/:userId/workflow-approval-mediums/identities/:identityId',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      if (!req.adminAuth?.sub) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const removedBy = actingAdmin(req.adminAuth)
      const userId = req.params.userId
      const identityId = String(req.params.identityId || '').trim()
      if (!UUID_RE.test(identityId)) {
        res.status(400).json({ error: 'Invalid identity id format' })
        return
      }
      const identity = { userId, identityId, reason: 'admin_removal', removedBy } as const
      try {
        const disabled = await writeAsAdmin(
          req,
          db =>
            db ? disableIdentityByIdForUser(identity, db) : disableIdentityByIdForUser(identity),
          only(userId)
        )
        res.status(disabled ? 204 : 404).send()
      } catch (error) {
        if (!(error instanceof Error && error.message === 'identity_has_account')) throw error
        res.status(409).json({ error: error.message })
      }
    })
  )

  router.put(
    '/admin/users/:userId/workflow-approval-mediums/:accountId/preference',
    adminRoute('database', async (req, res) => {
      const { userId } = req.params
      const accountId = String(req.params.accountId || '').trim()
      if (!UUID_RE.test(accountId)) {
        res.status(400).json({ error: 'Invalid account id format' })
        return
      }
      const account = await writeAsAdmin(
        req,
        db =>
          db
            ? preferVerifiedMediumAccount({ userId, accountId }, db)
            : preferVerifiedMediumAccount({ userId, accountId }),
        only(userId)
      )
      if (!account) {
        res.status(404).json({ error: 'medium_account_not_found' })
        return
      }
      res.status(200).json({ ok: true, account })
    })
  )

  router.delete(
    '/admin/users/:userId/workflow-approval-mediums/:accountId',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      if (!req.adminAuth?.sub) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const removedBy = actingAdmin(req.adminAuth)
      const { userId } = req.params
      const accountId = String(req.params.accountId || '').trim()
      if (!UUID_RE.test(accountId)) {
        res.status(400).json({ error: 'Invalid account id format' })
        return
      }
      const account = { userId, accountId, removedBy }
      const disabled = await writeAsAdmin(
        req,
        db =>
          db ? disableVerifiedMediumAccount(account, db) : disableVerifiedMediumAccount(account),
        only(userId)
      )
      res.status(disabled ? 204 : 404).send()
    })
  )

  // Whom an administrator keeps out of the External channels (Slack, Teams,
  // Telegram). It changes nothing on the web, in Desktop or in the agent grants.
  // A retired member is accepted, so an exclusion can still be read and reverted.
  router.get(
    '/admin/users/:userId/external-channel-exclusions',
    async (req: UiAuthedRequest, res, next) => {
      try {
        if (!req.adminAuth?.sub) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        if (!(await userExists(req.params.userId))) {
          res.status(404).json({ error: 'not_found' })
          return
        }
        res.status(200).json(await listExclusions(req.params.userId))
      } catch (error) {
        next(error)
      }
    }
  )

  router.post(
    '/admin/users/:userId/external-channel-exclusions',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      if (!req.adminAuth?.sub) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const createdBy = actingAdmin(req.adminAuth)
      const { userId } = req.params
      const scope = parseExclusionScope(req.body?.scope)
      if (!scope) {
        res.status(400).json({ error: 'invalid_exclusion_scope' })
        return
      }
      const exclusion = { userId, scope, createdBy }
      const result = await writeAsAdmin(
        req,
        db => (db ? excludeMember(exclusion, db) : excludeMember(exclusion)),
        only(userId)
      )
      if (result.kind !== 'excluded') {
        res.status(404).json({ error: 'not_found' })
        return
      }
      res.status(result.created ? 201 : 200).json(result.exclusion)
    })
  )

  router.delete(
    '/admin/users/:userId/external-channel-exclusions/:exclusionId',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      if (!req.adminAuth?.sub) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const revertedBy = actingAdmin(req.adminAuth)
      const { userId, exclusionId } = req.params
      if (!UUID_RE.test(exclusionId)) {
        res.status(400).json({ error: 'Invalid exclusion id format' })
        return
      }
      const exclusion = { userId, exclusionId, revertedBy }
      const reverted = await writeAsAdmin(
        req,
        db => (db ? revertExclusion(exclusion, db) : revertExclusion(exclusion)),
        only(userId)
      )
      res.status(reverted ? 204 : 404).send()
    })
  )

  router.post(
    '/admin/users/:userId/invitations/password-setup/resend',
    adminRoute('both', async (req: UiAuthedRequest, res) => {
      const result = await sendPasswordSetup(req)
      if ('error' in result) {
        if (result.error === 'not_found') {
          res.status(404).json({ error: 'not_found' })
          return
        }
        if (result.error === 'password_already_set') {
          res.status(409).json({ error: 'password_already_set' })
          return
        }
        if (result.error === 'no_accepted_invitation') {
          res.status(409).json({ error: 'no_accepted_invitation' })
          return
        }
        if (result.error === 'oidc_linked') {
          res.status(409).json({ error: 'oidc_linked' })
          return
        }
      }
      res.status(200).json(result)
    })
  )

  router.get('/admin/users/:userId/context', async (req: UiAuthedRequest, res, next) => {
    try {
      const { userId } = req.params
      const context = await (showsDesignation(req)
        ? getAdminUserContext(userId, { withDesignation: true })
        : getAdminUserContext(userId))
      if (!context) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      res.status(200).json(context)
    } catch (error) {
      next(error)
    }
  })

  // With old accounts this saves the address as well. With unified accounts the address
  // has a route of its own, below.
  router.put(
    '/admin/users/:userId/context',
    adminRoute('database', async (req, res) => {
      const { userId } = req.params
      const { email, channels } = (req.body ?? {}) as { email?: unknown; channels?: unknown }
      // What is no text is the address of nobody.
      const given = email === undefined || typeof email === 'string' ? email : ''
      const hasName = Object.prototype.hasOwnProperty.call(req.body || {}, 'name')
      const name = hasName ? String(req.body?.name || '').trim() : undefined
      try {
        const updated = await writeAsAdmin(
          req,
          db =>
            db
              ? saveMemberProfile(db, userId, { email: given, name, channels })
              : updateAdminUserContext(
                  userId,
                  String(email || '')
                    .trim()
                    .toLowerCase(),
                  name,
                  channels
                ),
          only(userId)
        )
        if (!updated) {
          res.status(404).json({ error: 'not_found' })
          return
        }
        res.status('error' in updated ? 409 : 200).json(updated)
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== '23505') throw error
        res.status(409).json({ error: 'email_already_exists' })
      }
    })
  )

  /** Changes what somebody else signs in with. Their own is changed under /admin/settings. */
  router.post(
    '/admin/users/:userId/email',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      const proof = req.adminAuth?.proof
      if (!proof) {
        res.status(409).json({ error: 'unified_accounts_required' })
        return
      }
      const { observedGeneration, observedEmail, email } = (req.body ?? {}) as Record<
        string,
        unknown
      >
      if (typeof observedEmail !== 'string') {
        res.status(400).json({ error: 'observedEmail is required' })
        return
      }
      if (typeof email !== 'string' || !email.trim()) {
        res.status(400).json({ error: 'email is required' })
        return
      }
      const newEmail = await newAddressOf(email)
      if (!newEmail) {
        res.status(400).json({ error: 'email must be valid' })
        return
      }
      const target = {
        userId: req.params.userId,
        generation: observedGeneration as string,
        email: observedEmail,
      }
      try {
        res.status(200).json(await changeEmail(proof, target, newEmail))
      } catch (error) {
        answerRefusal(res, error)
      }
    })
  )

  router.get('/admin/users/:userId/memberships/:teamId', async (req, res, next) => {
    try {
      const membership = await findMembership(req.params.userId, req.params.teamId)
      if (!membership) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      res.status(200).json(membership)
    } catch (error) {
      next(error)
    }
  })

  registerAdminUserAccessRoutes(router, gateway)

  router.post(
    '/admin/users/:userId/promote',
    adminRoute('database', (req, res) =>
      changeDesignation(req, res, ({ proof, target, idempotencyKey, requestId }) =>
        promoteUser(proof, target, idempotencyKey, requestId)
      )
    )
  )

  router.post(
    '/admin/users/:userId/demote',
    adminRoute('database', (req, res) =>
      changeDesignation(req, res, ({ proof, target, idempotencyKey, requestId }) =>
        demoteUser(proof, target, req.body?.confirm, idempotencyKey, requestId)
      )
    )
  )

  /** Governed retirement requires the authenticated administrator and replay key. */
  router.delete(
    '/admin/users/:userId',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      if (!req.adminAuth?.sub) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const { proof, sub } = req.adminAuth
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
      if (!reason) {
        res.status(400).json({ error: 'reason_required' })
        return
      }
      const idempotencyKey = String(req.header('Idempotency-Key') || '').trim()
      if (!idempotencyKey) {
        res.status(400).json({ error: 'idempotency_key_required' })
        return
      }
      const requestId = req.correlationId ?? null
      try {
        const result = proof
          ? await retireUser(proof, {
              userId: req.params.userId,
              observedGeneration: req.body?.observedGeneration,
              confirm: req.body?.confirm,
              reason,
              idempotencyKey,
              requestId,
            })
          : await writeAsAdmin(req, () =>
              retireDesktopUser(
                { kind: 'control_admin', controlAdminId: sub },
                req.params.userId,
                reason,
                idempotencyKey,
                requestId
              )
            )
        res.status(200).json({ deleted: true, id: result.id })
      } catch (error) {
        answerRefusal(res, error)
      }
    })
  )

  return router
}
