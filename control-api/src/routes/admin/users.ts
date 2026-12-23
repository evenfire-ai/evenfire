import { Router } from 'express'
import type { K8sGateway } from '../../k8s.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import {
  DesktopUserRetirementError,
  createAdminUser,
  createPasswordSetupInvitationForUser,
  findMembership,
  getAdminUserContext,
  listTeams,
  listUsers,
  retireDesktopUser,
  updateAdminUserContext,
} from '../../services/directory/index.js'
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
import { disableVerifiedMediumAccount } from '../../services/workflowApprovalMediumIdentityService.js'
import {
  listVerifiedMediumAccountsWithPreference,
  preferVerifiedMediumAccount,
} from '../../services/workflowApprovalMediumPreferenceService.js'
import { registerAdminUserAccessRoutes } from './userAccess.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function userExists(userId: string): Promise<boolean> {
  return Boolean(await getAdminUserContext(userId))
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

  router.get('/admin/users', async (req, res, next) => {
    try {
      const q = String(req.query.q || '')
      const activeOnly = req.query.active === 'true'
      res.status(200).json({ items: await listUsers(q, { includeRetired: !activeOnly }) })
    } catch (error) {
      next(error)
    }
  })

  router.post('/admin/users', async (req: UiAuthedRequest, res, next) => {
    try {
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase()
      const name = String(req.body?.name || '').trim()
      if (!email) {
        res.status(400).json({ error: 'email is required' })
        return
      }
      const user = await createAdminUser({
        gateway,
        operatorSub: req.adminAuth!.sub,
        email,
        name,
      })
      res.status(201).json(user)
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === '23505') {
        res
          .status(409)
          .json({ error: 'email_already_exists', message: 'A user with this email already exists' })
        return
      }
      next(error)
    }
  })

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
    async (req: UiAuthedRequest, res, next) => {
      try {
        const removedBy = req.adminAuth?.sub
        if (!removedBy) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        const userId = req.params.userId
        const identityId = String(req.params.identityId || '').trim()
        if (!UUID_RE.test(identityId)) {
          res.status(400).json({ error: 'Invalid identity id format' })
          return
        }
        const disabled = await disableIdentityByIdForUser({
          userId,
          identityId,
          reason: 'admin_removal',
          removedBy,
        })
        res.status(disabled ? 204 : 404).send()
      } catch (error) {
        if (error instanceof Error && error.message === 'identity_has_account') {
          res.status(409).json({ error: error.message })
          return
        }
        next(error)
      }
    }
  )

  router.put(
    '/admin/users/:userId/workflow-approval-mediums/:accountId/preference',
    async (req, res, next) => {
      try {
        const accountId = String(req.params.accountId || '').trim()
        if (!UUID_RE.test(accountId)) {
          res.status(400).json({ error: 'Invalid account id format' })
          return
        }
        const account = await preferVerifiedMediumAccount({ userId: req.params.userId, accountId })
        if (!account) {
          res.status(404).json({ error: 'medium_account_not_found' })
          return
        }
        res.status(200).json({ ok: true, account })
      } catch (error) {
        next(error)
      }
    }
  )

  router.delete(
    '/admin/users/:userId/workflow-approval-mediums/:accountId',
    async (req: UiAuthedRequest, res, next) => {
      try {
        const removedBy = req.adminAuth?.sub
        if (!removedBy) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        const accountId = String(req.params.accountId || '').trim()
        if (!UUID_RE.test(accountId)) {
          res.status(400).json({ error: 'Invalid account id format' })
          return
        }
        const disabled = await disableVerifiedMediumAccount({
          userId: req.params.userId,
          accountId,
          removedBy,
        })
        res.status(disabled ? 204 : 404).send()
      } catch (error) {
        next(error)
      }
    }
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
        res.status(200).json({ items: await listExclusions(req.params.userId) })
      } catch (error) {
        next(error)
      }
    }
  )

  router.post(
    '/admin/users/:userId/external-channel-exclusions',
    async (req: UiAuthedRequest, res, next) => {
      try {
        const createdBy = req.adminAuth?.sub
        if (!createdBy) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        const scope = parseExclusionScope(req.body?.scope)
        if (!scope) {
          res.status(400).json({ error: 'invalid_exclusion_scope' })
          return
        }
        const result = await excludeMember({ userId: req.params.userId, scope, createdBy })
        if (result.kind !== 'excluded') {
          res.status(404).json({ error: 'not_found' })
          return
        }
        res.status(result.created ? 201 : 200).json(result.exclusion)
      } catch (error) {
        next(error)
      }
    }
  )

  router.delete(
    '/admin/users/:userId/external-channel-exclusions/:exclusionId',
    async (req: UiAuthedRequest, res, next) => {
      try {
        const revertedBy = req.adminAuth?.sub
        if (!revertedBy) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        const { userId, exclusionId } = req.params
        if (!UUID_RE.test(exclusionId)) {
          res.status(400).json({ error: 'Invalid exclusion id format' })
          return
        }
        const reverted = await revertExclusion({ userId, exclusionId, revertedBy })
        res.status(reverted ? 204 : 404).send()
      } catch (error) {
        next(error)
      }
    }
  )

  router.post('/admin/users/:userId/invitations/password-setup/resend', async (req, res, next) => {
    try {
      const result = await createPasswordSetupInvitationForUser(req.params.userId)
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
    } catch (error) {
      next(error)
    }
  })

  router.get('/admin/users/:userId/context', async (req, res, next) => {
    try {
      const context = await getAdminUserContext(req.params.userId)
      if (!context) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      res.status(200).json(context)
    } catch (error) {
      next(error)
    }
  })

  router.put('/admin/users/:userId/context', async (req, res, next) => {
    try {
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase()
      const hasName = Object.prototype.hasOwnProperty.call(req.body || {}, 'name')
      const name = hasName ? String(req.body?.name || '').trim() : undefined
      const updated = await updateAdminUserContext(
        req.params.userId,
        email,
        name,
        req.body?.channels
      )
      if (!updated) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      res.status(200).json(updated)
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === '23505') {
        res.status(409).json({ error: 'email_already_exists' })
        return
      }
      next(error)
    }
  })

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

  /** Governed retirement requires the authenticated Control Admin and replay key. */
  router.delete('/admin/users/:userId', async (req: UiAuthedRequest, res, next) => {
    try {
      const controlAdminId = req.adminAuth?.sub
      if (!controlAdminId) {
        return res.status(401).json({ error: 'Unauthorized' })
      }
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
      if (!reason) return res.status(400).json({ error: 'reason_required' })
      const idempotencyKey = String(req.header('Idempotency-Key') || '').trim()
      if (!idempotencyKey) return res.status(400).json({ error: 'idempotency_key_required' })
      const result = await retireDesktopUser(
        { kind: 'control_admin', controlAdminId },
        req.params.userId,
        reason,
        idempotencyKey,
        req.correlationId ?? null
      )
      return res.status(200).json({ deleted: true, id: result.id })
    } catch (error) {
      if (error instanceof DesktopUserRetirementError) {
        if (error.code === 'not_found') return res.status(404).json({ error: 'not_found' })
        if (error.code === 'invalid_input') {
          return res.status(400).json({ error: 'invalid_retirement_input' })
        }
        return res.status(409).json({ error: error.code })
      }
      next(error)
    }
  })

  return router
}
