import { type NextFunction, type Response, Router } from 'express'
import bcrypt from 'bcryptjs'
import { pool } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import { type UiAuthedRequest, requireAuthForControlUI } from '../../middleware/controlUIAuth.js'
import { requireLegacyAdminAuthority } from '../../middleware/legacyAdminAuthority.js'
import { sendPasswordAdmissionError } from '../../middleware/passwordLoginAdmission.js'
import {
  createControlAdminEmailChangeRequest,
  createControlAdminInvitation,
  deleteControlAdmin,
  findAdminById,
  getPendingControlAdminEmailChangeForAdmin,
  isValidAdminEmail,
  isValidAdminUsername,
  listControlAdmins,
  revokeControlAdminEmailChangeRequest,
  revokeControlAdminInvitation,
  updateAdminPassword,
  updateAdminUsername,
} from '../../services/adminAuthService.js'
import {
  changeAdministratorPassword,
  hashAfterCurrentPassword,
} from '../../services/auth/administratorPassword.js'
import {
  registerAndSendControlAdminEmailConfirmation,
  registerAndSendControlAdminInvitation,
} from '../../services/controlAdminInvitationRegistrationService.js'
import {
  findMemberByEmail,
  provisionMemberFromAdmin,
} from '../../services/directory/adminProvisioning.js'
import { revokePendingInvitation } from '../../services/directory/index.js'
import { normalizeTeamRoleInput } from '../../services/directory/types.js'
import {
  GfsDesktopOperatorLinkError,
  gfsDesktopOperatorLinkService,
} from '../../services/gfsDesktopOperatorLinkService.js'
import { logAccountChange } from '../../services/identity/accountChangeLog.js'
import {
  type OwnEmailChange,
  newAddressOf,
  pendingOwnEmailChange,
  requestOwnEmailChange,
} from '../../services/identity/accountEmail.js'
import { type LegacyAdminId, actingAdmin } from '../../services/identity/adminActor.js'
import {
  adminRoute,
  beforeAdminEffect,
  withEffectCheck,
  writeAsAdmin,
} from '../../services/identity/adminEffect.js'
import {
  listAdministrators,
  revokeAdministratorInvitation,
} from '../../services/identity/administratorInvitations.js'
import { findMemberAdministrator } from '../../services/identity/memberAdministrator.js'
import { answerLookup, invite, sendOnboardingEmail } from './administratorInvitations.js'
import {
  reactivateCanonicalOperatorLink,
  readCanonicalOperatorLink,
  revokeCanonicalOperatorLink,
} from './canonicalOperatorLinks.js'

function readString(value: unknown): string {
  return String(value || '').trim()
}

const ADMIN_PASSWORD_MIN_LENGTH = 8
const ADMIN_PASSWORD_MAX_LENGTH = 256

/**
 * For what only the old administrator accounts have. Their own sessions pass without
 * another question: the guard has asked it for them.
 */
function oldOnly(req: UiAuthedRequest, res: Response, next: NextFunction): void {
  if (req.adminAuth?.proof) void requireLegacyAdminAuthority(req, res, next)
  else next()
}

/**
 * For what has no meaning with unified accounts. Each old account is disabled then and
 * only kept for the history, and an administrator is a member already.
 */
function withoutUnifiedAccounts(req: UiAuthedRequest, res: Response, next: NextFunction): void {
  if (req.adminAuth?.proof) res.status(409).json({ error: 'unified_accounts' })
  else next()
}

/** Only the check of a write, for a request that finds its work done already. */
const NOTHING_TO_WRITE = async () => {}

export function createAdminControlAdminsRouter(gateway: K8sGateway): Router {
  const router = Router()

  router.get('/admin/settings/me', async (req: UiAuthedRequest, res, next) => {
    try {
      const proof = req.adminAuth?.proof
      if (proof) {
        const me = await findMemberAdministrator(pool, proof.userId)
        if (!me) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        const pending = await pendingOwnEmailChange(proof.userId)
        const pendingEmailChange = pending && {
          email: pending.email,
          expiresAt: pending.expiresAt.toISOString(),
          createdAt: pending.createdAt.toISOString(),
        }
        res.status(200).json({ me: { ...me, pendingEmailChange } })
        return
      }
      const adminId = req.adminAuth?.sub
      const admin = adminId ? await findAdminById(adminId) : null
      if (!admin) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const pendingEmailChange = await getPendingControlAdminEmailChangeForAdmin(admin.id)
      res.status(200).json({
        me: {
          id: admin.id,
          username: admin.username,
          email: admin.email,
          role: admin.role,
          pendingEmailChange: pendingEmailChange
            ? {
                email: pendingEmailChange.email,
                expiresAt: pendingEmailChange.expiresAt.toISOString(),
                createdAt: pendingEmailChange.createdAt.toISOString(),
              }
            : null,
        },
      })
    } catch (error) {
      next(error)
    }
  })

  router.get('/admin/settings/bridge-status', oldOnly, async (req: UiAuthedRequest, res, next) => {
    try {
      const adminId = req.adminAuth?.sub
      const admin = adminId ? await findAdminById(adminId) : null
      if (!admin) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const pendingEmailChange = await getPendingControlAdminEmailChangeForAdmin(admin.id)
      const member = admin.email ? await findMemberByEmail(admin.email) : null
      res.status(200).json({
        admin: {
          id: admin.id,
          username: admin.username,
          email: admin.email,
          emailConfirmed: Boolean(admin.email && !pendingEmailChange),
          pendingEmailChange: pendingEmailChange
            ? {
                email: pendingEmailChange.email,
                expiresAt: pendingEmailChange.expiresAt.toISOString(),
                createdAt: pendingEmailChange.createdAt.toISOString(),
              }
            : null,
        },
        member,
      })
    } catch (error) {
      next(error)
    }
  })

  router.patch(
    '/admin/settings/username',
    oldOnly,
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      const adminId = req.adminAuth?.sub
      if (!adminId) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      const username = readString(req.body?.username)
      if (!username) {
        res.status(400).json({ error: 'username is required' })
        return
      }
      if (!isValidAdminUsername(username)) {
        res.status(400).json({
          error:
            'username must be 3-64 characters and use letters, numbers, dots, dashes or underscores',
        })
        return
      }

      const result = await writeAsAdmin(req, () => updateAdminUsername(adminId, username))
      if ('error' in result) {
        const status = result.error === 'not_found' ? 404 : 409
        res.status(status).json({ error: result.error })
        return
      }

      res.status(200).json({
        me: {
          id: result.id,
          username: result.username,
          email: result.email,
          role: result.role,
        },
      })
    })
  )

  router.post(
    '/admin/settings/email-change',
    adminRoute('both', async (req: UiAuthedRequest, res) => {
      const { sub: adminId, proof } = req.adminAuth ?? {}
      if (!adminId) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      const typed = readString(req.body?.email)
      if (!typed) {
        res.status(400).json({ error: 'email is required' })
        return
      }
      const lowerCase = typed.toLowerCase()
      const email = proof
        ? await newAddressOf(typed)
        : isValidAdminEmail(lowerCase)
          ? lowerCase
          : null
      if (!email) {
        res.status(400).json({ error: 'email must be valid' })
        return
      }

      const confirmation = await writeAsAdmin<
        OwnEmailChange | { error: 'not_found' | 'duplicate_email' }
      >(
        req,
        db =>
          db && proof
            ? requestOwnEmailChange(db, proof.userId, email)
            : createControlAdminEmailChangeRequest(adminId, email),
        { population: false, userIds: proof ? [proof.userId] : [] }
      )
      if ('error' in confirmation) {
        const status = confirmation.error === 'not_found' ? 404 : 409
        res.status(status).json({ error: confirmation.error })
        return
      }

      try {
        await withEffectCheck(req, check =>
          registerAndSendControlAdminEmailConfirmation(
            confirmation.email,
            confirmation.id,
            confirmation.createdAt.toISOString(),
            confirmation.expiresAt.toISOString(),
            { check }
          )
        )
      } catch (sendError) {
        await revokeControlAdminEmailChangeRequest(confirmation.id)
        throw sendError
      }

      res.status(202).json({
        confirmation: {
          id: confirmation.id,
          email: confirmation.email,
          status: confirmation.status,
          expiresAt: confirmation.expiresAt.toISOString(),
          createdAt: confirmation.createdAt.toISOString(),
        },
      })
    })
  )

  router.post(
    '/admin/settings/password',
    adminRoute('database', async (req: UiAuthedRequest, res, next) => {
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

      const currentPassword = String(req.body?.currentPassword || '')
      const newPassword = String(req.body?.newPassword || '')
      if (!currentPassword || !newPassword) {
        res.status(400).json({ error: 'currentPassword and newPassword are required' })
        return
      }
      if (
        newPassword.length < ADMIN_PASSWORD_MIN_LENGTH ||
        newPassword.length > ADMIN_PASSWORD_MAX_LENGTH
      ) {
        res.status(400).json({ error: 'newPassword must be between 8 and 256 characters' })
        return
      }

      let hashed: string | null
      if ('passwordHash' in admin) {
        const currentPasswordOk = await bcrypt.compare(currentPassword, admin.passwordHash)
        hashed = currentPasswordOk ? await bcrypt.hash(newPassword, 12) : null
      } else {
        try {
          hashed = await hashAfterCurrentPassword(admin, currentPassword, newPassword)
        } catch (error) {
          if (!sendPasswordAdmissionError(error, res)) next(error)
          return
        }
      }
      if (hashed === null) {
        res.status(401).json({ error: 'current_password_invalid' })
        return
      }

      // Whatever changed the member after the check has raised the generation, and the
      // write is then refused.
      const passwordHash = hashed
      const generation = await writeAsAdmin(
        req,
        async db => {
          if (db) return changeAdministratorPassword(db, admin.id, passwordHash)
          await updateAdminPassword(admin.id, passwordHash)
          return null
        },
        { population: false, userIds: [admin.id] }
      )
      if (generation !== null) {
        logAccountChange({
          action: 'password_change',
          userId: admin.id,
          actorKind: 'canonical_admin',
          actorId: admin.id,
          generation,
        })
      }
      res.status(200).json({ updated: true })
    })
  )

  router.get('/admin/control-admins', async (req: UiAuthedRequest, res, next) => {
    try {
      if (!req.adminAuth?.sub) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      const { proof } = req.adminAuth
      const result = await (proof ? listAdministrators(proof.userId) : listControlAdmins())
      res.status(200).json(result)
    } catch (error) {
      next(error)
    }
  })

  router.post('/admin/control-admin-invitations/lookup', adminRoute('read', answerLookup))

  // `database` and not `both`: with unified accounts a member is promoted, and nothing
  // is sent. The mail has its own check in front of it.
  router.post(
    '/admin/control-admin-invitations',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      const { sub: invitedByAdminId, proof } = req.adminAuth ?? {}
      if (!invitedByAdminId) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      if (proof) {
        await invite(req, res, proof)
        return
      }

      const email = readString(req.body?.email).toLowerCase()
      if (!email) {
        res.status(400).json({ error: 'email is required' })
        return
      }
      if (!isValidAdminEmail(email)) {
        res.status(400).json({ error: 'email must be valid' })
        return
      }

      const replaceInviterInput: unknown = req.body?.replaceInviter
      if (replaceInviterInput !== undefined && typeof replaceInviterInput !== 'boolean') {
        res.status(400).json({ error: 'replaceInviter must be a boolean' })
        return
      }
      const createDesktopAccess = req.body?.createDesktopAccess === true
      const teamsInput: unknown[] =
        createDesktopAccess && Array.isArray(req.body?.teams) ? req.body.teams : []
      const teamAssignments = teamsInput
        .map(item => {
          const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
          const teamId = readString(row.teamId || row.id)
          const role = normalizeTeamRoleInput(row.role) || 'member'
          return teamId ? { teamId, role } : null
        })
        .filter((item): item is { teamId: string; role: 'admin' | 'inviter' | 'member' } =>
          Boolean(item)
        )
      const created = await writeAsAdmin(req, () =>
        createControlAdminInvitation(email, invitedByAdminId, {
          replaceInviter: replaceInviterInput === true,
          ...(createDesktopAccess ? { desktopAccess: { teamAssignments } } : {}),
        })
      )
      if ('error' in created) {
        res.status(409).json({ error: created.error })
        return
      }
      const invitation = 'invitation' in created ? created.invitation : created
      const desktopInvitation = 'desktopInvitation' in created ? created.desktopInvitation : null

      try {
        await beforeAdminEffect(req)
        await registerAndSendControlAdminInvitation(
          invitation.email,
          invitation.id,
          invitation.createdAt.toISOString(),
          invitation.expiresAt.toISOString(),
          {
            desktopTeamNames: desktopInvitation?.teams.map(team => team.name) || [],
          }
        )
      } catch (sendError) {
        await revokeControlAdminInvitation(invitation.id)
        if (desktopInvitation) {
          await revokePendingInvitation(desktopInvitation.team_id, desktopInvitation.id)
        }
        throw sendError
      }

      res.status(201).json({
        invitation: {
          id: invitation.id,
          email: invitation.email,
          status: invitation.status,
          expiresAt: invitation.expiresAt.toISOString(),
          createdAt: invitation.createdAt.toISOString(),
          replaceInviter: invitation.replaceInviter,
        },
      })
    })
  )

  router.post(
    '/admin/control-admins/:adminId/onboarding-email',
    adminRoute('both', sendOnboardingEmail)
  )

  router.get(
    '/admin/control-admins/:adminId/gfs-operator-link',
    async (req: UiAuthedRequest, res, next) => {
      try {
        const adminId = readString(req.params.adminId)
        if (!adminId) return void res.status(400).json({ error: 'adminId is required' })
        // The proof makes it the session of a member account. Every id in the path
        // is then a member's, and nothing below reads it as an old account.
        if (req.adminAuth?.proof) {
          const { status, body } = await readCanonicalOperatorLink(adminId)
          return void res.status(status).json(body)
        }
        const link = await gfsDesktopOperatorLinkService.getLinkForControlAdmin(adminId)
        res.status(200).json({
          gfsOperatorLinkStatus: link?.state === 'active' ? 'active' : 'revoked',
          controlAdminId: adminId,
          desktopUserId: link?.desktopUserId ?? null,
          generation: link?.generation ?? null,
          rowVersion: link?.rowVersion ?? null,
          revocationReason: link?.revocationReason ?? null,
        })
      } catch (error) {
        next(error)
      }
    }
  )

  router.delete(
    '/admin/control-admin-invitations/:invitationId',
    requireAuthForControlUI,
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      const adminId = req.adminAuth?.sub
      if (!adminId) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      const invitationId = readString(req.params.invitationId)
      if (!invitationId) {
        res.status(400).json({ error: 'invitationId is required' })
        return
      }

      await writeAsAdmin(req, async db => {
        if (db) await revokeAdministratorInvitation(invitationId, db)
        else await revokeControlAdminInvitation(invitationId)
      })
      res.status(200).json({ revoked: true })
    })
  )

  router.delete(
    '/admin/control-admins/:adminId',
    withoutUnifiedAccounts,
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      if (!req.adminAuth?.sub) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      const adminId = readString(req.params.adminId)
      if (!adminId) {
        res.status(400).json({ error: 'adminId is required' })
        return
      }
      if (adminId === req.adminAuth.sub) {
        res.status(400).json({ error: 'cannot_delete_current_admin' })
        return
      }

      const operator = req.adminAuth.sub as LegacyAdminId
      const result = await writeAsAdmin(req, () => deleteControlAdmin(operator, adminId))
      if ('error' in result) {
        res.status(404).json({ error: result.error })
        return
      }

      res.status(200).json(result)
    })
  )

  router.delete(
    '/admin/control-admins/:adminId/gfs-operator-link',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      try {
        const operatorSub = req.adminAuth?.sub
        if (!operatorSub) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }

        const adminId = readString(req.params.adminId)
        if (!adminId) {
          res.status(400).json({ error: 'adminId is required' })
          return
        }

        const proof = req.adminAuth?.proof
        if (proof) {
          const { status, body } = await revokeCanonicalOperatorLink(proof, adminId, {
            generation: req.body?.generation,
            rowVersion: req.body?.rowVersion,
            reason: readString(req.body?.reason),
          })
          if (status === 200 && !body.revoked) await writeAsAdmin(req, NOTHING_TO_WRITE)
          res.status(status).json(body)
          return
        }

        const targetAdmin = await findAdminById(adminId)
        if (!targetAdmin) {
          res.status(404).json({ error: 'not_found' })
          return
        }

        // Resolve the exact persisted pair server-side. The caller cannot
        // choose a Desktop user or ask the endpoint to create/reassign one.
        const link = await gfsDesktopOperatorLinkService.getLinkForControlAdmin(adminId)
        if (!link || link.state === 'revoked') {
          await writeAsAdmin(req, NOTHING_TO_WRITE)
          res.status(200).json({
            revoked: false,
            gfsOperatorLinkStatus: 'revoked',
            controlAdminId: adminId,
            desktopUserId: link?.desktopUserId ?? null,
            generation: link?.generation ?? null,
            rowVersion: link?.rowVersion ?? null,
          })
          return
        }

        const requestedRowVersion =
          req.body?.rowVersion === undefined ? link.rowVersion : Number(req.body.rowVersion)
        const result = await writeAsAdmin(req, () =>
          gfsDesktopOperatorLinkService.unlink({
            desktopUserId: link.desktopUserId,
            controlAdminId: link.controlAdminId,
            operatorSub,
            rowVersion: requestedRowVersion,
            reason: readString(req.body?.reason),
          })
        )
        res.status(200).json({
          revoked: result.unlinked,
          gfsOperatorLinkStatus: 'revoked',
          controlAdminId: adminId,
          desktopUserId: link.desktopUserId,
          generation: result.link?.generation ?? link.generation ?? null,
          rowVersion: result.link?.rowVersion ?? null,
        })
      } catch (error) {
        if (error instanceof GfsDesktopOperatorLinkError) {
          if (error.code === 'invalid_input') {
            res.status(400).json({ error: error.code })
            return
          }
          if (error.code === 'control_admin_not_found') {
            res.status(404).json({ error: error.code })
            return
          }
          if (error.code === 'link_conflict' || error.code === 'malformed_link') {
            res.status(409).json({ error: error.code })
            return
          }
        }
        throw error
      }
    })
  )

  router.post(
    '/admin/control-admins/:adminId/gfs-operator-link/reactivate',
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      try {
        const operatorSub = req.adminAuth?.sub
        const adminId = readString(req.params.adminId)
        if (!operatorSub) return void res.status(401).json({ error: 'Unauthorized' })
        if (!adminId) return void res.status(400).json({ error: 'adminId is required' })
        const proof = req.adminAuth?.proof
        if (proof) {
          const { status, body } = await reactivateCanonicalOperatorLink(proof, adminId, {
            parentGeneration: req.body?.parentGeneration,
            predecessorId: req.body?.predecessorId,
            lineageGeneration: req.body?.lineageGeneration,
            rowVersion: req.body?.rowVersion,
            reason: readString(req.body?.reason),
          })
          return void res.status(status).json(body)
        }
        const result = await writeAsAdmin(req, () =>
          gfsDesktopOperatorLinkService.reactivate({
            controlAdminId: adminId,
            operatorSub,
            rowVersion: Number(req.body?.rowVersion),
            reason: readString(req.body?.reason),
          })
        )
        res.status(200).json({
          reactivated: result.reactivated,
          gfsOperatorLinkStatus: result.reactivated ? 'active' : 'revoked',
          controlAdminId: adminId,
          desktopUserId: result.link?.desktopUserId ?? null,
          generation: result.link?.generation ?? null,
          rowVersion: result.link?.rowVersion ?? null,
        })
      } catch (error) {
        if (error instanceof GfsDesktopOperatorLinkError && error.code === 'invalid_input') {
          res.status(400).json({ error: error.code })
          return
        }
        if (error instanceof GfsDesktopOperatorLinkError && error.code === 'link_conflict') {
          res.status(409).json({ error: error.code })
          return
        }
        if (
          error instanceof GfsDesktopOperatorLinkError &&
          (error.code === 'control_admin_inactive' ||
            error.code === 'desktop_user_retired' ||
            error.code === 'malformed_link')
        ) {
          res.status(409).json({ error: error.code })
          return
        }
        if (
          error instanceof GfsDesktopOperatorLinkError &&
          error.code === 'desktop_user_not_found'
        ) {
          res.status(404).json({ error: error.code })
          return
        }
        throw error
      }
    })
  )

  router.post(
    '/admin/control-admins/:adminId/member',
    withoutUnifiedAccounts,
    adminRoute('database', async (req: UiAuthedRequest, res) => {
      if (!req.adminAuth?.sub) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      const adminId = readString(req.params.adminId)
      if (!adminId) {
        res.status(400).json({ error: 'adminId is required' })
        return
      }

      const teamsInput: unknown[] = Array.isArray(req.body?.teams) ? req.body.teams : []
      const teamAssignments = teamsInput
        .map(item => {
          const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
          const teamId = readString(row.teamId || row.id)
          const role = normalizeTeamRoleInput(row.role) || 'member'
          return teamId ? { teamId, role } : null
        })
        .filter((item): item is { teamId: string; role: 'admin' | 'inviter' | 'member' } =>
          Boolean(item)
        )

      const operatorSub = actingAdmin(req.adminAuth)
      const result = await writeAsAdmin(req, () =>
        provisionMemberFromAdmin({
          gateway,
          adminId,
          operatorSub,
          teamAssignments,
          seedPassword: req.body?.reusePassword === true,
        })
      )
      if ('error' in result) {
        const status = result.error === 'admin_not_found' ? 404 : 409
        res.status(status).json({ error: result.error })
        return
      }

      res.status(result.created ? 201 : 200).json(result)
    })
  )

  return router
}
