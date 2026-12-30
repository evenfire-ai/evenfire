import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { type DbClient, initDb, withTransaction } from '../src/db.js'
import { ensureDefaultTeamAndGrants } from '../src/services/directory/adminProvisioning.js'
import {
  setAgentUsers,
  setTeamAgents,
  setUserAgents,
} from '../src/services/directory/agentAccess.js'
import { grantAgentAdditively } from '../src/services/directory/agentGrantAdditive.js'
import type { InvitationRow } from '../src/services/directory/invitationStore.js'
import { passwordLoginData } from '../src/services/directory/login.js'
import {
  acceptPendingMembershipInvitation,
  addMemberToTeam,
} from '../src/services/directory/membership.js'
import { grantOpenChannelAgentsToNewUser } from '../src/services/directory/newUserChannelGrants.js'
import { createTeamForUser } from '../src/services/directory/teams.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { resolveExternalChannelSender } from '../src/services/externalChannelIdentityService.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { admittedSender } from './helpers/admittedSender.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type TeamsGatewayFake, createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import { TEAMS_FIXTURE, slackFixtureChannel } from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// An exclusion against what happens to the member afterwards: every way to get
// the agent again, a retirement that is taken back, and a deletion. The links
// stay active, so that only the exclusion separates the two people.

const testState = vi.hoisted(() => ({ databasePool: null as unknown }))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool
        if (!target || typeof target !== 'object') {
          throw new Error('realpg_test_database_pool_not_bound')
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }
  )
  return {
    ...actual,
    pool: testPool,
    corePool: testPool,
    rateLimitPool: testPool,
    withTransaction: <T>(work: (db: DbClient) => Promise<T>) =>
      actual.withTransaction(work, testPool as unknown as Pool),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const HOST = TEAMS_FIXTURE.hostRef
const COVERED = { channelName: 'slack-covered', workspaceId: 'T0FIXTURE1' }
const ELSEWHERE = { channelName: 'slack-elsewhere', workspaceId: 'T0FIXTURE2' }
const DENIED = {
  ok: false,
  status: 403,
  error: 'communication_channel_access_denied',
  accessRefusal: 'excluded',
}

type Person = { userId: string; email: string; slackId: string }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres('an exclusion from the external channels outlives new grants', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let excluded: Person
  let other: Person
  let controlAdminId: string

  async function link(person: Person): Promise<void> {
    for (const { workspaceId } of [COVERED, ELSEWHERE]) {
      await pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'slack', $2, $3, 'code')`,
        [person.userId, workspaceId, person.slackId]
      )
    }
  }

  async function createLinkedMember(name: string, slackId: string): Promise<Person> {
    const email = `${name}@fixture.example.test`
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [email]
    )
    const person = { userId: user.rows[0]!.id, email, slackId }
    await link(person)
    return person
  }

  function message(person: Person, place: typeof COVERED) {
    return resolveExternalChannelSender(
      {
        providerUserId: person.slackId,
        providerWorkspaceId: place.workspaceId,
        providerDirectoryUserId: null,
        serviceUrl: null,
        providerChannelId: `D0${person.slackId}`,
        providerChannelType: 'im',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: TEAMS_FIXTURE.namespace,
          communicationChannelName: place.channelName,
        },
      },
      { gateway: gatewayFake.gateway },
      slackChannelMediumAdapter
    )
  }

  /** Whether the person holds the agent, themselves or through a team. */
  async function holdsAgent({ userId }: Person): Promise<boolean> {
    const held = await pool.query(
      `SELECT 1 FROM user_agents WHERE user_id = $1 AND agent_name = $2
       UNION ALL
       SELECT 1 FROM team_members tm JOIN team_agents ta ON ta.team_id = tm.team_id
        WHERE tm.user_id = $1 AND tm.status = 'active' AND ta.agent_name = $2`,
      [userId, HOST]
    )
    return (held.rowCount ?? 0) > 0
  }

  async function createTeamWithAgent(): Promise<string> {
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams (name) VALUES ($1) RETURNING id`,
      [`team-${randomUUID()}`]
    )
    await pool.query(`INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)`, [
      team.rows[0]!.id,
      HOST,
    ])
    return team.rows[0]!.id
  }

  async function invite(person: Person, status: 'pending' | 'accepted'): Promise<InvitationRow> {
    const invitation = await pool.query<InvitationRow>(
      `INSERT INTO invitations (email, role, token, status, purpose, expires_at, accepted_at)
       VALUES ($1, 'member', $2, $3, 'member_invitation', now() + INTERVAL '1 hour',
               CASE WHEN $3 = 'accepted' THEN now() END)
       RETURNING *`,
      [person.email, `fixture-${randomUUID()}`, status]
    )
    await pool.query(
      `INSERT INTO invitation_teams (invitation_id, team_id, role) VALUES ($1, $2, 'member')`,
      [invitation.rows[0]!.id, await createTeamWithAgent()]
    )
    return invitation.rows[0]!
  }

  async function excludeFromCoveredWorkspace({ userId }: Person): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_exclusions (user_id, scope_kind, provider_scope_id)
       VALUES ($1, 'slack_workspace', $2)`,
      [userId, COVERED.workspaceId]
    )
  }

  async function exclusionStates({ userId }: Person): Promise<string[]> {
    const rows = await pool.query<{ state: string }>(
      `SELECT CASE WHEN reverted_at IS NULL THEN 'active' ELSE 'reverted' END AS state
         FROM external_channel_exclusions WHERE user_id = $1`,
      [userId]
    )
    return rows.rows.map(row => row.state)
  }

  function remove(person: Person, retainWithoutLinkHistory: boolean) {
    return retireDesktopUser(
      { kind: 'control_admin', controlAdminId },
      person.userId,
      'removed by the test',
      `removal-${randomUUID()}`,
      null,
      { retainWithoutLinkHistory }
    )
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ece_grants_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    const admin = await pool.query<{ id: string }>(
      `INSERT INTO control_admin_users (username, password_hash, role, status)
       VALUES ('admin-fixture', 'unused-fixture-hash', 'admin', 'active') RETURNING id`
    )
    controlAdminId = admin.rows[0]!.id
  })

  afterAll(async () => {
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await pool.query(`DELETE FROM external_channel_identities`)
    await pool.query(`DELETE FROM workflow_approval_medium_accounts`)
    await pool.query(`DELETE FROM users`)
    excluded = await createLinkedMember('excluded', 'U0EXCLUDED')
    other = await createLinkedMember('other', 'U0OTHER')
    await excludeFromCoveredWorkspace(excluded)

    gatewayFake = createTeamsGatewayFake()
    for (const { channelName: name, workspaceId } of [COVERED, ELSEWHERE]) {
      const channel = slackFixtureChannel({ name, workspaceId })
      gatewayFake.setChannel({
        ...channel,
        spec: { ...channel.spec, access: { mode: 'workspace' } },
      })
    }
  })

  const GRANTS: Array<{ name: string; grant: (person: Person) => Promise<unknown> }> = [
    {
      name: 'the agent given to everyone',
      grant: () =>
        withTransaction(db =>
          grantAgentAdditively({
            db,
            agentName: HOST,
            contextRef: null,
            subjects: { kind: 'every_active_user' },
            operatorSub: controlAdminId,
            detailRef: null,
          })
        ),
    },
    {
      name: 'the agents of the open channels, as a new member gets them',
      grant: ({ userId }) =>
        withTransaction(db =>
          grantOpenChannelAgentsToNewUser({
            db,
            userId,
            operatorSub: controlAdminId,
            openChannelAgents: [
              { agentName: HOST, channelName: COVERED.channelName, contextRef: null },
            ],
          })
        ),
    },
    {
      name: 'the agents set on the member',
      grant: ({ userId }) => setUserAgents(userId, [HOST], controlAdminId),
    },
    {
      name: 'the members set on the agent',
      grant: () => setAgentUsers(HOST, [excluded.userId, other.userId], controlAdminId),
    },
    {
      name: 'the default team and grants of an administrator',
      grant: ({ userId, email }) =>
        withTransaction(db => ensureDefaultTeamAndGrants(db, userId, email, [HOST], [])),
    },
    {
      name: 'a team that has the agent',
      grant: async ({ userId }) =>
        addMemberToTeam(await createTeamWithAgent(), userId, controlAdminId),
    },
    {
      name: 'the agent given to a team the member created',
      grant: async ({ userId }) => {
        const team = await createTeamForUser(userId, `team-${randomUUID()}`)
        await setTeamAgents(team.id, [HOST], controlAdminId)
      },
    },
    {
      name: 'an accepted invitation to a team',
      grant: async person => {
        const invitation = await invite(person, 'pending')
        await withTransaction(db =>
          acceptPendingMembershipInvitation(db, invitation, person.userId)
        )
      },
    },
    {
      name: 'a password sign-in that restores the teams of an invitation',
      grant: async person => {
        const password = randomUUID()
        await pool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [
          person.userId,
          await bcrypt.hash(password, 12),
        ])
        await invite(person, 'accepted')
        // One password check at a time is allowed; the two people sign in back to back.
        await pool.query(`DELETE FROM password_verification_pace`)
        await passwordLoginData({ email: person.email, password })
      },
    },
  ]

  it.each(GRANTS)('$name gives nothing in the excluded workspace', async ({ grant }) => {
    for (const [person, accessRefusal] of [
      [excluded, 'excluded'],
      [other, 'agent_missing'],
    ] as const) {
      expect(await holdsAgent(person)).toBe(false)
      await expect(message(person, COVERED)).resolves.toEqual({ ...DENIED, accessRefusal })
    }

    await grant(excluded)
    await grant(other)

    expect(await holdsAgent(excluded)).toBe(true)
    await expect(message(excluded, COVERED)).resolves.toEqual(DENIED)
    await expect(message(excluded, ELSEWHERE)).resolves.toEqual(
      admittedSender(excluded.userId, ELSEWHERE.channelName)
    )
    await expect(message(other, COVERED)).resolves.toEqual(
      admittedSender(other.userId, COVERED.channelName)
    )
    expect(await exclusionStates(excluded)).toEqual(['active'])
  })

  it('a retired member who is active again is still excluded', async () => {
    for (const person of [excluded, other]) {
      await expect(remove(person, true)).resolves.toMatchObject({ outcome: 'retired' })
      expect(await exclusionStates(person)).toEqual(person === excluded ? ['active'] : [])

      // The row is set back by hand, and the person gets a link and the agent again.
      await pool.query(
        `UPDATE users
            SET lifecycle_state = 'active', retired_at = NULL, retirement_reason = NULL,
                retired_by_type = NULL, retired_by_control_admin_id = NULL,
                retired_by_desktop_user_id = NULL, retirement_request_id = NULL,
                retirement_operation_id = NULL
          WHERE id = $1`,
        [person.userId]
      )
      await pool.query(`DELETE FROM external_channel_identities WHERE user_id = $1`, [
        person.userId,
      ])
      await link(person)
      await setUserAgents(person.userId, [HOST], controlAdminId)
    }

    await expect(message(excluded, COVERED)).resolves.toEqual(DENIED)
    await expect(message(excluded, ELSEWHERE)).resolves.toEqual(
      admittedSender(excluded.userId, ELSEWHERE.channelName)
    )
    await expect(message(other, COVERED)).resolves.toEqual(
      admittedSender(other.userId, COVERED.channelName)
    )
  })

  it('a deleted member takes the exclusion along, and the account serves its next owner', async () => {
    expect(await exclusionStates(excluded)).toEqual(['active'])
    await expect(remove(excluded, false)).resolves.toMatchObject({ outcome: 'deleted' })
    expect(await exclusionStates(excluded)).toEqual([])

    // The removal ended the links of this account, so a new member can link it.
    const next = await createLinkedMember('next', excluded.slackId)
    await setUserAgents(next.userId, [HOST], controlAdminId)
    await expect(message(next, COVERED)).resolves.toEqual(
      admittedSender(next.userId, COVERED.channelName)
    )
  })
})
