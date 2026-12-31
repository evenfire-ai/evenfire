import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import bcrypt from 'bcryptjs'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import { initDb, pool } from '../src/db.js'
import { handleGrantDelete } from '../src/routes/gfs/grants.js'
import { handleShareDelete } from '../src/routes/gfs/shares.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import {
  completeControlAdminInvitation,
  createControlAdminInvitation,
} from '../src/services/adminAuthService.js'
import { authenticateExternalUserSession } from '../src/services/auth/externalSessionAuthentication.js'
import { issueExternalUserSession } from '../src/services/auth/externalSessionIssuance.js'
import { redeemDesktopSignInCode } from '../src/services/auth/oidcDesktopSignInRedeem.js'
import { setUserAgents } from '../src/services/directory/agentAccess.js'
import { setUserContexts } from '../src/services/directory/contextAccess.js'
import { passwordLoginData } from '../src/services/directory/login.js'
import { endOpenPasswordResetsInTransaction } from '../src/services/directory/memberAccessEnd.js'
import {
  acceptInvitationById,
  createPasswordSetupInvitationForUser,
  deleteManagedUserForUser,
  softDeleteMember,
} from '../src/services/directory/membership.js'
import { requestProfilePasswordReset } from '../src/services/directory/passwordResetInvitations.js'
import { retireDesktopUser, updateAdminUserContext } from '../src/services/directory/users.js'
import { setWorkflowGrants } from '../src/services/directory/workflowGrants.js'
import { runWithAdministrativeRequestContext } from '../src/services/tracing/adminOperationContext.js'
import {
  CONNECTOR_SERVER,
  CONTEXT_ID,
  DESKTOP_CONFIGURATION_GENERATION,
  DESKTOP_REGISTRATION_ID,
  type FixtureUser,
  GFS_DRIVE,
  HOST_NAME,
  MCP_NAMESPACE,
  type MemberAccessFixture,
  type MemberAccessSnapshot,
  type MemberWithAccess,
  OLD_TIMESTAMP,
  RECIPE_NAME,
  RECIPE_NAMESPACE,
  type RemovalOutcome,
  createMemberAccessFixture,
} from './helpers/memberAccessFixture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// What a member had is gone when the removal commits, for the row that is kept
// as retired and for the row that is really deleted, and nothing of anybody else
// changes. The removals run through the functions the routes call.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const SESSION_POLICY: EffectiveUserAccessPolicy = Object.freeze({
  policyVersion: '1',
  policyRevision: 'member-removal-fixture',
  acceptV1: true,
  issueV1: true,
  acceptV2: true,
  issueV2: true,
  renewV2: true,
  switchCompatibility: false,
  actionContextV2: false,
  rpcDelegationV2: false,
  minimumClientVersion: null,
  enforceMinimumClient: false,
})

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

type EventRow = {
  target_ref: string
  source_audit_ref: string | null
  operation_id: string
  payload_metadata: Record<string, unknown>
} & Record<string, unknown>

describeRealPostgres('member removal ends the access of the member on real PostgreSQL', () => {
  const database = `member_removal_access_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let testPool: Pool
  let fixture: MemberAccessFixture
  let administrator: FixtureUser & { username: string }
  let connectSpy: ReturnType<typeof vi.spyOn>
  let querySpy: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    testPool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    await initDb({ connect: () => testPool.connect() })
    connectSpy = vi
      .spyOn(pool, 'connect')
      .mockImplementation((() => testPool.connect()) as typeof pool.connect)
    querySpy = vi
      .spyOn(pool, 'query')
      .mockImplementation(((text: string, values?: unknown[]) =>
        testPool.query(text, values)) as unknown as typeof pool.query)
    fixture = createMemberAccessFixture(() => testPool)
    await fixture.seedShared()
    administrator = await fixture.seedControlAdmin('removal-administrator')
  }, 60_000)

  afterAll(async () => {
    try {
      querySpy?.mockRestore()
      connectSpy?.mockRestore()
      await endPoolAndWaitForClients(testPool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  async function seedTeams() {
    return {
      admin: await fixture.seedTeam('removal-admin-team'),
      member: await fixture.seedTeam('removal-member-team'),
      left: await fixture.seedTeam('removal-left-team'),
    }
  }

  function removeByAdministrator(userId: string, key = `removal-${randomUUID()}`) {
    return retireDesktopUser(
      { kind: 'control_admin', controlAdminId: administrator.id },
      userId,
      'member removed',
      key,
      'removal-request'
    )
  }

  function sessionStatus(token: string): Promise<string> {
    return authenticateExternalUserSession(token, {
      purpose: 'protected',
      policy: SESSION_POLICY,
    }).then(result => result.status)
  }

  /** Every event names this person and the sign-in of their kind. */
  function expectEventsBy(
    after: MemberAccessSnapshot,
    actorId: string,
    kind: 'member' | 'control admin'
  ): void {
    expect(config.adminJwtAudience).not.toBe(config.jwtAudience)
    const [issuer, audience] =
      kind === 'member'
        ? [config.jwtIssuer, config.jwtAudience]
        : [config.adminJwtIssuer, config.adminJwtAudience]
    expect(after.events.length).toBeGreaterThan(0)
    for (const event of after.events) {
      expect(event).toMatchObject({
        operator_sub: actorId,
        decision_actor_sub: actorId,
        identity_issuer: issuer,
        resource_aud: audience,
      })
    }
  }

  /** The member's rows after the removal, compared with the rows before it. */
  function expectAccessEnded(
    member: MemberWithAccess,
    outcome: RemovalOutcome,
    before: MemberAccessSnapshot,
    after: MemberAccessSnapshot
  ): void {
    // The seed gave the member all of it, so every empty list below was not
    // empty before.
    for (const kind of [
      'hosts',
      'contexts',
      'workflowGrants',
      'gfsGrants',
      'gfsShares',
      'desktopCodes',
      'sessions',
    ] as const) {
      expect(before[kind], kind).toHaveLength(1)
    }
    expect(before.memberships.filter(row => row.status === 'active')).toHaveLength(2)

    for (const kind of [
      'hosts',
      'contexts',
      'workflowGrants',
      'gfsGrants',
      'gfsShares',
      'desktopCodes',
    ] as const) {
      expect(after[kind], kind).toEqual([])
    }
    expect(before.connectors.map(row => row.grant_kind).sort()).toEqual(['shared', 'user'])
    // The connector of a Context belongs to the Context, not to who set it up.
    expect(after.connectors).toEqual(before.connectors.filter(row => row.grant_kind === 'shared'))

    const approvalsBefore = new Map(before.approvals.map(row => [String(row.id), row]))
    expect(after.approvals).toHaveLength(before.approvals.length)
    for (const row of after.approvals) {
      const id = String(row.id)
      if (id === member.approvals.pending || id === member.approvals.approved) {
        expect(row).toEqual({
          ...approvalsBefore.get(id),
          status: 'cancelled',
          cancelled_by: 'member-removed',
          cancelled_at: expect.any(String),
        })
      } else {
        expect(row).toEqual(approvalsBefore.get(id))
      }
    }

    const invitationStatus = Object.fromEntries(
      after.invitations.map(row => [String(row.id), row.status])
    )
    expect(invitationStatus).toEqual({
      [member.invitations.pending]: 'revoked',
      [member.invitations.draft]: 'revoked',
      [member.invitations.reset]: 'revoked',
      [member.invitations.adminDesktop]: 'pending',
      [member.invitations.accepted]: outcome === 'deleted' ? 'revoked' : 'accepted',
    })

    if (outcome === 'deleted') {
      expect(after.users).toEqual([])
      expect(after.memberships).toEqual([])
      expect(after.sessions).toEqual([])
      return
    }
    expect(after.users[0]).toMatchObject({
      lifecycle_state: 'retired',
      // One step only: ending the sessions does not advance it again.
      lifecycle_version: Number(before.users[0].lifecycle_version) + 1,
    })
    const membershipByTeam = new Map(after.memberships.map(row => [String(row.team_id), row]))
    expect(membershipByTeam.size).toBe(3)
    for (const [teamId, role] of member.roles) {
      const row = membershipByTeam.get(teamId)
      expect(row).toMatchObject({ role, status: 'deleted' })
      expect(Date.parse(String(row?.updated_at))).toBeGreaterThan(Date.parse(OLD_TIMESTAMP))
    }
    const left = membershipByTeam.get(member.leftTeamId)
    expect(left).toMatchObject({ status: 'deleted' })
    expect(Date.parse(String(left?.updated_at))).toBe(Date.parse(OLD_TIMESTAMP))
    expect(after.sessions).toEqual([
      {
        ...before.sessions[0],
        revoked_at: expect.any(String),
        revocation_reason: 'member_removed',
        session_version: Number(before.sessions[0].session_version) + 1,
      },
    ])
    expect(after.sessionEpochs).toEqual([expect.objectContaining({ reason: 'member_removed' })])
  }

  /** What an event says, without its ids and times. */
  function eventFacts(event: EventRow) {
    const {
      event_id: _eventId,
      source_event_id: _sourceEventId,
      idempotency_key: _idempotencyKey,
      ingest_sequence: _ingestSequence,
      occurred_at: _occurredAt,
      ingested_at: _ingestedAt,
      payload_sha256: _payloadSha256,
      operation_id: operationId,
      target_user_id: _targetUserId,
      target_human_sub: _targetHumanSub,
      source_audit_ref: sourceAuditRef,
      ...facts
    } = event
    return {
      ...facts,
      source_audit_ref: sourceAuditRef
        ?.replace(operationId, '<operation>')
        .replace(/^gfs_audit:\d+$/, 'gfs_audit:<row>'),
    }
  }

  const byContent = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))

  describe.each(['retired', 'deleted'] as const)('when the row ends %s', outcome => {
    it('ends every access of the member and changes nothing of another person', async () => {
      const teams = await seedTeams()
      const member = await fixture.seedMember('ends-all', outcome, teams)
      const other = await fixture.seedMember('ends-all-other', outcome, teams)
      // GFS rows of a Context that has the member's id are not the member's.
      for (const table of ['gfs_grants', 'gfs_shares']) {
        await testPool.query(
          `INSERT INTO ${table} (drive, resource_id, subject_type, subject_id, permissions)
           SELECT drive, resource_id, 'context', subject_id, permissions
             FROM ${table} WHERE subject_type = 'user' AND subject_id = $1`,
          [member.id]
        )
      }
      const before = await fixture.snapshot(member)
      const otherBefore = await fixture.snapshot(other)

      const result = await removeByAdministrator(member.id)

      expect(result).toMatchObject({ id: member.id, outcome, replayed: false })
      expectAccessEnded(member, outcome, before, await fixture.snapshot(member))
      const contextRows = await testPool.query(
        `SELECT 'grant' AS kind FROM gfs_grants WHERE subject_type = 'context' AND subject_id = $1
         UNION ALL
         SELECT 'share' FROM gfs_shares WHERE subject_type = 'context' AND subject_id = $1`,
        [member.id]
      )
      expect(contextRows.rows).toEqual([{ kind: 'grant' }, { kind: 'share' }])
      const otherAfter = await fixture.snapshot(other)
      // The audit row of the shared recipe lists its grantees, the other person
      // among them.
      expect(otherAfter.workflowAudit).toHaveLength(otherBefore.workflowAudit.length + 1)
      expect({ ...otherAfter, workflowAudit: [] }).toEqual({ ...otherBefore, workflowAudit: [] })
    })

    it('writes the audit rows and events that revoking each access by hand writes', async () => {
      const teams = await seedTeams()
      const removed = await fixture.seedMember('audit-removed', outcome, teams)
      const byHand = await fixture.seedMember('audit-by-hand', outcome, teams)
      const context = { operatorSub: administrator.id, requestId: 'removal-request' }
      const granted = await testPool.query<{ id: string }>(
        `SELECT user_id::text AS id FROM user_workflow_triggers
          WHERE recipe_namespace = $1 AND recipe_name = $2 ORDER BY user_id`,
        [RECIPE_NAMESPACE, RECIPE_NAME]
      )
      const grantees = granted.rows.map(row => row.id)
      expect(grantees).toEqual(expect.arrayContaining([removed.id, byHand.id]))
      const withoutByHand = grantees.filter(id => id !== byHand.id)

      const deleteGfs = async (
        handler: (req: Request, res: Response) => Promise<void>,
        id: string
      ) => {
        const json = vi.fn()
        const req = {
          adminAuth: { sub: administrator.id },
          gfsRequestId: context.requestId,
          params: { id },
        }
        const res = { status: vi.fn(() => ({ json })) }
        await handler(req as unknown as Request, res as unknown as Response)
        expect(res.status).toHaveBeenCalledWith(200)
      }
      const rows = await fixture.snapshot(byHand)
      await runWithAdministrativeRequestContext(context, async () => {
        for (const teamId of byHand.roles.keys()) {
          await softDeleteMember(teamId, byHand.id, administrator.id)
        }
        await setUserAgents(byHand.id, [], administrator.id)
        await setUserContexts(byHand.id, [], administrator.id)
        await setWorkflowGrants(RECIPE_NAMESPACE, RECIPE_NAME, withoutByHand, administrator.id)
        await deleteGfs(handleGrantDelete, String(rows.gfsGrants[0].id))
        await deleteGfs(handleShareDelete, String(rows.gfsShares[0].id))
      })
      await removeByAdministrator(removed.id)

      const removedRows = await fixture.snapshot(removed)
      const byHandRows = await fixture.snapshot(byHand)
      const events = removedRows.events as EventRow[]
      const connectorEvents = events.filter(
        event => event.payload_metadata.resource_class === 'connector_access'
      )
      const accessEvents = events.filter(event => !connectorEvents.includes(event))
      const byHandEvents = byHandRows.events as EventRow[]
      expect(byHandEvents).toHaveLength(7)
      expect(accessEvents.map(eventFacts).sort(byContent)).toEqual(
        byHandEvents.map(eventFacts).sort(byContent)
      )
      expect(new Set(events.map(event => event.operation_id)).size).toBe(1)
      // Disconnecting a personal connector by hand writes no event; its removal
      // is in the same append as the others.
      expect(connectorEvents.map(eventFacts)).toEqual([
        expect.objectContaining({
          action: 'permission_revoke',
          operator_sub: administrator.id,
          request_id: 'removal-request',
          target_ref: `mcpserver:${MCP_NAMESPACE}/${CONNECTOR_SERVER}`,
        }),
      ])

      const gfsAuditFacts = (row: Record<string, unknown>) => ({
        op: row.op,
        gfs_uri: row.gfs_uri,
        outcome: row.outcome,
        request_id: row.request_id,
        actor_on_behalf_of: row.actor_on_behalf_of,
        desktop_user_id: row.desktop_user_id,
        authority_source: row.authority_source,
      })
      expect(byHandRows.gfsAudit.map(row => row.op).sort()).toEqual([
        'grant.delete',
        'share.delete',
      ])
      expect(removedRows.gfsAudit.map(gfsAuditFacts).sort(byContent)).toEqual(
        byHandRows.gfsAudit.map(gfsAuditFacts).sort(byContent)
      )
      // Each GFS event names its own audit row.
      expect(
        events.map(event => event.source_audit_ref).filter(ref => ref?.startsWith('gfs_audit:'))
      ).toHaveLength(2)
      expect(
        new Set(
          events.map(event => event.source_audit_ref).filter(ref => ref?.startsWith('gfs_audit:'))
        )
      ).toEqual(new Set(removedRows.gfsAudit.map(row => `gfs_audit:${row.sequence_no}`)))

      const revokes = await testPool.query(
        `SELECT operator_user_id::text AS operator, target_user_id::text AS target, action,
                payload_json AS payload
           FROM trigger_grants_audit
          WHERE recipe_namespace = $1 AND recipe_name = $2 AND action = 'revoke'
          ORDER BY created_at DESC, id
          LIMIT 2`,
        [RECIPE_NAMESPACE, RECIPE_NAME]
      )
      expect(revokes.rows).toEqual([
        {
          operator: administrator.id,
          // The foreign key clears the reference to a row that is deleted.
          target: outcome === 'retired' ? removed.id : null,
          action: 'revoke',
          payload: {
            before: withoutByHand,
            after: withoutByHand.filter(id => id !== removed.id),
            administrative_operation_id: events[0].operation_id,
          },
        },
        {
          operator: administrator.id,
          target: byHand.id,
          action: 'revoke',
          payload: {
            before: grantees,
            after: withoutByHand,
            administrative_operation_id: expect.any(String),
          },
        },
      ])
    })

    it('deletes the sign-in codes of the member that expired', async () => {
      const member = await fixture.seedMember('expired-codes', outcome, await seedTeams())
      for (const ago of ['1 minute', '2 hours', '2 days']) {
        await fixture.mintExpiredDesktopCode(member.id, ago)
      }
      expect((await fixture.snapshot(member)).desktopCodes).toHaveLength(4)

      await removeByAdministrator(member.id)

      expect((await fixture.snapshot(member)).desktopCodes).toEqual([])
    })

    it('refuses the sessions, the sign-in code and the invitations of the member', async () => {
      const teams = await seedTeams()
      const seeded = async (label: string) => {
        const member = await fixture.seedMember(label, outcome, teams)
        const legacy = await issueExternalUserSession(
          {
            contract: 'v1',
            userId: member.id,
            email: member.email,
            teamId: teams.member,
            role: 'member',
            authenticationMethods: ['password'],
          },
          { policy: SESSION_POLICY }
        )
        return { member, legacyToken: legacy.token }
      }
      const { member, legacyToken } = await seeded('refused')
      const other = await seeded('refused-other')
      const redeem = (of: MemberWithAccess) =>
        redeemDesktopSignInCode({
          ...of.desktopCode,
          provider: {
            memberAuthenticationActivated: true,
            registrationId: DESKTOP_REGISTRATION_ID,
            configurationGeneration: DESKTOP_CONFIGURATION_GENERATION,
          } as Parameters<typeof redeemDesktopSignInCode>[0]['provider'],
          contract: 'v2',
          sessionPolicy: SESSION_POLICY,
        })
      expect(await sessionStatus(member.sessionToken)).toBe('authenticated')
      expect(await sessionStatus(legacyToken)).toBe('authenticated')

      await removeByAdministrator(member.id)

      expect(await sessionStatus(member.sessionToken)).not.toBe('authenticated')
      expect(await sessionStatus(legacyToken)).not.toBe('authenticated')
      expect(await redeem(member)).toEqual({ status: 'invalid_code', verifierMismatch: false })
      for (const id of [member.invitations.pending, member.invitations.draft]) {
        expect(await acceptInvitationById([], member.email, id)).toHaveProperty('error')
      }
      // The same calls work for the person who was not removed.
      expect(await sessionStatus(other.member.sessionToken)).toBe('authenticated')
      expect(await sessionStatus(other.legacyToken)).toBe('authenticated')
      expect(await redeem(other.member)).toMatchObject({ status: 'signed_in' })
      expect(
        await acceptInvitationById([], other.member.email, other.member.invitations.pending)
      ).toHaveProperty('data')
      // Nobody came into being for the address of the removed member.
      const accounts = await testPool.query<{ lifecycle_state: string }>(
        `SELECT lifecycle_state FROM users WHERE lower(email) = lower($1)`,
        [member.email]
      )
      expect(accounts.rows).toEqual(outcome === 'retired' ? [{ lifecycle_state: 'retired' }] : [])
    })

    it('undoes everything when the last statement of the removal fails', async () => {
      const member = await fixture.seedMember('rollback', outcome, await seedTeams())
      const before = await fixture.snapshot(member)
      await testPool.query(`
        CREATE FUNCTION fail_removal_completion() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'fixture: the removal cannot complete';
        END;
        $$;
        CREATE TRIGGER fail_removal_completion
          BEFORE UPDATE ON desktop_user_retirement_operations
          FOR EACH ROW EXECUTE FUNCTION fail_removal_completion();
      `)
      try {
        await expect(removeByAdministrator(member.id)).rejects.toThrow(
          'fixture: the removal cannot complete'
        )
      } finally {
        await testPool.query(`DROP FUNCTION fail_removal_completion() CASCADE`)
      }
      expect(await fixture.snapshot(member)).toEqual(before)

      // The same removal goes through without the failure.
      await removeByAdministrator(member.id)
      expectAccessEnded(member, outcome, before, await fixture.snapshot(member))
    })

    it('changes and writes nothing on a replay with the same idempotency key', async () => {
      const teams = await seedTeams()
      const member = await fixture.seedMember('replay', outcome, teams)
      const key = `removal-replay-${member.id}`
      const first = await removeByAdministrator(member.id, key)
      expect(first).toMatchObject({ outcome, replayed: false })
      // Rows that only a second run would reach: they name the member without a
      // foreign key.
      await fixture.grantGfs('gfs_grants', member.id, ['read'])
      await fixture.requestApproval(member.id, 'pending')
      await fixture.invite(member.email, { purpose: 'member_invitation' })
      const before = await fixture.snapshot(member)
      expect(before.events).not.toEqual([])

      const replay = await removeByAdministrator(member.id, key)

      expect(replay).toEqual({ ...first, replayed: true })
      expect(await fixture.snapshot(member)).toEqual(before)
    })

    it('finds the rows of a member whose id comes in capital letters', async () => {
      const teams = await seedTeams()
      const member = await fixture.seedMember('capitals', outcome, teams)
      const before = await fixture.snapshot(member)
      expect(member.id.toUpperCase()).not.toBe(member.id)

      const result = await removeByAdministrator(member.id.toUpperCase())

      expect(result).toMatchObject({ outcome })
      const after = await fixture.snapshot(member)
      expectAccessEnded(member, outcome, before, after)
      expect(after.gfsAudit).toHaveLength(2)
      expect(after.events).toHaveLength(8)
      expect(new Set(after.events.map(event => event.target_human_sub))).toEqual(
        new Set([member.id])
      )
    })

    it('removes a person who was given nothing, without an audit row or an event', async () => {
      const person = await fixture.seedUser('nothing', outcome)
      const before = await fixture.snapshot(person)

      const result = await removeByAdministrator(person.id)

      expect(result).toMatchObject({ id: person.id, outcome, replayed: false })
      const after = await fixture.snapshot(person)
      expect(after.removals).toEqual([expect.objectContaining({ status: 'completed', outcome })])
      expect({ ...after, users: [], removals: [], sessionEpochs: [] }).toEqual({
        ...before,
        users: [],
      })
      expect(after.users.map(row => row.lifecycle_state)).toEqual(
        outcome === 'retired' ? ['retired'] : []
      )
    })

    it('ends every access when a team admin removes the member', async () => {
      const teams = await seedTeams()
      const manager = await fixture.seedMember('manager', outcome, teams)
      const member = await fixture.seedMember('managed', outcome, teams)
      await testPool.query(
        `UPDATE team_members SET role = 'admin' WHERE user_id = $1::uuid AND team_id = $2::uuid`,
        [manager.id, teams.member]
      )
      const managerBefore = await fixture.snapshot(manager)
      const before = await fixture.snapshot(member)

      const result = await deleteManagedUserForUser(manager.id, member.id.toUpperCase(), {
        reason: 'member removed by a team admin',
        idempotencyKey: `removal-managed-${member.id}`,
        requestId: 'removal-request',
      })

      expect(result).toMatchObject({ deleted: { ok: true }, outcome: { outcome } })
      const after = await fixture.snapshot(member)
      expectAccessEnded(member, outcome, before, after)
      expect(after.events).toHaveLength(8)
      expectEventsBy(after, manager.id, 'member')
      // A team admin acts as their own Desktop session, not as the operator.
      expect(after.gfsAudit).toHaveLength(2)
      for (const row of after.gfsAudit) {
        expect(row).toMatchObject({
          actor_on_behalf_of: null,
          desktop_user_id: manager.id,
          authority_source: 'user-session',
        })
      }
      expect(after.workflowAudit.at(-1)).toMatchObject({
        operator_user_id: manager.id,
        action: 'revoke',
      })
      const managerAfter = await fixture.snapshot(manager)
      expect({ ...managerAfter, workflowAudit: [] }).toEqual({
        ...managerBefore,
        workflowAudit: [],
      })
    })

    it('changes nothing when a team admin may not remove the member', async () => {
      const teams = await seedTeams()
      const manager = await fixture.seedUser('no-manager', outcome)
      await fixture.addMembership(teams.member, manager.id, 'admin')
      const member = await fixture.seedMember('not-managed', outcome, teams)
      const before = await fixture.snapshot(member)
      const remove = () =>
        deleteManagedUserForUser(manager.id, member.id, {
          reason: 'member removed by a team admin',
          idempotencyKey: `removal-refused-${member.id}`,
          requestId: null,
        })

      // The member is also in a team this admin does not manage.
      expect(await remove()).toEqual({ error: 'forbidden_uncontrolled_teams' })
      expect(await fixture.snapshot(member)).toEqual(before)

      await fixture.addMembership(teams.admin, manager.id, 'admin')
      expect(await remove()).toMatchObject({ deleted: { ok: true } })
    })
  })

  it('ends an accepted invitation with the account', async () => {
    const teamId = await fixture.seedTeam('accepted-team')
    const other = await fixture.seedUser('accepted-other', 'deleted')
    const email = `accepted-${randomUUID()}@fixture.test`
    const invitationId = await fixture.invite(email, { purpose: 'member_invitation', teamId })
    const accepted = await acceptInvitationById([], email, invitationId)
    if ('error' in accepted) throw new Error(String(accepted.error))
    const { userId } = accepted.data
    const acceptedInvitation = (input: Partial<Parameters<typeof fixture.invite>[1]>) =>
      fixture.invite(email, { purpose: 'member_invitation', status: 'accepted', teamId, ...input })
    const ofAnother = await acceptedInvitation({ acceptedUserId: other.id })
    const adminDesktop = await acceptedInvitation({
      purpose: 'admin_desktop_access',
      acceptedUserId: userId,
    })
    const passwordReset = await acceptedInvitation({
      purpose: 'password_reset',
      acceptedUserId: userId,
      teamId: null,
    })
    const formerAddress = await fixture.invite(`former-${email}`, {
      purpose: 'member_invitation',
      status: 'accepted',
      teamId,
      acceptedUserId: userId,
    })
    const password = 'accepted-invitation-fixture'
    const passwordHash = await bcrypt.hash(password, 12)
    const signIn = async () => {
      await testPool.query('DELETE FROM password_verification_pace')
      return passwordLoginData({ email, password })
    }
    const invitations = async (ids: string[]) =>
      (
        await testPool.query<{ id: string; status: string; accepted_at: Date | null }>(
          `SELECT id, status, accepted_at FROM invitations WHERE id = ANY($1::uuid[])`,
          [ids]
        )
      ).rows

    // While the account exists, the invitation still answers for its membership.
    await testPool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [
      userId,
      passwordHash,
    ])
    await testPool.query(`DELETE FROM team_members WHERE user_id = $1`, [userId])
    expect(await signIn()).toMatchObject({ user: { id: userId }, membership: { team_id: teamId } })
    expect(await acceptInvitationById([], email, invitationId)).toMatchObject({
      data: { userId, replay: true },
    })

    // Added after the sign-in, which claims the ones that name no account.
    const withoutAccount = await acceptedInvitation({})
    const ids = [
      invitationId,
      withoutAccount,
      ofAnother,
      adminDesktop,
      passwordReset,
      formerAddress,
    ]
    const before = await invitations(ids)
    expect(before.map(row => row.status)).toEqual(ids.map(() => 'accepted'))

    expect(await removeByAdministrator(userId)).toMatchObject({ outcome: 'deleted' })

    const after = await invitations(ids)
    expect(Object.fromEntries(after.map(row => [row.id, row.status]))).toEqual({
      [invitationId]: 'revoked',
      [withoutAccount]: 'revoked',
      [ofAnother]: 'accepted',
      [adminDesktop]: 'revoked',
      [passwordReset]: 'accepted',
      [formerAddress]: 'revoked',
    })
    const acceptedAt = (rows: typeof after) =>
      rows.find(row => row.id === invitationId)?.accepted_at
    expect(acceptedAt(after)).toEqual(acceptedAt(before))
    expect(acceptedAt(after)).toBeInstanceOf(Date)

    expect(await acceptInvitationById([], email, invitationId)).toEqual({ error: 'not_pending' })
    const accounts = () => testPool.query(`SELECT id FROM users WHERE email = $1`, [email])
    expect((await accounts()).rows).toEqual([])
    expect(await requestProfilePasswordReset(email)).toEqual({ requested: true })
    const resets = await testPool.query(
      `SELECT id FROM invitations
        WHERE email = $1 AND purpose = 'password_reset' AND id <> $2`,
      [email, passwordReset]
    )
    expect(resets.rows).toEqual([])

    // A new account for the address starts without the teams of the old one.
    await testPool.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [ofAnother])
    await testPool.query(`INSERT INTO users (email, password_hash) VALUES ($1, $2)`, [
      email,
      passwordHash,
    ])
    const newAccount = (await accounts()).rows[0].id
    expect(newAccount).not.toBe(userId)
    expect(await signIn()).toMatchObject({
      user: { id: newAccount },
      membership: { team_id: null },
    })
    const members = await testPool.query(`SELECT user_id FROM team_members WHERE team_id = $1`, [
      teamId,
    ])
    expect(members.rows).toEqual([])
  })

  describe.each(['member_invitation', 'admin_desktop_access'] as const)(
    'an accepted invitation (%s) whose account was deleted',
    purpose => {
      it.each([
        [
          'by a removal',
          'revoked',
          async (userId: string) => {
            expect(await removeByAdministrator(userId)).toMatchObject({ outcome: 'deleted' })
          },
        ],
        [
          'by an earlier release',
          'accepted',
          // An earlier release deleted the row and left the invitation as it was.
          async (userId: string) => {
            const deleted = await testPool.query(`DELETE FROM users WHERE id = $1`, [userId])
            expect(deleted.rowCount).toBe(1)
          },
        ],
      ] as const)('%s gives its team to no other member', async (_label, status, deleteAccount) => {
        const teamId = await fixture.seedTeam('ended-team')
        const ownTeamId = await fixture.seedTeam('own-team')
        const member = await fixture.seedUser('other-member', 'deleted')
        const email = `ended-${randomUUID()}@fixture.test`
        const invitationId = await fixture.invite(email, { purpose, teamId })
        const accepted = await acceptInvitationById([], email, invitationId)
        if ('error' in accepted) throw new Error(String(accepted.error))
        const teamsOf = async (userId: string) =>
          (
            await testPool.query<{ team_id: string }>(
              `SELECT team_id::text AS team_id FROM team_members WHERE user_id = $1`,
              [userId]
            )
          ).rows.map(row => row.team_id)
        expect(await teamsOf(accepted.data.userId)).toEqual([teamId])

        await deleteAccount(accepted.data.userId)
        const { rows } = await testPool.query(
          `SELECT status, accepted_user_id FROM invitations WHERE id = $1`,
          [invitationId]
        )
        expect(rows).toEqual([{ status, accepted_user_id: null }])

        await updateAdminUserContext(member.id, email, undefined, [])
        expect(await createPasswordSetupInvitationForUser(member.id)).toEqual({
          error: 'no_accepted_invitation',
        })
        // The sign-in restores a missing membership from the member's own invitation.
        await fixture.invite(email, {
          purpose,
          status: 'accepted',
          teamId: ownTeamId,
          acceptedUserId: member.id,
        })
        const password = 'ended-invitation-fixture'
        await testPool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [
          member.id,
          await bcrypt.hash(password, 12),
        ])
        await testPool.query('DELETE FROM password_verification_pace')
        expect(await passwordLoginData({ email, password })).toMatchObject({
          user: { id: member.id },
          membership: { team_id: ownTeamId },
        })
        expect(await teamsOf(member.id)).toEqual([ownTeamId])
      })
    }
  )

  describe('when an administrator changes the address of a member', () => {
    const open = [
      { purpose: 'member_invitation', status: 'pending' },
      { purpose: 'member_invitation', status: 'draft' },
      { purpose: 'password_reset', status: 'pending' },
      { purpose: 'password_reset', status: 'draft' },
    ] as const
    const kept = [
      { purpose: 'admin_desktop_access', status: 'pending' },
      { purpose: 'member_invitation', status: 'accepted' },
    ] as const
    const states = async (ids: string[]) =>
      (
        await testPool.query<{ status: string }>(
          `SELECT status FROM invitations
            WHERE id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], id)`,
          [ids]
        )
      ).rows.map(row => row.status)
    const inviteAll = async (
      email: string,
      invitations: ReadonlyArray<(typeof open | typeof kept)[number]>
    ) => {
      const teamId = await fixture.seedTeam('address-team')
      const ids: string[] = []
      for (const invitation of invitations) {
        ids.push(await fixture.invite(email, { ...invitation, teamId }))
      }
      return ids
    }
    const changeAddress = async (user: FixtureUser, email: string) => {
      await updateAdminUserContext(user.id, email, 'Changed name', [])
      const { users } = await fixture.snapshot(user)
      return { email: users[0]!.email, name: users[0]!.name }
    }

    it('revokes the open invitations to the old address', async () => {
      const member = await fixture.seedUser('address', 'deleted')
      const other = await fixture.seedUser('address-other', 'deleted')
      const address = `address-new-${member.id}@fixture.test`
      const invited = `Address-${member.id}@FIXTURE.test`
      const revoked = await inviteAll(invited, open)
      const others = [
        ...(await inviteAll(invited, kept)),
        ...(await inviteAll(other.email, open)),
        ...(await inviteAll(address, open)),
      ]
      const before = await states(others)
      await testPool.query(`UPDATE users SET email = upper(email) WHERE id = $1::uuid`, [member.id])

      expect(await changeAddress(member, address)).toEqual({ email: address, name: 'Changed name' })

      expect(await states(revoked)).toEqual(open.map(() => 'revoked'))
      expect(await states(others)).toEqual(before)
      expect(await acceptInvitationById([], member.email, revoked[0]!)).toEqual({
        error: 'not_pending',
      })
    })

    it('keeps them when the address differs only in capitals and outer spaces', async () => {
      const member = await fixture.seedUser('address-same', 'deleted')
      const stored = ` ${member.email.toUpperCase()} `
      await testPool.query(`UPDATE users SET email = $2 WHERE id = $1::uuid`, [member.id, stored])
      const invitations = await inviteAll(member.email, open)

      expect(await changeAddress(member, `  ${member.email.toUpperCase()}`)).toEqual({
        email: member.email,
        name: 'Changed name',
      })

      expect(await states(invitations)).toEqual(open.map(({ status }) => status))
    })

    it('keeps them when the change fails', async () => {
      const member = await fixture.seedUser('address-taken', 'deleted')
      const other = await fixture.seedUser('address-owner', 'deleted')
      const invitations = await inviteAll(member.email, open)

      await expect(changeAddress(member, other.email)).rejects.toMatchObject({ code: '23505' })

      expect(await states(invitations)).toEqual(open.map(({ status }) => status))
    })
  })

  describe('when the open password resets of a person end', () => {
    type Reset = {
      email: string
      subject?: FixtureUser
      purpose?: 'member_invitation' | 'password_reset'
      status?: 'draft' | 'pending' | 'accepted'
    }
    const endResets = async (userId: string, options?: { except?: string }) => {
      const db = await testPool.connect()
      try {
        await db.query('BEGIN')
        await db.query(`SELECT 1 FROM users WHERE id = $1::uuid FOR UPDATE`, [userId])
        await endOpenPasswordResetsInTransaction(db, userId, options)
        await db.query('COMMIT')
      } catch (error) {
        await db.query('ROLLBACK')
        throw error
      } finally {
        db.release()
      }
    }
    /** Stores each one and returns how to read their states by the same names. */
    const store = async <Name extends string>(resets: Record<Name, Reset>) => {
      const ids = {} as Record<Name, string>
      for (const [name, reset] of Object.entries<Reset>(resets)) {
        const { email, subject, purpose = 'password_reset', status } = reset
        const id = await fixture.invite(email, { purpose, status })
        ids[name as Name] = id
        if (!subject) continue
        await testPool.query(
          `UPDATE invitations
              SET subject_user_id = member.id,
                  subject_password_generation = member.password_auth_generation,
                  subject_admin_generation = member.admin_authority_generation
             FROM users member
            WHERE invitations.id = $1::uuid AND member.id = $2::uuid`,
          [id, subject.id]
        )
      }
      const states = async () => {
        const { rows } = await testPool.query<{ id: string; status: string }>(
          `SELECT id::text AS id, status FROM invitations WHERE id = ANY($1::uuid[])`,
          [Object.values(ids)]
        )
        const byId = new Map(rows.map(row => [row.id, row.status]))
        return Object.fromEntries(
          Object.entries<string>(ids).map(([name, id]) => [name, byId.get(id)])
        )
      }
      return { ids, states }
    }

    it('ends those that name the person, whatever address they went to', async () => {
      const person = await fixture.seedUser('resets-subject', 'deleted')
      const { states } = await store({
        pending: { email: person.email, subject: person },
        draft: { email: person.email, subject: person, status: 'draft' },
        toFormerAddress: { email: `former-${person.email}`, subject: person },
      })

      await endResets(person.id.toUpperCase())

      expect(await states()).toEqual({
        pending: 'revoked',
        draft: 'revoked',
        toFormerAddress: 'revoked',
      })
    })

    it('ends those that name nobody and went to the address, however it is written', async () => {
      const person = await fixture.seedUser('resets-address', 'deleted')
      await testPool.query(`UPDATE users SET email = $2 WHERE id = $1::uuid`, [
        person.id,
        ` ${person.email.toUpperCase()}`,
      ])
      const { states } = await store({
        pending: { email: person.email },
        draft: { email: `${person.email} `, status: 'draft' },
        toAnotherAddress: { email: `other-${person.email}` },
      })

      await endResets(person.id)

      expect(await states()).toEqual({
        pending: 'revoked',
        draft: 'revoked',
        toAnotherAddress: 'pending',
      })
    })

    it('leaves what belongs to somebody else, has ended or is no reset', async () => {
      const person = await fixture.seedUser('resets-kept', 'deleted')
      const another = await fixture.seedUser('resets-kept-another', 'deleted')
      const { states } = await store({
        // Somebody else had this address when they asked for it.
        ofFormerHolder: { email: person.email, subject: another },
        toAnother: { email: another.email },
        redeemed: { email: person.email, subject: person, status: 'accepted' },
        invitation: { email: person.email, purpose: 'member_invitation' },
        invitationWithSubject: {
          email: person.email,
          subject: person,
          purpose: 'member_invitation',
        },
      })
      const before = await states()

      await endResets(person.id)

      expect(await states()).toEqual(before)
    })

    it.each(['names the person', 'names nobody'] as const)(
      'leaves the one that is being redeemed when it %s',
      async which => {
        const person = await fixture.seedUser('resets-redeemed', 'deleted')
        const subject = which === 'names the person' ? person : undefined
        const { ids, states } = await store({
          redeemed: { email: person.email, subject },
          sibling: { email: person.email, subject },
          oldSibling: { email: person.email },
        })

        await endResets(person.id, { except: ids.redeemed })

        expect(await states()).toEqual({
          redeemed: 'pending',
          sibling: 'revoked',
          oldSibling: 'revoked',
        })
      }
    )
  })

  it('ends every access of the inviter in a hand-over, after their teams were copied', async () => {
    const teams = await seedTeams()
    const inviter = await fixture.seedControlAdmin('handover-inviter')
    // No OIDC link: a hand-over keeps the row all the same.
    const member = await fixture.seedMember('handover-member', 'deleted', teams)
    await testPool.query(`UPDATE users SET email = $2 WHERE id = $1::uuid`, [
      member.id,
      inviter.email,
    ])
    await testPool.query(`UPDATE invitations SET email = $2 WHERE lower(email) = lower($1)`, [
      member.email,
      inviter.email.toUpperCase(),
    ])
    member.email = inviter.email
    const clientEmail = `handover-client-${randomUUID()}@fixture.test`
    const handover = await createControlAdminInvitation(clientEmail, inviter.id, {
      replaceInviter: true,
    })
    if ('error' in handover) throw new Error(handover.error)
    const desktopInvitationId = await fixture.invite(clientEmail, {
      purpose: 'admin_desktop_access',
    })
    const before = await fixture.snapshot(member)

    const completed = await completeControlAdminInvitation({
      email: clientEmail,
      invitationId: handover.id,
      username: `handover-client-${randomUUID().slice(0, 8)}`,
      passwordHash: 'member-access-fixture-hash',
    })

    if ('error' in completed) throw new Error(completed.error)
    const after = await fixture.snapshot(member)
    expectAccessEnded(member, 'retired', before, after)
    // The new administrator removes the inviter's member account.
    expect(completed.id).not.toBe(inviter.id)
    expectEventsBy(after, completed.id, 'control admin')
    const accepted = await acceptInvitationById([], clientEmail, desktopInvitationId)
    if ('error' in accepted) throw new Error(String(accepted.error))
    const copied = await testPool.query<{ team_id: string; role: string; status: string }>(
      `SELECT team_id::text AS team_id, role, status FROM team_members
        WHERE user_id = $1::uuid`,
      [accepted.data.userId]
    )
    expect(new Map(copied.rows.map(row => [row.team_id, `${row.role} ${row.status}`]))).toEqual(
      new Map([
        [teams.admin, 'admin active'],
        [teams.member, 'member active'],
      ])
    )
  })

  it('names the resource in every event', async () => {
    const teams = await seedTeams()
    const member = await fixture.seedMember('event-names', 'retired', teams)

    await removeByAdministrator(member.id)

    const { events } = await fixture.snapshot(member)
    expect(events.map(event => event.target_ref).sort()).toEqual(
      [
        `team_membership:${teams.admin}:role:admin`,
        `team_membership:${teams.member}:role:member`,
        `agent:${HOST_NAME}`,
        `context:${CONTEXT_ID}`,
        `workflow_recipe:${RECIPE_NAMESPACE}/${RECIPE_NAME}`,
        `gfs://${GFS_DRIVE}/${fixture.gfsResourceId}`,
        `gfs://${GFS_DRIVE}/${fixture.gfsResourceId}`,
        `mcpserver:${MCP_NAMESPACE}/${CONNECTOR_SERVER}`,
      ].sort()
    )
  })
})
