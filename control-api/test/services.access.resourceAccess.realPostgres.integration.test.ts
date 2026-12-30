/**
 * The live check of a session and of the access to a resource, against a real
 * Postgres: the session against the logical checkpoint that action authority
 * uses and against the rule written out here; the access against the reference
 * models of Hosts and recipes.
 *
 * Sessions are created, renewed and revoked by the production service. Only the
 * expiries are written by hand: the service sets them weeks away, and the exact
 * instant of the boundary cannot be waited for. Each state is written in a
 * transaction that is always rolled back; NOW() is its start, so every statement
 * of a case reads the same clock.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/services.access.resourceAccess.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { AccessExecutionBudget } from '../src/services/access/accessExecutionBudget.js'
import { loadPrincipalAuthoritySnapshot } from '../src/services/access/principalAuthoritySnapshot.js'
import {
  type AccessResource,
  checkLiveResourceAccess,
  isResourceAccessAllowed,
} from '../src/services/access/resourceAccess.js'
import {
  createUserSession,
  renewUserSession,
  revokeUserSession,
} from '../src/services/auth/userSessionService.js'
import { verifyUserSessionV2Token } from '../src/utils/auth/userSessionV2Token.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  HOSTS,
  type HostAccessState,
  UNKNOWN_USER,
  hostAccessStateArb,
  referenceHostAccess,
} from './fixtures/hostAccessModel.js'
import {
  RECIPES,
  type WorkflowAccessState,
  referenceWorkflowAccess,
  workflowAccessStateArb,
} from './fixtures/workflowAccessModel.js'
import { writeHostAccessState, writeWorkflowAccessState } from './helpers/hostAccessRows.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

interface SessionState {
  /** False when the credential names a session that was never stored. */
  stored: boolean
  renewed: boolean
  revoked: boolean
  /** Of the credential. The stored one is 1, and 2 once revoked. */
  sv: number
  idleUs: number
  absoluteExtraUs: number
}

type Granted =
  | { kind: 'host'; state: HostAccessState; resource: AccessResource }
  | { kind: 'recipe'; state: WorkflowAccessState; resource: AccessResource }

interface Case {
  granted: Granted
  session: SessionState
  /** The user the credential names; the session belongs to the first one. */
  subject: 'owner' | 'other' | 'unknown'
}

const HOUR_US = 3_600_000_000
const sessionArb: fc.Arbitrary<SessionState> = fc.record({
  stored: fc.constantFrom(true, true, true, true, true, false),
  renewed: fc.boolean(),
  revoked: fc.constantFrom(false, false, false, true),
  sv: fc.constantFrom(1, 1, 1, 2),
  idleUs: fc.constantFrom(HOUR_US, HOUR_US, HOUR_US, 1, 0, -1, -HOUR_US),
  // A CHECK of the table keeps the idle expiry at or before the absolute one.
  absoluteExtraUs: fc.constantFrom(0, 1, HOUR_US),
})
const grantedArb: fc.Arbitrary<Granted> = fc.oneof(
  fc.record({
    kind: fc.constant('host' as const),
    state: hostAccessStateArb,
    resource: fc.constantFrom(...HOSTS).map(ref => ({ kind: 'host' as const, ref })),
  }),
  fc.record({
    kind: fc.constant('recipe' as const),
    state: workflowAccessStateArb,
    // Two of them are never reached, whatever is granted.
    resource: fc
      .constantFrom(RECIPES[0], RECIPES[0], RECIPES[1], RECIPES[2], RECIPES[3])
      .map(recipe => ({ kind: 'recipe' as const, ...recipe })),
  })
)
// The signer of session tokens takes no uuid of a version above 5.
const canHoldASession = ({ state }: Granted) => /^.{14}[1-5]/.test(state.users[0]!.id)
const caseArb: fc.Arbitrary<Case> = fc.record({
  granted: grantedArb.filter(canHoldASession),
  session: sessionArb,
  subject: fc.constantFrom('owner', 'owner', 'owner', 'owner', 'other', 'unknown'),
})

const RUNS = 700

/** Each breaks the statement in one way that some generated state must show. */
const MUTANTS: Record<string, (sql: string) => string> = {
  'ignores the session version': sql =>
    sql.replace(/s\.session_version = (\$\d+)/, '$1::int IS NOT NULL'),
  'ignores the revocation': sql => sql.replace('AND s.revoked_at IS NULL', ''),
  'takes the instant of expiry as live': sql =>
    sql.replace('s.idle_expires_at > NOW()', 's.idle_expires_at >= NOW()'),
  'takes the session of another user': sql => sql.replace('ON owner.id = s.user_id', 'ON TRUE'),
  'takes the session of a retired user': sql => sql.replace("AND u.lifecycle_state = 'active'", ''),
  'hides the access when there is no session': sql =>
    sql.replace(
      ') access) AS access',
      `) access JOIN external_user_sessions held
          ON held.sid = ${/s\.sid = (\$\d+)/.exec(sql)?.[1]}::uuid) AS access`
    ),
  'gives access to a retired user': sql => {
    const at = sql.lastIndexOf("AND u.lifecycle_state = 'active'")
    return sql.slice(0, at) + sql.slice(at).replace("AND u.lifecycle_state = 'active'", '')
  },
  'counts a membership that ended': sql => sql.replace("AND tm.status = 'active'", ''),
  'orders the teams by id': sql =>
    sql.replaceAll('ORDER BY granted.joined_at, granted.team_id', 'ORDER BY granted.team_id'),
}

describeRealPostgres('Live check of a session and a resource (real Postgres)', () => {
  const database = `control_api_resource_access_${randomUUID().replace(/-/g, '')}`
  let adminPool: Pool
  let dbPool: Pool
  let operator: string

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin({ query: (text, values) => dbPool.query(text, values) })
  })

  afterAll(async () => {
    try {
      if (dbPool) await endPoolAndWaitForClients(dbPool)
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  /** Stores the session of `userId` in the given state, and gives its id. */
  async function writeSession(db: DbClient, userId: string, state: SessionState) {
    if (!state.stored) return randomUUID()
    const email = `${userId}@example.test`
    const issued = await createUserSession(
      { userId, email, authenticationMethods: ['pwd'] },
      { db }
    )
    const { sid } = issued.identity
    if (state.renewed) {
      const renewal = await renewUserSession(verifyUserSessionV2Token(issued.token)!, { db })
      // The service renews no session of a retired user.
      if ('token' in renewal) expect(renewal.identity.sid).toBe(sid)
    }
    if (state.revoked) expect(await revokeUserSession(userId, sid, 'user_revoked', db)).toBe(true)
    await db.query(
      `UPDATE external_user_sessions
          SET idle_expires_at = NOW() + $2::bigint * INTERVAL '1 microsecond',
              absolute_expires_at = NOW() + $3::bigint * INTERVAL '1 microsecond'
        WHERE sid = $1`,
      [sid, state.idleUs, state.idleUs + state.absoluteExtraUs]
    )
    return sid
  }

  async function evaluate(c: Case, mutate: (sql: string) => string = sql => sql) {
    const client = await dbPool.connect()
    try {
      await client.query('BEGIN')
      // The primary keys start with team_id: an index scan would return ties in
      // the expected order even if the query did not ask for it.
      await client.query(
        'SET LOCAL enable_indexscan = off; SET LOCAL enable_indexonlyscan = off; SET LOCAL enable_bitmapscan = off'
      )
      const db: DbClient = { query: (text, values) => client.query(text, values) }
      const { granted, session } = c
      if (granted.kind === 'host') await writeHostAccessState(db, granted.state, operator)
      else await writeWorkflowAccessState(db, granted.state, operator)
      const [owner, other] = granted.state.users
      const sid = await writeSession(db, owner!.id, session)
      const sub = { owner: owner!.id, other: other!.id, unknown: UNKNOWN_USER }[c.subject]

      // From here on a write fails.
      await client.query('SET LOCAL transaction_read_only = on')
      const statements: string[] = []
      const checked = await checkLiveResourceAccess(
        {
          query: (text, values) => {
            statements.push(text)
            return client.query(mutate(text), values)
          },
        },
        { sub, sid, sv: session.sv },
        granted.resource
      )
      const budget = AccessExecutionBudget.create('action')
      const checkpoint = await loadPrincipalAuthoritySnapshot({
        db,
        budget,
        session: {
          contract: 'v2',
          authorityMode: 'logical_session_checkpoint',
          userId: sub,
          sid,
          sessionVersion: session.sv,
        },
      })
      budget.close()
      const allowed = await isResourceAccessAllowed(db, sub, granted.resource)

      const { resource } = granted
      const access =
        granted.kind === 'host'
          ? referenceHostAccess(granted.state, sub, (resource as { ref: string }).ref)
          : referenceWorkflowAccess(granted.state, sub, {
              namespace: (resource as { namespace: string }).namespace,
              name: (resource as { name: string }).name,
            })
      return {
        checked,
        statements: statements.length,
        expected: {
          sessionLive:
            c.subject === 'owner' &&
            owner!.lifecycle === 'active' &&
            session.stored &&
            !session.revoked &&
            session.sv === 1 &&
            session.idleUs > 0,
          access,
        },
        checkpointLive: checkpoint?.sessionLive === true,
        allowed,
      }
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  it('agrees with the checkpoint, the session rule and the access models, in one statement', async () => {
    const seen: Record<string, number> = {}
    const count = (key: string) => (seen[key] = (seen[key] ?? 0) + 1)
    await fc.assert(
      fc.asyncProperty(caseArb, async c => {
        const { checked, expected, checkpointLive, statements, allowed } = await evaluate(c)
        expect(checked).toEqual(expected)
        expect(checkpointLive).toBe(expected.sessionLive)
        expect(statements).toBe(1)
        const reached = expected.access.direct || expected.access.teams.length > 0
        expect(allowed).toBe(reached)
        count(`${c.granted.kind}, live=${checked.sessionLive}, reached=${reached}`)
      }),
      { numRuns: RUNS }
    )
    for (const kind of ['host', 'recipe']) {
      for (const live of [true, false]) {
        for (const reached of [true, false]) {
          expect(seen, `no case of ${kind}`).toHaveProperty([
            `${kind}, live=${live}, reached=${reached}`,
          ])
        }
      }
    }
  }, 240_000)

  it.each(Object.entries(MUTANTS))(
    'the comparison rejects a statement that %s',
    async (_, mutate) => {
      let changed = false
      const details = await fc.check(
        fc.asyncProperty(caseArb, async c => {
          const { checked, expected } = await evaluate(c, sql => {
            const mutated = mutate(sql)
            changed ||= mutated !== sql
            return mutated
          })
          expect(checked).toEqual(expected)
        }),
        { numRuns: 3 * RUNS, endOnFailure: true }
      )
      expect(changed).toBe(true)
      expect(details.failed).toBe(true)
      // The comparison, not a statement that no longer runs.
      expect((details.errorInstance as Error).name).toBe('AssertionError')
    },
    240_000
  )

  it('keeps a credential of before a renewal live, and refuses what is not a uuid', async () => {
    const state: SessionState = {
      stored: true,
      renewed: true,
      revoked: false,
      sv: 1,
      idleUs: HOUR_US,
      absoluteExtraUs: 0,
    }
    const [userId, otherId] = [randomUUID(), randomUUID()]
    const c: Case = {
      granted: {
        kind: 'host',
        state: {
          users: [
            { id: userId, lifecycle: 'active' },
            { id: otherId, lifecycle: 'active' },
          ],
          teams: [],
          memberships: [],
          userAgents: [{ userId, agentName: HOSTS[0] }],
          teamAgents: [],
        },
        resource: { kind: 'host', ref: HOSTS[0] },
      },
      session: state,
      subject: 'owner',
    }
    expect((await evaluate(c)).checked).toEqual({
      sessionLive: true,
      access: { direct: true, teams: [] },
    })
    // Postgres would take the braces for the same uuid.
    const db: DbClient = { query: (text, values) => dbPool.query(text, values) }
    for (const principal of [
      { sub: `{${userId}}`, sid: randomUUID(), sv: 1 },
      { sub: userId, sid: 'session-1', sv: 1 },
    ]) {
      expect(await checkLiveResourceAccess(db, principal, c.granted.resource)).toEqual({
        sessionLive: false,
        access: { direct: false, teams: [] },
      })
    }
  })
})
