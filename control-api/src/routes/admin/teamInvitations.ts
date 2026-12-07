import { type Response, Router } from 'express'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import {
  type InvitationRestoreConfirmation,
  UserRestorationError,
  createInvitation,
  createInvitationForTeams,
  getTeamById,
  listPendingInvitationsForTeam,
  listUsers,
  resendInvitation,
  revokePendingInvitation,
} from '../../services/directory/index.js'
import { normalizeTeamRoleInput } from '../../services/directory/types.js'
import type { UserLifecycleState } from '../../services/directory/users.js'

const MAX_RESTORE_REASON_LENGTH = 512

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

type ExistingMember = {
  id: string
  email: string
  lifecycleState: UserLifecycleState
  removedAt: string | null
}

/**
 * Includes retired users: a retired row still holds the address, so an
 * invitation to it is refused unless the Control admin confirms a restore.
 */
async function findExistingMemberByEmail(email: string): Promise<ExistingMember | null> {
  const normalizedEmail = email.trim().toLowerCase()
  if (!normalizedEmail) return null
  const matches = await listUsers(normalizedEmail, { includeRetired: true })
  return (
    matches.find(member => String(member.email || '').toLowerCase() === normalizedEmail) || null
  )
}

/**
 * An active member is pointed to their record. A removed (retired) member is
 * not: the Users page does not list them, so there is no member to open. The
 * answer carries the removal time and user id, so Control UI can offer to
 * resend the invitation as a restore (`restoreRemovedMember`).
 */
function sendExistingMemberConflict(res: Response, member: ExistingMember): void {
  if (member.lifecycleState === 'retired') {
    res.status(409).json({
      error: 'member_email_retired',
      message:
        'This email belongs to a removed member. Confirm to invite them again; accepting the invitation restores their account.',
      email: member.email,
      removedAt: member.removedAt,
      userId: member.id,
    })
    return
  }
  res.status(409).json({
    error: 'member_email_exists',
    message:
      'A member with this email already exists. Open the existing member and add them to more teams instead.',
    memberId: member.id,
    email: member.email,
  })
}

type RestoreRequest = { requested: false } | { requested: true; reason: string | null }

/**
 * `restoreRemovedMember: {reason}` confirms that the invitation restores the
 * removed member who holds the address (spec §5.5). A malformed confirmation
 * or a reason outside 1–512 characters is requested with a null reason.
 */
function readRestoreRequest(body: unknown): RestoreRequest {
  const value =
    body && typeof body === 'object'
      ? (body as Record<string, unknown>).restoreRemovedMember
      : undefined
  if (value === undefined) return { requested: false }
  const raw = value && typeof value === 'object' ? (value as { reason?: unknown }).reason : null
  const reason = typeof raw === 'string' ? raw.trim() : ''
  return {
    requested: true,
    reason: reason && reason.length <= MAX_RESTORE_REASON_LENGTH ? reason : null,
  }
}

function sendMemberNotRemoved(res: Response, email: string): void {
  res.status(409).json({
    error: 'member_not_removed',
    message: 'This email does not belong to a removed member.',
    email,
  })
}

/**
 * Creates the invitation after the address checks. Without a restore request
 * an address some user holds is refused as before. With one, the address must
 * belong to a removed member, and the invitation is created with a pending
 * restore record by the Control admin of the request.
 */
async function createCheckedInvitation(
  req: UiAuthedRequest,
  res: Response,
  email: string,
  create: (restore?: InvitationRestoreConfirmation) => Promise<unknown>
): Promise<void> {
  const restoreRequest = readRestoreRequest(req.body)
  if (!restoreRequest.requested) {
    const existingMember = await findExistingMemberByEmail(email)
    if (existingMember) return sendExistingMemberConflict(res, existingMember)
    res.status(200).json(await create())
    return
  }
  const controlAdminId = req.adminAuth?.sub
  if (!controlAdminId) return void res.status(401).json({ error: 'Unauthorized' })
  const reason = restoreRequest.reason
  if (!reason) return void res.status(400).json({ error: 'invalid invitation payload' })
  const existingMember = await findExistingMemberByEmail(email)
  if (existingMember?.lifecycleState !== 'retired') return sendMemberNotRemoved(res, email)
  let invitation: unknown
  try {
    invitation = await create({ controlAdminId, userId: existingMember.id, reason })
  } catch (error) {
    // The address check above is not locked; the restore record re-checks the
    // user under its row lock and refuses here if the member changed since.
    if (!(error instanceof UserRestorationError)) throw error
    if (error.code === 'not_removed' || error.code === 'not_found') {
      return sendMemberNotRemoved(res, email)
    }
    if (error.code === 'invalid_input') {
      return void res.status(400).json({ error: 'invalid invitation payload' })
    }
    return void res.status(409).json({ error: error.code })
  }
  res.status(200).json(invitation)
}

export function registerAdminTeamInvitationRoutes(router: Router): void {
  router.post('/admin/invitations', async (req: UiAuthedRequest, res, next) => {
    try {
      const name = String(req.body?.name || '').trim()
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase()
      const fallbackRole = normalizeTeamRoleInput(req.body?.role) || 'member'
      const teamsInput: unknown[] = Array.isArray(req.body?.teams) ? req.body.teams : []
      const teamAssignments = teamsInput
        .map((item: unknown) => {
          const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
          const teamId = String(row.teamId || row.id || '').trim()
          const role = normalizeTeamRoleInput(row.role) || fallbackRole
          return teamId ? { teamId, role } : null
        })
        .filter((item): item is { teamId: string; role: 'admin' | 'inviter' | 'member' } =>
          Boolean(item)
        )
      if (!name || !email) {
        res.status(400).json({ error: 'invalid invitation payload' })
        return
      }
      await createCheckedInvitation(req, res, email, restore =>
        createInvitationForTeams({
          inviteeName: name,
          email,
          purpose: 'member_invitation',
          teamAssignments,
          fallbackRole,
          ...(restore ? { restore } : {}),
        })
      )
    } catch (error) {
      next(error)
    }
  })

  router.post('/admin/invitations/:invitationId/resend', async (req, res, next) => {
    try {
      const invitationId = String(req.params.invitationId || '').trim()
      if (!isUuid(invitationId))
        return void res.status(400).json({ error: 'invalid_invitation_id' })
      const resent = await resendInvitation(null, invitationId)
      if (!resent) return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ sent: true, id: resent.id, email: resent.email })
    } catch (error) {
      next(error)
    }
  })

  router.delete('/admin/invitations/:invitationId', async (req, res, next) => {
    try {
      const invitationId = String(req.params.invitationId || '').trim()
      if (!isUuid(invitationId))
        return void res.status(400).json({ error: 'invalid_invitation_id' })
      const revoked = await revokePendingInvitation(null, invitationId)
      if (!revoked) return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ revoked: true, id: revoked.id, email: revoked.email })
    } catch (error) {
      next(error)
    }
  })

  router.get('/admin/teams/:teamId/invitations', async (req, res, next) => {
    try {
      if (!(await getTeamById(req.params.teamId)))
        return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ items: await listPendingInvitationsForTeam(req.params.teamId) })
    } catch (error) {
      next(error)
    }
  })

  router.post('/admin/teams/:teamId/invitations', async (req: UiAuthedRequest, res, next) => {
    try {
      const name = String(req.body?.name || '').trim()
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase()
      const role = normalizeTeamRoleInput(req.body?.role)
      if (!name || !email || !role)
        return void res.status(400).json({ error: 'invalid invitation payload' })
      const teamId = req.params.teamId
      await createCheckedInvitation(req, res, email, restore =>
        restore
          ? createInvitation(teamId, name, email, role, restore)
          : createInvitation(teamId, name, email, role)
      )
    } catch (error) {
      next(error)
    }
  })

  router.post('/admin/teams/:teamId/invitations/:invitationId/resend', async (req, res, next) => {
    try {
      const resent = await resendInvitation(req.params.teamId, req.params.invitationId)
      if (!resent) return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ sent: true, id: resent.id, email: resent.email })
    } catch (error) {
      next(error)
    }
  })

  router.delete('/admin/teams/:teamId/invitations/:invitationId', async (req, res, next) => {
    try {
      const revoked = await revokePendingInvitation(req.params.teamId, req.params.invitationId)
      if (!revoked) return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ revoked: true, id: revoked.id, email: revoked.email })
    } catch (error) {
      next(error)
    }
  })
}
