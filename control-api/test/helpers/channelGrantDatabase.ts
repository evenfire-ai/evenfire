import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { waitForDatabaseConnectionsToClose } from '../realPostgresCleanup.ts'
import { endPoolAndWaitForClients } from './realPostgresTeardown.js'

type Db = typeof import('../../src/db.js')
type StatementHook = {
  matches: RegExp
  moment: 'before' | 'after'
  run: () => void | Promise<void>
}

/**
 * A real PostgreSQL database for the routes that write a channel with its
 * grants. This module imports no value from `src/db.js`, so a suite can use it
 * inside `vi.mock('../src/db.js')`.
 */
let actualDb: Db | null = null
let pool: Pool | null = null
let idleTimeoutMs: number | null = null
let hooks: StatementHook[] = []
const statements: string[] = []
const instrumented = new WeakSet<PoolClient>()

function currentPool(): Pool {
  if (!pool) throw new Error('the test database is not open')
  return pool
}

/** Records each statement of a client and runs the hook that waits for it. */
async function connect(): Promise<PoolClient> {
  const client = await currentPool().connect()
  if (instrumented.has(client)) return client
  instrumented.add(client)
  const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>
  const runHook = async (text: string, moment: StatementHook['moment']) => {
    const index = hooks.findIndex(hook => hook.moment === moment && hook.matches.test(text))
    if (index >= 0) await hooks.splice(index, 1)[0]!.run()
  }
  const instrumentedQuery = async (text: string, values?: unknown[], callback?: unknown) => {
    // `pool.query` passes a callback: it is the test reading or seeding.
    if (callback) return query(text, values, callback)
    statements.push(text)
    await runHook(text, 'before')
    const result = await query(text, values)
    await runHook(text, 'after')
    return result
  }
  Object.assign(client, { query: instrumentedQuery })
  return client
}

/** `src/db.js` with its pool, its transactions and its idle bound on the test database. */
export function onTestDatabase(actual: Db): Db {
  actualDb = actual
  return {
    ...actual,
    pool: {
      query: (text: string, values?: unknown[]) => currentPool().query(text, values),
      connect,
    } as unknown as Db['pool'],
    withTransaction: ((work, _pool, options) =>
      actual.withTransaction(
        work,
        { connect } as unknown as Pool,
        options
      )) as Db['withTransaction'],
    boundCarrierTransactionIdleTimeout: db =>
      idleTimeoutMs === null
        ? actual.boundCarrierTransactionIdleTimeout(db)
        : actual.boundCarrierTransactionIdleTimeout(db, idleTimeoutMs),
  }
}

export const channelGrantDatabase = {
  name: '',
  adminPool: null as Pool | null,

  async open(adminUrl: string): Promise<void> {
    this.name = `channel_grants_${randomBytes(6).toString('hex')}`
    this.adminPool = new Pool({ connectionString: adminUrl })
    await this.adminPool.query(`CREATE DATABASE "${this.name}"`)
    const url = new URL(adminUrl)
    url.pathname = `/${this.name}`
    pool = new Pool({ connectionString: url.toString() })
    // A connection that a test ends on purpose reports it here as well.
    pool.on('error', () => undefined)
    await actualDb!.initDb({ connect: () => currentPool().connect() })
  },

  async close(): Promise<void> {
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      if (!this.adminPool || !this.name) return
      await waitForDatabaseConnectionsToClose(this.adminPool, this.name)
      await this.adminPool.query(`DROP DATABASE IF EXISTS "${this.name}"`)
    } finally {
      await this.adminPool?.end()
    }
  },

  /** Empties the people, the teams and their grants, and forgets every hook. */
  async reset(): Promise<void> {
    hooks = []
    statements.length = 0
    idleTimeoutMs = null
    await currentPool().query('TRUNCATE users, teams CASCADE')
  },

  /** Every statement of the connections that the code under test used. */
  statements,

  /** Runs once, just before or just after a statement; throwing makes it fail. */
  on(moment: StatementHook['moment'], matches: RegExp, run: StatementHook['run']): void {
    hooks.push({ moment, matches, run })
  },
  pendingHooks: () => hooks.map(hook => `${hook.moment} ${hook.matches}`),

  setIdleTimeout(ms: number): void {
    idleTimeoutMs = ms
  },

  async addUsers(count: number): Promise<string[]> {
    const ids = Array.from({ length: count }, () => randomUUID()).sort()
    await currentPool().query(
      `INSERT INTO users (id, email, name)
       SELECT id, id || '@example.test', 'member' FROM unnest($1::uuid[]) AS id`,
      [ids]
    )
    return ids
  },

  async addTeam(): Promise<string> {
    const id = randomUUID()
    await currentPool().query(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [id, `team-${id}`])
    return id
  },

  async retireUser(userId: string, retiredBy: string): Promise<void> {
    const operation = await currentPool().query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('platform_user', $1, $2, repeat('a', 64), repeat('b', 64), 'left the company')
       RETURNING id`,
      [retiredBy, userId]
    )
    await currentPool().query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(),
              retirement_reason = 'left the company', retired_by_type = 'platform_user',
              retired_by_desktop_user_id = $2, retirement_operation_id = $3
        WHERE id = $1`,
      [userId, retiredBy, operation.rows[0]!.id]
    )
  },

  /** A grant that existed before the test, with an old date. */
  async addGrant(
    table: 'user_agents' | 'user_contexts' | 'team_agents',
    subject: string,
    item: string
  ) {
    const [subjectColumn, itemColumn] = {
      user_agents: ['user_id', 'agent_name'],
      user_contexts: ['user_id', 'context_id'],
      team_agents: ['team_id', 'agent_name'],
    }[table]!
    await currentPool().query(
      `INSERT INTO ${table}(${subjectColumn}, ${itemColumn}, created_at)
       VALUES ($1, $2, '2020-01-01T00:00:00Z')`,
      [subject, item]
    )
  },

  async revokeAgent(userId: string, agentName: string): Promise<void> {
    await currentPool().query(`DELETE FROM user_agents WHERE user_id = $1 AND agent_name = $2`, [
      userId,
      agentName,
    ])
  },

  /** The subjects of every grant of an agent or a Context, in id order. */
  async holders(
    table: 'user_agents' | 'user_contexts' | 'team_agents' | 'team_contexts',
    item: string
  ): Promise<string[]> {
    const subjectColumn = table.startsWith('user') ? 'user_id' : 'team_id'
    const itemColumn = table.endsWith('agents') ? 'agent_name' : 'context_id'
    const result = await currentPool().query<{ id: string }>(
      `SELECT ${subjectColumn}::text AS id FROM ${table} WHERE ${itemColumn} = $1 ORDER BY 1`,
      [item]
    )
    return result.rows.map(row => row.id)
  },

  async grantDate(userId: string, agentName: string): Promise<string | undefined> {
    const result = await currentPool().query<{ created_at: Date }>(
      `SELECT created_at FROM user_agents WHERE user_id = $1 AND agent_name = $2`,
      [userId, agentName]
    )
    return result.rows[0]?.created_at.toISOString()
  },

  /** The subjects with a grant event of `agent:<name>` or `context:<name>`, in id order. */
  async grantEvents(targetRef: string, operatorSub: string): Promise<string[]> {
    const result = await currentPool().query<{ subject: string }>(
      `SELECT coalesce(target_user_id::text, team_id) AS subject
         FROM administrative_events
        WHERE target_ref = $1 AND action = 'permission_grant' AND operator_sub = $2
     ORDER BY 1`,
      [targetRef, operatorSub]
    )
    return result.rows.map(row => row.subject)
  },
}
