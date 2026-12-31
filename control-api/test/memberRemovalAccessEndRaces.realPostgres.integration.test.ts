import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { initDb, pool, withTransaction } from '../src/db.js'
import { getAccessTokenReactive } from '../src/oauth/reactiveTokenHelper.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import {
  completeControlAdminInvitation,
  createControlAdminInvitation,
} from '../src/services/adminAuthService.js'
import {
  hashDesktopSignInCode,
  mintDesktopSignInCode,
  s256Challenge,
} from '../src/services/auth/oidcDesktopSignInCode.js'
import { redeemDesktopSignInCode } from '../src/services/auth/oidcDesktopSignInRedeem.js'
import { setAgentUsers, setUserAgents } from '../src/services/directory/agentAccess.js'
import { setUserContexts } from '../src/services/directory/contextAccess.js'
import { MemberRemovalBusyError } from '../src/services/directory/memberRemovalBusy.js'
import {
  acceptInvitationById,
  createPasswordSetupInvitationForUser,
  deleteManagedUserForUser,
} from '../src/services/directory/membership.js'
import { adminDeleteTeam } from '../src/services/directory/teams.js'
import { retireDesktopUser, updateAdminUserContext } from '../src/services/directory/users.js'
import {
  listWorkflowGrants,
  setWorkflowGrants,
  workflowUserGrantsLockKey,
} from '../src/services/directory/workflowGrants.js'
import { recordDecision } from '../src/services/userApprovalRequestService.js'
import {
  DESKTOP_CONFIGURATION_GENERATION,
  DESKTOP_REGISTRATION_ID,
  type FixtureUser,
  HOST_NAME,
  type MemberAccessFixture,
  type MemberWithAccess,
  RECIPE_NAME,
  RECIPE_NAMESPACE,
  type RemovalOutcome,
  createMemberAccessFixture,
} from './helpers/memberAccessFixture.js'
import {
  CONSENT_CLIENT,
  CONSENT_RECIPE,
  GRANT_KEY,
  consentRecipe,
  consentSecretReader,
  consentToRecipe,
} from './helpers/personalGrantConsent.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// A removal against the other writers of the same person's rows, on real
// PostgreSQL and with the real writers.
//
// No test sleeps to get an interleaving. A separate transaction holds a row that
// stops the first writer at a known statement; the second writer starts when
// PostgreSQL reports the first one as waiting, and the hold ends when it reports
// the second one as waiting too.

vi.mock('../src/services/invitationFlowRegistrationService.js', () => ({
  registerAndSendInvitation: vi.fn(async () => undefined),
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip
const WAIT_TIMEOUT_MS = 10_000

/** The backends of this database that wait for a lock. */
const WAITING_BACKENDS = `SELECT count(DISTINCT l.pid)::int AS waiting
   FROM pg_locks l
   JOIN pg_stat_activity a ON a.pid = l.pid
  WHERE NOT l.granted AND a.datname = current_database()`

const SESSION_POLICY: EffectiveUserAccessPolicy = Object.freeze({
  policyVersion: '1',
  policyRevision: 'member-removal-race-fixture',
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

type Settled<T> = PromiseSettledResult<T>

function valueOf<T>(settled: Settled<T>): T {
  if (settled.status === 'rejected') throw settled.reason
  return settled.value
}

describeRealPostgres('member removal against other writers on real PostgreSQL', () => {
  const database = `member_removal_races_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let testPool: Pool
  let fixture: MemberAccessFixture
  let administrator: FixtureUser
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
    administrator = await fixture.seedControlAdmin('race-administrator')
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

  async function waitForWaiters(count: number, label: string): Promise<void> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    for (;;) {
      const { rows } = await testPool.query<{ waiting: number }>(WAITING_BACKENDS)
      if (rows[0].waiting >= count) return
      if (Date.now() > deadline) throw new Error(`timed out: ${label}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  /** Holds a row, starts `writer` until it waits for it, runs `during` and ends the hold. */
  async function whileWaiting<T>(
    hold: (client: PoolClient) => Promise<unknown>,
    writer: () => Promise<T>,
    during: () => Promise<unknown>
  ): Promise<Settled<T>> {
    const holder = await testPool.connect()
    let settled: Promise<[Settled<T>]> | undefined
    try {
      await holder.query('BEGIN')
      await hold(holder)
      settled = Promise.allSettled([writer()])
      await waitForWaiters(1, 'the first writer to wait')
      await during()
      await holder.query('COMMIT')
      return (await settled)[0]
    } finally {
      await holder.query('ROLLBACK')
      await settled
      holder.release()
    }
  }

  /** The same, with a second writer that waits as well before the hold ends. */
  async function inOrder<A, B>(
    hold: (client: PoolClient) => Promise<unknown>,
    first: () => Promise<A>,
    second: () => Promise<B>
  ): Promise<[Settled<A>, Settled<B>]> {
    let settled: Promise<[Settled<B>]> | undefined
    try {
      const firstSettled = await whileWaiting(hold, first, () => {
        settled = Promise.allSettled([second()])
        return waitForWaiters(2, 'the second writer to wait')
      })
      return [firstSettled, (await settled!)[0]]
    } finally {
      await settled
    }
  }

  /** The result of a writer that must not wait while the hold and the first writer stand. */
  async function withoutWaiting<T>(writer: () => Promise<T>): Promise<T> {
    let settled: Settled<T> | undefined
    void Promise.allSettled([writer()]).then(results => {
      settled = results[0]
    })
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    while (!settled) {
      const { rows } = await testPool.query<{ waiting: number }>(WAITING_BACKENDS)
      if (rows[0].waiting >= 2) throw new Error('the second writer waits for a lock')
      if (Date.now() > deadline) throw new Error('timed out: the second writer to finish')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return valueOf(settled)
  }

  const lockRow = (client: PoolClient, table: string, where: string, values: unknown[]) =>
    client.query(`SELECT 1 FROM ${table} WHERE ${where} FOR UPDATE`, values).then(result => {
      if (result.rowCount !== 1) throw new Error(`expected one row of ${table} to hold`)
    })

  /** Stops a removal after it locked the person and ended the memberships. */
  const holdGfsGrant = (member: FixtureUser) => (client: PoolClient) =>
    lockRow(client, 'gfs_grants', `subject_type = 'user' AND subject_id = $1`, [member.id])

  async function seedTeams() {
    return {
      admin: await fixture.seedTeam('race-admin-team'),
      member: await fixture.seedTeam('race-member-team'),
      left: await fixture.seedTeam('race-left-team'),
    }
  }

  function removeByAdministrator(userId: string, key = `race-${randomUUID()}`) {
    return retireDesktopUser(
      { kind: 'control_admin', controlAdminId: administrator.id },
      userId,
      'member removed',
      key,
      null
    )
  }

  /** A removal whose reads return rows as the table holds them, not in the order of an index. */
  function removeInRowOrder(userId: string) {
    return withTransaction(async db => {
      for (const scan of ['indexscan', 'indexonlyscan', 'bitmapscan']) {
        await db.query(`SET LOCAL enable_${scan} = off`)
      }
      return retireDesktopUser(
        { kind: 'control_admin', controlAdminId: administrator.id },
        userId,
        'member removed',
        `race-${randomUUID()}`,
        null,
        { db }
      )
    })
  }

  /** A member and a team admin who controls each of the member's teams. */
  async function seedManagedMember(label: string, outcome: RemovalOutcome) {
    const teams = await seedTeams()
    const manager = await fixture.seedUser(`${label}-admin`, outcome)
    await fixture.addMembership(teams.admin, manager.id, 'admin')
    await fixture.addMembership(teams.member, manager.id, 'admin')
    return { manager, member: await fixture.seedMember(label, outcome, teams) }
  }

  async function removeByTeamAdmin(manager: FixtureUser, member: FixtureUser) {
    const result = await deleteManagedUserForUser(manager.id, member.id, {
      reason: 'member removed',
      idempotencyKey: `race-${member.id}`,
      requestId: null,
    })
    if ('error' in result) throw new Error(result.error)
    return result.outcome
  }

  async function lifecycle(userId: string): Promise<string | undefined> {
    const { rows } = await testPool.query<{ lifecycle_state: string }>(
      `SELECT lifecycle_state FROM users WHERE id = $1::uuid`,
      [userId]
    )
    return rows[0]?.lifecycle_state
  }

  async function expectRemoved(member: FixtureUser, outcome: RemovalOutcome): Promise<void> {
    expect(await lifecycle(member.id)).toBe(outcome === 'retired' ? 'retired' : undefined)
    const rows = await fixture.snapshot(member)
    expect(rows.memberships.filter(row => row.status === 'active')).toEqual([])
    expect(rows.hosts).toEqual([])
    expect(rows.contexts).toEqual([])
    expect(rows.workflowGrants).toEqual([])
    expect(rows.gfsGrants).toEqual([])
    expect(rows.desktopCodes).toEqual([])
    expect(rows.sessions.filter(row => row.revoked_at === null)).toEqual([])
  }

  /** `remove` sends the same request each time. */
  type Removal = { member: FixtureUser; managerId?: string; remove: () => Promise<unknown> }
  const removals: Record<string, (outcome: RemovalOutcome) => Promise<Removal>> = {
    'an administrator': async outcome => {
      const member = await fixture.seedMember('save-admin', outcome, await seedTeams())
      const key = `race-${randomUUID()}`
      return { member, remove: () => removeByAdministrator(member.id, key) }
    },
    'a team admin': async outcome => {
      const { manager, member } = await seedManagedMember('save-managed', outcome)
      return { member, managerId: manager.id, remove: () => removeByTeamAdmin(manager, member) }
    },
    'a hand-over by email': async () => {
      const inviter = await fixture.seedControlAdmin('save-inviter')
      const member = await fixture.seedMember('save-handover', 'deleted', await seedTeams())
      await testPool.query(`UPDATE users SET email = $2 WHERE id = $1::uuid`, [
        member.id,
        inviter.email,
      ])
      return handOver({ ...member, email: inviter.email }, inviter.id)
    },
    'a hand-over by operator link': async () => {
      const inviter = await fixture.seedControlAdmin('save-linked-inviter')
      const member = await fixture.seedMember('save-linked', 'deleted', await seedTeams())
      await testPool.query(
        `INSERT INTO gfs_desktop_operator_links
           (id, lineage_id, generation, user_id, control_admin_id, state, source, created_by,
            row_version)
         VALUES (gen_random_uuid(), gen_random_uuid(), 1, $1::uuid, $2::uuid,
                 'active', 'initial_setup', $2::uuid, 1)`,
        [member.id, inviter.id]
      )
      return handOver(member, inviter.id)
    },
  }

  async function handOver(member: FixtureUser, inviterId: string): Promise<Removal> {
    const clientEmail = `race-client-${randomUUID()}@fixture.test`
    const invitation = await createControlAdminInvitation(clientEmail, inviterId, {
      replaceInviter: true,
    })
    if ('error' in invitation) throw new Error(invitation.error)
    await fixture.invite(clientEmail, { purpose: 'admin_desktop_access' })
    return {
      member,
      remove: async () => {
        const completed = await completeControlAdminInvitation({
          email: clientEmail,
          invitationId: invitation.id,
          username: `race-client-${randomUUID().slice(0, 8)}`,
          passwordHash: 'member-access-fixture-hash',
        })
        if ('error' in completed) throw new Error(completed.error)
      },
    }
  }

  describe('a save of workflow grants that already waits for a row of its recipe', () => {
    it.each([
      ['an administrator', 'retired'],
      ['an administrator', 'deleted'],
      ['a team admin', 'retired'],
      ['a team admin', 'deleted'],
      ['a hand-over by email', 'retired'],
      ['a hand-over by operator link', 'retired'],
    ] as const)('lets the save finish before a removal by %s (%s)', async (caller, outcome) => {
      const { member, remove } = await removals[caller](outcome)
      const recipeName = `race-recipe-${randomUUID()}`
      const other = await fixture.seedUser('save-other', 'retired')
      await fixture.grantWorkflow(member.id, recipeName)
      await fixture.grantWorkflow(other.id, recipeName)

      const [saved, removed] = await inOrder(
        client =>
          lockRow(client, 'user_workflow_triggers', 'recipe_name = $1 AND user_id = $2::uuid', [
            recipeName,
            other.id,
          ]),
        () =>
          setWorkflowGrants(RECIPE_NAMESPACE, recipeName, [member.id, other.id], administrator.id),
        remove
      )

      expect(valueOf(saved)).toMatchObject({ added: [], removed: [] })
      valueOf(removed)
      await expectRemoved(member, outcome)
      expect((await listWorkflowGrants(RECIPE_NAMESPACE, recipeName)).map(user => user.id)).toEqual(
        [other.id]
      )
    })
  })

  describe('a removal that cannot get its locks', () => {
    /** Runs `work` on a pool whose statements end after a second. */
    async function withShortLimit<T>(work: () => Promise<T>): Promise<T> {
      const shortPool = new Pool({
        connectionString: databaseUrl(adminUrl!, database),
        statement_timeout: 1_000,
      })
      connectSpy.mockImplementation((() => shortPool.connect()) as typeof pool.connect)
      try {
        return await work()
      } finally {
        connectSpy.mockImplementation((() => testPool.connect()) as typeof pool.connect)
        await endPoolAndWaitForClients(shortPool)
      }
    }

    function expectBusy(settled: Settled<unknown>, sqlState: string, caller: string): void {
      expect(settled).toMatchObject({
        status: 'rejected',
        reason: { code: 'removal_busy', cause: { code: sqlState } },
      })
      const { reason } = settled as PromiseRejectedResult
      expect(reason).toBeInstanceOf(MemberRemovalBusyError)
      expect(reason.message).toMatch(/^Nothing was changed\..* Try again in a moment\.$/)
      expect(reason.message).toContain(
        caller === 'a hand-over by email' ? 'the administrator you replace' : 'this member'
      )
    }

    const CALLERS = ['an administrator', 'a team admin', 'a hand-over by email'] as const

    it.each(CALLERS)('changes nothing behind three refreshes, by %s', async caller => {
      const { member, remove } = await removals[caller]('retired')
      await consentToRecipe({ db: testPool, runInTransaction: withTransaction }, member.id, {
        background: true,
      })
      await testPool.query(
        `UPDATE oauth_grants SET access_token_expires_at = now() - INTERVAL '1 minute'
          WHERE user_id = $1 AND oauth_client_id = $2`,
        [member.id, CONSENT_CLIENT]
      )
      let answer!: () => void
      const answered = new Promise<void>(resolve => (answer = resolve))
      const provider = vi.fn(async () => {
        await answered
        return Response.json({ access_token: 'fixture-renewed-access-token', expires_in: 3600 })
      })
      const refresh = () =>
        getAccessTokenReactive(
          {
            ...CONSENT_RECIPE,
            grantKind: 'user',
            userId: member.id,
            oauthClientId: CONSENT_CLIENT,
          },
          {
            db: testPool,
            recipeReader: { read: async () => consentRecipe },
            secretReader: consentSecretReader,
            fetchFn: provider,
            encryptionKey: GRANT_KEY,
            runInTransaction: work => withTransaction(work, testPool),
          }
        )

      const before = await fixture.snapshot(member)
      const refreshes = [refresh()]
      try {
        await vi.waitFor(() => expect(provider).toHaveBeenCalled(), WAIT_TIMEOUT_MS)
        refreshes.push(refresh(), refresh())
        await waitForWaiters(2, 'the other refreshes to wait')

        const [removed] = await withShortLimit(() => Promise.allSettled([remove()]))

        expectBusy(removed, '57014', caller)
        expect(await fixture.snapshot(member)).toEqual(before)
      } finally {
        answer()
        await Promise.allSettled(refreshes)
      }

      expect(await Promise.all(refreshes)).toEqual(
        Array(3).fill(expect.objectContaining({ kind: 'ok' }))
      )
      expect(provider).toHaveBeenCalledTimes(1)
      // The same request again.
      await remove()
      await expectRemoved(member, 'retired')
    })

    it.each([
      [
        'a team admin',
        // The claim of the same request.
        (client: PoolClient, { member, managerId }: Removal) =>
          client.query(
            `INSERT INTO desktop_user_retirement_operations
               (actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
                request_fingerprint, reason)
             VALUES ('platform_user', $1::uuid, $2::uuid, $3, $3, 'race fixture')`,
            [managerId, member.id, createHash('sha256').update(`race-${member.id}`).digest('hex')]
          ),
      ],
      [
        'a hand-over by email',
        // The teams that the new administrator gets.
        (client: PoolClient, { member }: Removal) =>
          client.query(
            `SELECT 1 FROM teams
              WHERE id IN (SELECT team_id FROM team_members WHERE user_id = $1::uuid)
                FOR UPDATE`,
            [member.id]
          ),
      ],
    ] as const)(
      'ends as busy when a new request to the member inverts the order of the locks, by %s',
      async (caller, stop) => {
        const removalOfMember = await removals[caller]('retired')
        const { member, remove } = removalOfMember
        const stopping = await testPool.connect()
        const decision = await testPool.connect()
        let removal: Promise<[Settled<unknown>]> | undefined
        try {
          // Stops the removal after it locked the account and before it takes its
          // locks for the second time.
          await stopping.query('BEGIN')
          expect((await stop(stopping, removalOfMember)).rowCount).toBeGreaterThan(0)
          removal = Promise.allSettled([remove()])
          await waitForWaiters(1, 'the removal to stop under the account')
          const request = await fixture.requestApproval(member.id, 'pending')

          // The row locks of an approval decision, in its order. The removal has
          // to be the one that PostgreSQL ends.
          await decision.query('BEGIN')
          await decision.query(`SET LOCAL deadlock_timeout = '60s'`)
          await lockRow(decision, 'workflow_approval_requests', 'id = $1::uuid', [request])
          const decided = decision.query(`SELECT id FROM users WHERE id = $1::uuid FOR SHARE`, [
            member.id,
          ])
          await waitForWaiters(2, 'the decision to wait for the account')
          await stopping.query('ROLLBACK')

          expectBusy((await removal)[0], '40P01', caller)
          expect((await decided).rowCount).toBe(1)
          await decision.query('COMMIT')
        } finally {
          await stopping.query('ROLLBACK')
          await removal
          await decision.query('ROLLBACK')
          stopping.release()
          decision.release()
        }

        expect(await lifecycle(member.id)).toBe('active')
        await remove()
        await expectRemoved(member, 'retired')
      }
    )

    it('is not what a statement without a lock of the removal ends with', async () => {
      const { member, remove } = await removals['an administrator']('retired')
      const holder = await testPool.connect()
      try {
        await holder.query('BEGIN')
        // Stops the append of the permission events at the end of the removal.
        await holder.query('LOCK TABLE governed_event_stream IN SHARE MODE')

        const [removed] = await withShortLimit(() => Promise.allSettled([remove()]))

        expect(removed).toMatchObject({ status: 'rejected', reason: { code: '57014' } })
        expect((removed as PromiseRejectedResult).reason).not.toBeInstanceOf(MemberRemovalBusyError)
      } finally {
        await holder.query('ROLLBACK')
        holder.release()
      }
      await remove()
      await expectRemoved(member, 'retired')
    })
  })

  it('revokes the invitations to each former address when two administrators change it at once', async () => {
    const member = await fixture.seedUser('address-race', 'deleted')
    const second = `second-${member.email}`
    const third = `third-${member.email}`
    const invitations = await Promise.all(
      [member.email, second, third].map(address =>
        fixture.invite(address, { purpose: 'member_invitation' })
      )
    )
    const change = (address: string) => () =>
      updateAdminUserContext(member.id, address, undefined, [])

    const changes = await inOrder(
      client => lockRow(client, 'invitations', 'id = $1::uuid', [invitations[0]]),
      change(second),
      change(third)
    )

    changes.forEach(valueOf)
    expect((await fixture.snapshot(member)).users).toMatchObject([{ email: third }])
    const { rows } = await testPool.query<{ status: string }>(
      `SELECT status FROM invitations
        WHERE id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], id)`,
      [invitations]
    )
    expect(rows.map(row => row.status)).toEqual(['revoked', 'revoked', 'pending'])
  })

  /** An account without a password that accepted an invitation to a team. */
  async function seedWithoutPassword(label: string, outcome: RemovalOutcome) {
    const user = await fixture.seedUser(label, outcome)
    const teamId = await fixture.seedTeam(`${label}-team`)
    await fixture.invite(user.email, {
      purpose: 'member_invitation',
      status: 'accepted',
      acceptedUserId: user.id,
      teamId,
    })
    return { user, teamId }
  }

  it('does not send the password setup when the account gets a password first', async () => {
    const { user } = await seedWithoutPassword('setup-password', 'deleted')

    const resent = await whileWaiting(
      client =>
        client.query(`UPDATE users SET password_hash = 'race-fixture-hash' WHERE id = $1`, [
          user.id,
        ]),
      () => createPasswordSetupInvitationForUser(user.id),
      async () => undefined
    )

    expect(valueOf(resent)).toEqual({ error: 'password_already_set' })
    expect((await fixture.snapshot(user)).invitations).toMatchObject([{ status: 'accepted' }])
  })

  describe.each(['retired', 'deleted'] as const)('when the row ends %s', outcome => {
    it('finishes before a save of workflow grants that starts during the removal', async () => {
      const member = await fixture.seedMember('save-late', outcome, await seedTeams())
      const recipeName = `race-recipe-${randomUUID()}`
      const other = await fixture.seedUser('save-late-other', 'retired')
      await fixture.grantWorkflow(member.id, recipeName)
      await fixture.grantWorkflow(other.id, recipeName)

      const [removed, saved] = await inOrder(
        holdGfsGrant(member),
        () => removeByAdministrator(member.id),
        () =>
          setWorkflowGrants(RECIPE_NAMESPACE, recipeName, [member.id, other.id], administrator.id)
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      expect(await lifecycle(member.id)).toBe(outcome === 'retired' ? 'retired' : undefined)
      if (outcome === 'deleted') {
        // The list still names a person who is gone: the foreign key refuses it.
        expect(saved).toMatchObject({ status: 'rejected', reason: { code: '23503' } })
      } else {
        valueOf(saved)
      }
      expect((await listWorkflowGrants(RECIPE_NAMESPACE, recipeName)).map(user => user.id)).toEqual(
        [other.id]
      )
    })

    it.each([
      [
        'the users of a Host',
        (member: FixtureUser, other: FixtureUser) => ({
          hold: (client: PoolClient) =>
            lockRow(client, 'user_agents', 'agent_name = $1 AND user_id = $2::uuid', [
              HOST_NAME,
              other.id,
            ]),
          save: () => setAgentUsers(HOST_NAME, [member.id, other.id], administrator.id),
        }),
      ],
      [
        'the Hosts of the member',
        (member: FixtureUser) => ({
          hold: (client: PoolClient) =>
            lockRow(client, 'user_agents', 'agent_name = $1 AND user_id = $2::uuid', [
              'race-second',
              member.id,
            ]),
          save: () => setUserAgents(member.id, [HOST_NAME, 'race-second'], administrator.id),
        }),
      ],
      [
        'the Contexts of the member',
        (member: FixtureUser) => ({
          hold: (client: PoolClient) =>
            lockRow(client, 'user_contexts', 'context_id = $1 AND user_id = $2::uuid', [
              'race-second',
              member.id,
            ]),
          save: () => setUserContexts(member.id, ['member-access-context'], administrator.id),
        }),
      ],
    ])('lets a save of %s finish first', async (_writer, prepare) => {
      await testPool.query(`DELETE FROM user_agents WHERE agent_name = $1`, [HOST_NAME])
      const teams = await seedTeams()
      const seeded = [
        await fixture.seedMember('linked-a', outcome, teams),
        await fixture.seedMember('linked-b', outcome, teams),
      ]
      // The save locks the rows in the order of the user id: the member's first.
      const [member, other] = seeded.sort((a, b) => a.id.localeCompare(b.id))
      await fixture.grantHost(member.id, 'race-second')
      await testPool.query(
        `INSERT INTO user_contexts (user_id, context_id) VALUES ($1::uuid, 'race-second')`,
        [member.id]
      )
      const { hold, save } = prepare(member, other)

      const [saved, removed] = await inOrder(hold, save, () => removeByAdministrator(member.id))

      valueOf(saved)
      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
      expect((await fixture.snapshot(other)).hosts).toHaveLength(1)
    })

    it('ends what the member is given while the removal waits for them', async () => {
      const member = await fixture.seedMember('given-late', outcome, await seedTeams())
      const recipeName = `race-recipe-${randomUUID()}`

      const removed = await whileWaiting(
        // Like the foreign key check of a grant, this stops the removal only.
        client => client.query(`SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE`, [member.id]),
        () => removeByAdministrator(member.id),
        async () => {
          await setWorkflowGrants(RECIPE_NAMESPACE, recipeName, [member.id], administrator.id)
          await fixture.grantHost(member.id, 'race-late-host')
          await fixture.mintDesktopCode(member.id, null)
          expect(await fixture.snapshot(member)).toMatchObject({
            workflowGrants: expect.arrayContaining([
              expect.objectContaining({ recipe_name: recipeName }),
            ]),
            hosts: expect.arrayContaining([
              expect.objectContaining({ agent_name: 'race-late-host' }),
            ]),
          })
        }
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
    })

    // A refresh holds the row of its grant while it calls the provider.
    it.each([
      [
        'a conditional save of Hosts for somebody else',
        async (other: FixtureUser) => {
          await fixture.grantHost(other.id, 'race-kept')
          return () =>
            setUserAgents(other.id, ['race-kept', 'race-added'], administrator.id, ['race-kept'])
        },
        { agentNames: ['race-kept', 'race-added'] },
      ],
      [
        'a save of workflow grants of a shared recipe',
        async (other: FixtureUser) => {
          const granted = await listWorkflowGrants(RECIPE_NAMESPACE, RECIPE_NAME)
          const userIds = [...granted.map(user => user.id), other.id]
          return () => setWorkflowGrants(RECIPE_NAMESPACE, RECIPE_NAME, userIds, administrator.id)
        },
        { removed: [], added: [expect.any(String)] },
      ],
    ])('does not hold up %s while it waits for a refresh', async (_label, prepare, expected) => {
      const member = await fixture.seedMember('refreshing', outcome, await seedTeams())
      const save = await prepare(await fixture.seedUser('refreshing-other', 'retired'))

      const removed = await whileWaiting(
        client =>
          lockRow(client, 'oauth_grants', `grant_kind = 'user' AND user_id = $1`, [member.id]),
        () => removeByAdministrator(member.id),
        async () => expect(await withoutWaiting(save)).toMatchObject(expected)
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
      expect((await fixture.snapshot(member)).connectors).toEqual([
        expect.objectContaining({ grant_kind: 'shared' }),
      ])
    })

    it.each([
      {
        rows: 'personal connector grants',
        table: 'oauth_grants',
        owned: `grant_kind = 'user' AND user_id = $1`,
        add: (member: FixtureUser) => fixture.connectPersonally(member.id, 'race-second-connector'),
      },
      {
        rows: 'approval requests',
        table: 'workflow_approval_requests',
        owned: `target_user_id = $1::uuid AND status IN ('pending', 'approved')`,
        add: (member: FixtureUser) => fixture.requestApproval(member.id, 'pending'),
      },
    ])('locks the $rows of the member in the order of their ids', async ({ table, owned, add }) => {
      const member = await fixture.seedMember('row-order', outcome, await seedTeams())
      await add(member)
      const ids = (
        await testPool.query<{ id: string }>(
          `SELECT id::text AS id FROM ${table} WHERE ${owned} ORDER BY ${table}.id`,
          [member.id]
        )
      ).rows.map(row => row.id)
      // The table now holds the row with the lowest id last.
      await testPool.query(`UPDATE ${table} SET id = id WHERE id::text = $1`, [ids[0]])

      const removed = await whileWaiting(
        client => lockRow(client, table, 'id::text = $1', [ids[0]]),
        () => removeInRowOrder(member.id),
        async () => {
          const free = await testPool.query<{ id: string }>(
            `SELECT id::text AS id FROM ${table} WHERE ${owned}
              ORDER BY ${table}.id FOR UPDATE SKIP LOCKED`,
            [member.id]
          )
          expect(free.rows.map(row => row.id)).toEqual(ids.slice(1))
        }
      )

      expect(ids.length).toBeGreaterThan(1)
      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
    })

    describe('and the member finishes a connector consent', () => {
      const consent = (member: FixtureUser) =>
        consentToRecipe({ db: testPool, runInTransaction: withTransaction }, member.id, {
          background: true,
        })
      const personalConnectors = async (member: FixtureUser) =>
        (await fixture.snapshot(member)).connectors.filter(row => row.grant_kind === 'user')

      it('deletes a grant that is written first', async () => {
        const member = await fixture.seedMember('consent-first', outcome, await seedTeams())

        const [consented, removed] = await inOrder(
          // An open insert of the same grant stops the consent at its write.
          client =>
            client.query(
              `INSERT INTO oauth_grants
                 (owner_kind, recipe_namespace, recipe_name, user_id, oauth_client_id, grant_kind,
                  provider, access_token_encrypted)
               VALUES ('recipe', $1, $2, $3, $4, 'user', 'google', 'fixture-open-insert')`,
              [CONSENT_RECIPE.recipeNamespace, CONSENT_RECIPE.recipeName, member.id, CONSENT_CLIENT]
            ),
          () => consent(member),
          () => removeByAdministrator(member.id)
        )

        expect(valueOf(consented).result).toMatchObject({ kind: 'ok', backgroundEnabled: true })
        expect(valueOf(removed)).toMatchObject({ outcome })
        await expectRemoved(member, outcome)
        expect(await personalConnectors(member)).toEqual([])
      })

      it.each([
        ['a first consent', false],
        ['another consent for a stored grant', true],
      ])('refuses %s that starts during the removal', async (_label, stored) => {
        const member = await fixture.seedMember('consent-late', outcome, await seedTeams())
        if (stored) expect((await consent(member)).result.kind).toBe('ok')

        const [removed, consented] = await inOrder(
          holdGfsGrant(member),
          () => removeByAdministrator(member.id),
          () => consent(member)
        )

        expect(valueOf(removed)).toMatchObject({ outcome })
        expect(valueOf(consented)).toEqual({
          result: { kind: 'context_membership_denied' },
          exchanges: 1,
        })
        expect(await personalConnectors(member)).toEqual([])
      })

      it('refuses another consent when the removal still waits for an earlier lock', async () => {
        const member = await fixture.seedMember('consent-between', outcome, await seedTeams())
        expect((await consent(member)).result.kind).toBe('ok')

        const [removed, consented] = await inOrder(
          client =>
            lockRow(client, 'workflow_approval_requests', 'id = $1::uuid', [
              member.approvals.pending,
            ]),
          () => removeByAdministrator(member.id),
          () => consent(member)
        )

        expect(valueOf(removed)).toMatchObject({ outcome })
        expect(valueOf(consented).result).toEqual({ kind: 'context_membership_denied' })
        expect(await personalConnectors(member)).toEqual([])
      })
    })

    it('waits for a conditional save of the Hosts of the team admin who removes', async () => {
      const { manager, member } = await seedManagedMember('hosts-of-admin', outcome)
      await fixture.grantHost(manager.id, 'race-kept')

      const [saved, removed] = await inOrder(
        client =>
          lockRow(client, 'user_agents', 'agent_name = $1 AND user_id = $2::uuid', [
            'race-kept',
            manager.id,
          ]),
        // With the expected list, the save locks the whole table against writers.
        () =>
          setUserAgents(manager.id, ['race-kept', 'race-added'], administrator.id, ['race-kept']),
        () => removeByTeamAdmin(manager, member)
      )

      expect(valueOf(saved)).toMatchObject({ agentNames: ['race-kept', 'race-added'] })
      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
    })

    it('finishes before a decision on a request to the member', async () => {
      const member = await fixture.seedMember('decision', outcome, await seedTeams())
      await testPool.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, communication_channel_ref, verified_at)
         VALUES ($1::uuid, 'telegram', $2, 'race-channel', NOW())`,
        [member.id, `tg-${member.id}`]
      )

      const [removed, decided] = await inOrder(
        client =>
          lockRow(client, 'workflow_approval_medium_accounts', 'user_id = $1::uuid', [member.id]),
        () => removeByAdministrator(member.id),
        // The row locks of an approval decision, in its order: the request, then
        // the person whose authority it validates.
        () =>
          withTransaction(async db => {
            await db.query(
              `SELECT id FROM workflow_approval_requests WHERE id = $1::uuid FOR UPDATE`,
              [member.approvals.pending]
            )
            await db.query(`SELECT id FROM users WHERE id = $1::uuid FOR SHARE`, [member.id])
          })
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      valueOf(decided)
      await expectRemoved(member, outcome)
      expect(await recordDecision(member.approvals.pending, 'deny', { userId: member.id })).toEqual(
        { ok: false, error: 'not_pending' }
      )
    })

    const redeem = (member: MemberWithAccess) =>
      redeemDesktopSignInCode({
        ...member.desktopCode,
        provider: {
          memberAuthenticationActivated: true,
          registrationId: DESKTOP_REGISTRATION_ID,
          configurationGeneration: DESKTOP_CONFIGURATION_GENERATION,
        } as Parameters<typeof redeemDesktopSignInCode>[0]['provider'],
        contract: 'v2',
        sessionPolicy: SESSION_POLICY,
      })

    it('ends a sign-in code before a redeem that starts during the removal', async () => {
      const member = await fixture.seedMember('redeem-late', outcome, await seedTeams())

      const [removed, redeemed] = await inOrder(
        holdGfsGrant(member),
        () => removeByAdministrator(member.id),
        () => redeem(member)
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      expect(valueOf(redeemed)).toEqual({ status: 'invalid_code', verifierMismatch: false })
      await expectRemoved(member, outcome)
    })

    it('ends the code of a sign-in that is first and deletes old codes', async () => {
      const member = await fixture.seedMember('mint-first', outcome, await seedTeams())
      const old = await fixture.mintExpiredDesktopCode(member.id, '2 days')
      const codes = async (client: PoolClient) =>
        (
          await client.query<{ code_hash: string }>(
            `SELECT code_hash FROM oidc_desktop_sign_in_codes WHERE user_id = $1::uuid`,
            [member.id]
          )
        ).rows.map(row => row.code_hash)
      let signIn!: PoolClient

      // The order of a sign-in: the person first, then the clean-up and the code.
      const removed = await whileWaiting(
        client => {
          signIn = client
          return lockRow(client, 'users', 'id = $1::uuid', [member.id])
        },
        () => removeByAdministrator(member.id),
        async () => {
          expect(await codes(signIn)).toContain(old)
          const { code } = await mintDesktopSignInCode(signIn, {
            userId: member.id,
            teamId: null,
            codeChallenge: s256Challenge('race-verifier'),
            registrationId: DESKTOP_REGISTRATION_ID,
            configurationGeneration: DESKTOP_CONFIGURATION_GENERATION,
          })
          expect(await codes(signIn)).toContain(hashDesktopSignInCode(code))
          expect(await codes(signIn)).not.toContain(old)
        }
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
    })

    it('waits for a redeem whose code expired after the redeem took it', async () => {
      const member = await fixture.seedMember('redeem-expired', outcome, await seedTeams())
      const code = await fixture.mintExpiredDesktopCode(member.id, '1 minute')
      let redeeming!: PoolClient

      // The row locks of a redeem, in its order: the code, then the person.
      const removed = await whileWaiting(
        async client => {
          redeeming = client
          const taken = await client.query(
            `DELETE FROM oidc_desktop_sign_in_codes WHERE code_hash = $1`,
            [code]
          )
          expect(taken.rowCount).toBe(1)
        },
        () => removeByAdministrator(member.id),
        () => lockRow(redeeming, 'users', 'id = $1::uuid', [member.id])
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
    })

    it('ends the session of a redeem that was first', async () => {
      const member = await fixture.seedMember('redeem-first', outcome, await seedTeams())

      const [redeemed, removed] = await inOrder(
        client => lockRow(client, 'users', 'id = $1::uuid', [member.id]),
        () => redeem(member),
        () => removeByAdministrator(member.id)
      )

      expect(valueOf(redeemed)).toMatchObject({ status: 'signed_in' })
      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
      expect((await fixture.snapshot(member)).sessions).toHaveLength(outcome === 'retired' ? 2 : 0)
    })

    it('ends the membership of an invitation that is accepted first', async () => {
      const teams = await seedTeams()
      const member = await fixture.seedMember('accept-first', outcome, teams)

      const [accepted, removed] = await inOrder(
        client => lockRow(client, 'invitations', 'id = $1::uuid', [member.invitations.pending]),
        () => acceptInvitationById([], member.email, member.invitations.pending),
        () => removeByAdministrator(member.id)
      )

      expect(valueOf(accepted)).toMatchObject({ data: { userId: member.id } })
      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
      // Proof that the acceptance gave the membership which the removal ended.
      expect((await fixture.snapshot(member)).events.map(event => event.target_ref)).toContain(
        `team_membership:${teams.left}:role:member`
      )
    })

    it('refuses an invitation whose acceptance starts during the removal', async () => {
      const member = await fixture.seedMember('accept-late', outcome, await seedTeams())

      const [removed, accepted] = await inOrder(
        holdGfsGrant(member),
        () => removeByAdministrator(member.id),
        () => acceptInvitationById([], member.email, member.invitations.pending)
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      expect(valueOf(accepted)).toHaveProperty('error')
      await expectRemoved(member, outcome)
      const accounts = await testPool.query(`SELECT id FROM users WHERE lower(email) = lower($1)`, [
        member.email,
      ])
      expect(accounts.rowCount).toBe(outcome === 'retired' ? 1 : 0)
    })

    it('sends no password setup after a removal that is first', async () => {
      // An OIDC link refuses the resend itself, so the retired row is made without one.
      const { user } = await seedWithoutPassword('setup-late', 'deleted')
      const remove = () =>
        retireDesktopUser(
          { kind: 'control_admin', controlAdminId: administrator.id },
          user.id,
          'member removed',
          `race-${randomUUID()}`,
          null,
          { retainWithoutLinkHistory: outcome === 'retired' }
        )
      await fixture.grantGfs('gfs_grants', user.id, ['read'])

      const [removed, resent] = await inOrder(holdGfsGrant(user), remove, () =>
        createPasswordSetupInvitationForUser(user.id)
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      expect(valueOf(resent)).toEqual({ error: 'not_found' })
      expect((await fixture.snapshot(user)).invitations).toMatchObject([
        { status: outcome === 'retired' ? 'accepted' : 'revoked' },
      ])
    })

    it('waits for the deletion of a team the member has rows of', async () => {
      const teams = await seedTeams()
      const member = await fixture.seedMember('team-gone', outcome, teams)
      // Several invitations to the team, and a later row that stops the deletion
      // after it deleted the member's own.
      for (let index = 0; index < 5; index += 1) {
        await fixture.invite(member.email, { purpose: 'member_invitation', teamId: teams.left })
      }
      const last = await fixture.seedUser('team-gone-last', outcome)
      await fixture.addMembership(teams.left, last.id, 'member', 'deleted')

      const [deleted, removed] = await inOrder(
        client =>
          lockRow(client, 'team_members', 'team_id = $1::uuid AND user_id = $2::uuid', [
            teams.left,
            last.id,
          ]),
        () => adminDeleteTeam(teams.left),
        () => removeByAdministrator(member.id)
      )

      expect(valueOf(deleted)).toEqual({ ok: true, id: teams.left })
      expect(valueOf(removed)).toMatchObject({ outcome })
      await expectRemoved(member, outcome)
    })

    it('lets a team be deleted after the removal of its last member', async () => {
      const teams = await seedTeams()
      const member = await fixture.seedMember('team-late', outcome, teams)

      const [removed, deleted] = await inOrder(
        holdGfsGrant(member),
        () => removeByAdministrator(member.id),
        () => adminDeleteTeam(teams.member)
      )

      expect(valueOf(removed)).toMatchObject({ outcome })
      expect(valueOf(deleted)).toEqual({ ok: true, id: teams.member })
      await expectRemoved(member, outcome)
    })

    it('ends the access once when two administrators remove the member at once', async () => {
      const member = await fixture.seedMember('twice', outcome, await seedTeams())

      const [first, second] = await inOrder(
        holdGfsGrant(member),
        () => removeByAdministrator(member.id),
        () => removeByAdministrator(member.id)
      )

      expect(valueOf(first)).toMatchObject({ outcome, replayed: false })
      expect(second).toMatchObject({
        status: 'rejected',
        reason: { code: outcome === 'retired' ? 'retirement_conflict' : 'not_found' },
      })
      await expectRemoved(member, outcome)
      const rows = await fixture.snapshot(member)
      expect(rows.events).toHaveLength(8)
      expect(rows.gfsAudit).toHaveLength(2)
      expect(rows.removals).toHaveLength(1)
    })

    it('answers the second of two equal requests as a replay', async () => {
      const member = await fixture.seedMember('twice-same', outcome, await seedTeams())
      const key = `race-same-${member.id}`

      const [first, second] = await inOrder(
        holdGfsGrant(member),
        () => removeByAdministrator(member.id, key),
        () => removeByAdministrator(member.id, key)
      )

      expect(valueOf(first)).toMatchObject({ outcome, replayed: false })
      expect(valueOf(second)).toEqual({ ...valueOf(first), replayed: true })
      expect((await fixture.snapshot(member)).events).toHaveLength(8)
    })

    it('lets two members who share recipes be removed at once', async () => {
      const teams = await seedTeams()
      const first = await fixture.seedMember('pair-a', outcome, teams)
      const second = await fixture.seedMember('pair-b', outcome, teams)
      for (const table of ['user_agents', 'user_workflow_triggers']) {
        await testPool.query(`DELETE FROM ${table} WHERE user_id = ANY($1::uuid[])`, [
          [first.id, second.id],
        ])
      }
      // The two members hold the same recipes in opposite row orders. A lock on
      // the recipe in the middle stops the first removal between the other two.
      const names = Array.from({ length: 3 }, () => `race-pair-${randomUUID()}`)
      const { rows } = await testPool.query<{ name: string }>(
        `SELECT name FROM unnest($1::text[], $2::text[]) AS recipe(name, key)
          ORDER BY hashtext(key)`,
        [names, names.map(name => workflowUserGrantsLockKey(RECIPE_NAMESPACE, name))]
      )
      const [low, middle, high] = rows.map(row => row.name)
      for (const name of [low, middle, high]) await fixture.grantWorkflow(first.id, name)
      for (const name of [high, low]) await fixture.grantWorkflow(second.id, name)

      const settled = await inOrder(
        client =>
          client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [
            workflowUserGrantsLockKey(RECIPE_NAMESPACE, middle),
          ]),
        () => removeInRowOrder(first.id),
        () => removeInRowOrder(second.id)
      )

      expect(settled.map(valueOf)).toEqual([
        expect.objectContaining({ id: first.id, outcome }),
        expect.objectContaining({ id: second.id, outcome }),
      ])
      await expectRemoved(first, outcome)
      await expectRemoved(second, outcome)
    })
  })
})
