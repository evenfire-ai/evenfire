import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { endPoolAndWaitForClients } from './realPostgresTeardown.js'

type Db = typeof import('../../src/db.js')
type Moment = 'before' | 'after'
type StatementHook = { moment: Moment; matches: RegExp; run: () => void | Promise<void> }

export type RefusedMessageRow = {
  channel_uid: string
  medium: string
  conversation_id: string
  message_id: string
  provider_scope_id: string
  provider_account_id: string
  reason: string
  message_text: string
  refused_at: Date
}

export const INSERT_REFUSED_MESSAGE = /INSERT INTO external_channel_refused_messages/
export const DELETE_REFUSED_MESSAGES = /DELETE FROM external_channel_refused_messages/

let pool: Pool | null = null
let hooks: StatementHook[] = []
let gate: ((text: string) => Promise<void>) | null = null
const statements: string[] = []

function currentPool(): Pool {
  if (!pool) throw new Error('the suite has not opened its database')
  return pool
}

async function runHook(text: string, moment: Moment): Promise<void> {
  const index = hooks.findIndex(hook => hook.moment === moment && hook.matches.test(text))
  if (index >= 0) await hooks.splice(index, 1)[0]!.run()
}

/** `pool.query` of the code under test: recorded, and with the hooks of the test. */
async function query(text: string, values?: unknown[]): Promise<unknown> {
  statements.push(text)
  await gate?.(text)
  await runHook(text, 'before')
  const result = await currentPool().query(text, values)
  await runHook(text, 'after')
  return result
}

/**
 * `src/db.js` with every pool on the database of the suite. This module imports
 * no value from `src/db.js`, so a suite can use it inside `vi.mock`.
 */
export function onRefusedMessagesDatabase(actual: Db): Db {
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === 'query') return query
        const target = currentPool()
        const value = Reflect.get(target, property, target) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    }
  ) as Db['pool']
  return {
    ...actual,
    pool: testPool,
    corePool: testPool,
    rateLimitPool: testPool,
    withTransaction: ((work, _pool, options) =>
      actual.withTransaction(work, testPool, options)) as Db['withTransaction'],
  }
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

/** A database of its own for one suite, with the schema of `initDb`. */
export async function openRefusedMessagesDatabase(adminUrl: string, initDb: Db['initDb']) {
  const database = `refused_${randomBytes(6).toString('hex')}`
  const adminPool = new Pool({ connectionString: adminUrl })
  await adminPool.query(`CREATE DATABASE "${database}"`)
  const suitePool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
  pool = suitePool
  await initDb({ connect: () => suitePool.connect() })

  return {
    pool: suitePool,
    /** Every statement the code under test sent through `pool.query`. */
    statements,
    /** Runs once, just before or just after a statement; throwing makes it fail. */
    on(moment: Moment, matches: RegExp, run: StatementHook['run']): void {
      hooks.push({ moment, matches, run })
    },
    /** Every statement waits for `run` before it is sent; `null` removes it. */
    setGate(run: typeof gate): void {
      gate = run
    },
    /** Hooks that no statement has reached yet. */
    pendingHooks: () => hooks.map(hook => `${hook.moment} ${hook.matches}`),

    async reset(): Promise<void> {
      hooks = []
      gate = null
      statements.length = 0
      await suitePool.query(
        `TRUNCATE external_channel_refused_messages, external_channel_identities,
                  external_channel_unmatched_senders, external_channel_lookup_pauses,
                  workflow_approval_medium_accounts, rate_limit_buckets, teams, users CASCADE`
      )
    },

    async rows(channelUid?: string): Promise<RefusedMessageRow[]> {
      const result = await suitePool.query<RefusedMessageRow>(
        `SELECT * FROM external_channel_refused_messages
          WHERE $1::text IS NULL OR channel_uid = $1
          ORDER BY refused_at, channel_uid, medium, conversation_id, message_id`,
        [channelUid ?? null]
      )
      return result.rows
    },

    /** Rows that were refused before the test, all at `at` (SQL). */
    async seedRows(row: {
      uid: string
      count: number
      medium?: string
      reason?: string
      at?: string
      prefix?: string
      conversation?: string
      account?: string
      scope?: string
    }): Promise<void> {
      await suitePool.query(
        `INSERT INTO external_channel_refused_messages
           (channel_uid, medium, conversation_id, message_id, provider_scope_id,
            provider_account_id, reason, message_text, refused_at)
         SELECT $1, $2, $3, $4 || n, $5, $6, $7, 'earlier message ' || n, ${row.at ?? 'now()'}
           FROM generate_series(1, $8::int) AS n`,
        [
          row.uid,
          row.medium ?? 'slack',
          row.conversation ?? 'C0EARLIER',
          row.prefix ?? 'earlier-',
          row.scope ?? 'T0FIXTURE',
          row.account ?? 'U0EARLIER',
          row.reason ?? 'medium_account_not_found',
          row.count,
        ]
      )
    },

    /** Runs `work` with every connection of the code under test on another time zone. */
    async inTimeZone(timeZone: string, work: () => Promise<void>): Promise<void> {
      const zoned = new Pool({
        connectionString: databaseUrl(adminUrl, database),
        options: `-c TimeZone=${timeZone}`,
      })
      pool = zoned
      try {
        const { rows } = await zoned.query<{ TimeZone: string }>('SHOW TimeZone')
        if (rows[0]!.TimeZone !== timeZone) throw new Error('the session time zone was not set')
        await work()
      } finally {
        pool = suitePool
        await endPoolAndWaitForClients(zoned)
      }
    },

    async close(): Promise<void> {
      try {
        pool = null
        await endPoolAndWaitForClients(suitePool)
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      } finally {
        await adminPool.end()
      }
    },
  }
}

export type RefusedMessagesDatabase = Awaited<ReturnType<typeof openRefusedMessagesDatabase>>
