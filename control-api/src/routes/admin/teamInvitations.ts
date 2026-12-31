import { type Request, type Response, Router } from 'express'
import { pool } from '../../db.js'
import {
  type InvitationAsAdmin,
  createInvitation,
  createInvitationForTeams,
  getTeamById,
  invitationWithoutToken,
  listPendingInvitationsForTeam,
  listUsers,
  resendInvitation,
  revokePendingInvitation,
} from '../../services/directory/index.js'
import { normalizeTeamRoleInput } from '../../services/directory/types.js'
import type { UserLifecycleState } from '../../services/directory/users.js'
import { findUserByBinding, usesBindingKey } from '../../services/identity/accountBinding.js'
import {
  adminRoute,
  beforeAdminEffect,
  withEffectCheck,
  writeAsAdmin,
} from '../../services/identity/adminEffect.js'
import { adminSessionOf } from '../../services/identity/adminSession.js'

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

type ExistingMember = { id: string; email: string; lifecycleState: UserLifecycleState }

/**
 * Includes retired users: a retired row still holds the address and the
 * invitation could never be accepted, so it is refused too.
 */
async function findExistingMemberByEmail(email: string): Promise<ExistingMember | null> {
  const normalizedEmail = email.trim().toLowerCase()
  if (!normalizedEmail) return null
  if (await usesBindingKey(normalizedEmail)) {
    const member = await findUserByBinding(pool, normalizedEmail)
    if (!member) return null
    const { userId: id, email: stored, lifecycleState } = member
    return { id, email: stored, lifecycleState: lifecycleState as UserLifecycleState }
  }
  const matches = await listUsers(normalizedEmail, { includeRetired: true })
  return (
    matches.find(member => String(member.email || '').toLowerCase() === normalizedEmail) || null
  )
}

/**
 * An active member is pointed to their record. A removed (retired) member is
 * not: the Users page does not list them, so there is no member to
 * open, and no path makes a retired user active again.
 */
function sendExistingMemberConflict(res: Response, member: ExistingMember): void {
  if (member.lifecycleState === 'retired') {
    res.status(409).json({
      error: 'member_email_retired',
      message: "This email belongs to a removed member and can't be invited again.",
      email: member.email,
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

/**
 * Stores the invitation, then sends the mail for it. A member administrator is asked
 * before each of the two. Point of no return: once the mail is out, the invitation is
 * made valid, whoever they are by then. One that got no mail stays a draft, which nobody
 * can use, and is deleted after a day.
 */
async function sendInvitation<T>(
  req: Request,
  create: (...asAdmin: [InvitationAsAdmin?]) => Promise<T>
): Promise<T> {
  if (adminSessionOf(req)?.proof) {
    return create({
      store: insert => writeAsAdmin(req, db => insert(db!)),
      beforeMail: () => beforeAdminEffect(req),
    })
  }
  await beforeAdminEffect(req)
  return writeAsAdmin(req, () => create())
}

export function registerAdminTeamInvitationRoutes(router: Router): void {
  router.post(
    '/admin/invitations',
    adminRoute('both', async (req, res) => {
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
      const existingMember = await findExistingMemberByEmail(email)
      if (existingMember) return sendExistingMemberConflict(res, existingMember)
      const invitation = await sendInvitation(req, (...asAdmin) =>
        createInvitationForTeams(
          {
            inviteeName: name,
            email,
            purpose: 'member_invitation',
            teamAssignments,
            fallbackRole,
          },
          ...asAdmin
        )
      )
      res.status(200).json(invitationWithoutToken(invitation))
    })
  )

  router.post(
    '/admin/invitations/:invitationId/resend',
    adminRoute('outside', async (req, res) => {
      const invitationId = String(req.params.invitationId || '').trim()
      if (!isUuid(invitationId))
        return void res.status(400).json({ error: 'invalid_invitation_id' })
      const resent = await withEffectCheck(req, (...check) =>
        resendInvitation(null, invitationId, ...check)
      )
      if (!resent) return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ sent: true, id: resent.id, email: resent.email })
    })
  )

  router.delete(
    '/admin/invitations/:invitationId',
    adminRoute('database', async (req, res) => {
      const invitationId = String(req.params.invitationId || '').trim()
      if (!isUuid(invitationId))
        return void res.status(400).json({ error: 'invalid_invitation_id' })
      const revoked = await writeAsAdmin(req, db => revokePendingInvitation(null, invitationId, db))
      if (!revoked) return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ revoked: true, id: revoked.id, email: revoked.email })
    })
  )

  router.get('/admin/teams/:teamId/invitations', async (req, res, next) => {
    try {
      if (!(await getTeamById(req.params.teamId)))
        return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ items: await listPendingInvitationsForTeam(req.params.teamId) })
    } catch (error) {
      next(error)
    }
  })

  router.post(
    '/admin/teams/:teamId/invitations',
    adminRoute('both', async (req, res) => {
      const name = String(req.body?.name || '').trim()
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase()
      const role = normalizeTeamRoleInput(req.body?.role)
      if (!name || !email || !role)
        return void res.status(400).json({ error: 'invalid invitation payload' })
      const existingMember = await findExistingMemberByEmail(email)
      if (existingMember) return sendExistingMemberConflict(res, existingMember)
      const invitation = await sendInvitation(req, (...asAdmin) =>
        createInvitation(req.params.teamId, name, email, role, ...asAdmin)
      )
      res.status(200).json(invitationWithoutToken(invitation))
    })
  )

  router.post(
    '/admin/teams/:teamId/invitations/:invitationId/resend',
    adminRoute('outside', async (req, res) => {
      const resent = await withEffectCheck(req, (...check) =>
        resendInvitation(req.params.teamId, req.params.invitationId, ...check)
      )
      if (!resent) return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ sent: true, id: resent.id, email: resent.email })
    })
  )

  router.delete(
    '/admin/teams/:teamId/invitations/:invitationId',
    adminRoute('database', async (req, res) => {
      const revoked = await writeAsAdmin(req, db =>
        revokePendingInvitation(req.params.teamId, req.params.invitationId, db)
      )
      if (!revoked) return void res.status(404).json({ error: 'not_found' })
      res.status(200).json({ revoked: true, id: revoked.id, email: revoked.email })
    })
  )
}
