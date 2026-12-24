import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { resolveExternalChannelSender } from '../src/services/externalChannelIdentityService.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { admittedSender } from './helpers/admittedSender.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// S17 (R2-L8, control-api half): every row of
// tests/contracts/slack-user-account-kinds.json gets its "full member" verdict
// from control-api's email link. resolveExternalChannelSender runs on real
// PostgreSQL against a local Slack Web API fake that answers users.info with the
// row's user plus a fixture email; a full member is linked to the user with
// that email, any other row is remembered as provider_only and not linked.
// channel-reader reads the same table (slackUserAccountKinds.contract.test.ts),
// so the two services give the same verdict on every row.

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

const ACCOUNT_KINDS_FILE = fileURLToPath(
  new URL('../../tests/contracts/slack-user-account-kinds.json', import.meta.url)
)
const ACCOUNT_FLAGS = ['is_bot', 'is_restricted', 'is_ultra_restricted', 'deleted'] as const

type AccountKindRow = {
  name: string
  botWorkspaceId: string
  user: Record<string, unknown> & { id: string }
  fullMember: boolean
}

const ROWS = (JSON.parse(readFileSync(ACCOUNT_KINDS_FILE, 'utf8')) as { rows: AccountKindRow[] })
  .rows

const HOST = 'host-fixture'
const NS = 'channels'
const CHANNEL = 'slack-kinds'
const CONV = 'D0CONV1'
const NOT_FOUND = { ok: false, status: 404, error: 'medium_account_not_found' }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

/** The fixture email a row's Slack user carries, and the active user who owns it. */
function rowEmail(row: AccountKindRow): string {
  return `${row.user.id.toLowerCase()}@example.test`
}

describe('slack user account kinds table (control-api half)', () => {
  it('has at least 10 rows, both verdicts, and only boolean flags', () => {
    expect(ROWS.length).toBeGreaterThanOrEqual(10)
    expect(ROWS.some(row => row.fullMember)).toBe(true)
    expect(ROWS.some(row => !row.fullMember)).toBe(true)
    for (const row of ROWS) {
      expect(typeof row.user.id).toBe('string')
      expect(typeof row.botWorkspaceId).toBe('string')
      for (const flag of ACCOUNT_FLAGS) {
        if (flag in row.user) expect(typeof row.user[flag], `${row.name} ${flag}`).toBe('boolean')
      }
    }
  })
})

describeRealPostgres(
  'slack user account kinds contract (control-api half, real PostgreSQL)',
  () => {
    let adminPool: Pool
    let pool: Pool
    let database: string
    let previousRoot: string
    let closeSlack: () => Promise<void>
    const slack = {
      row: null as AccountKindRow | null,
      authCalls: 0,
      usersInfoCalls: 0,
    }
    let channelUsers: string[] = []
    // One token per row: the answer of auth.test is kept for a minute per token.
    let botToken = ''

    const gateway = {
      async getResource(plural: string, name: string, namespace: string) {
        if (plural !== 'communicationchannels' || namespace !== NS || name !== CHANNEL) {
          throw notFound()
        }
        return {
          metadata: { name, namespace },
          spec: {
            hostRef: HOST,
            credentialsSecretRef: { name: `cc-${name}-credentials` },
            slackSettings: { workspaceId: slack.row?.botWorkspaceId },
            access: { users: channelUsers },
          },
        }
      },
      async getSecret() {
        return { data: { 'slack-bot-token': Buffer.from(botToken).toString('base64') } }
      },
      async listResource() {
        return []
      },
    } as unknown as K8sGateway

    beforeAll(async () => {
      adminPool = new Pool({ connectionString: adminUrl })
      database = `ecikind_${randomBytes(6).toString('hex')}`
      await adminPool.query(`CREATE DATABASE "${database}"`)
      pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
      testState.databasePool = pool
      await initDb({ connect: () => pool.connect() })

      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://fake.invalid')
        const row = slack.row
        if (!row) {
          res.writeHead(500).end()
          return
        }
        if (url.pathname === '/api/auth.test') {
          slack.authCalls += 1
          res.writeHead(200, {
            'content-type': 'application/json',
            'x-oauth-scopes': 'users:read,users:read.email',
          })
          res.end(JSON.stringify({ ok: true, user_id: 'U0BOT1', team_id: row.botWorkspaceId }))
          return
        }
        if (url.pathname === '/api/users.info' && url.searchParams.get('user') === row.user.id) {
          slack.usersInfoCalls += 1
          const profile = (row.user.profile ?? {}) as Record<string, unknown>
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              user: { ...row.user, profile: { ...profile, email: rowEmail(row) } },
            })
          )
          return
        }
        res.writeHead(404).end()
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      previousRoot = config.workflowApprovalSlackApiRoot
      config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`
      closeSlack = () => new Promise(resolve => server.close(() => resolve()))
    })

    afterAll(async () => {
      try {
        config.workflowApprovalSlackApiRoot = previousRoot
        await closeSlack?.()
        if (pool) await endPoolAndWaitForClients(pool)
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      } finally {
        await adminPool?.end()
      }
    })

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                user_notification_preferences, user_agents, users CASCADE`
      )
      slack.row = null
      slack.authCalls = 0
      slack.usersInfoCalls = 0
      channelUsers = []
      botToken = `xoxb-fixture-token-${randomUUID()}`
    })

    async function insertUser(email: string): Promise<string> {
      const id = randomUUID()
      await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'kinds fixture')`, [
        id,
        email,
      ])
      await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
      return id
    }

    async function remembered() {
      const { rows } = await pool.query(
        `SELECT outcome, matched_user_id FROM external_channel_unmatched_senders`
      )
      return rows as Array<{ outcome: string | null; matched_user_id: string | null }>
    }

    it.each(ROWS.map(row => [row.name, row] as const))(
      'every row gets its verdict from the email link: %s',
      async (_name, row) => {
        const userId = await insertUser(rowEmail(row))
        channelUsers = [userId]
        slack.row = row

        const result = await resolveExternalChannelSender(
          {
            providerUserId: row.user.id,
            providerWorkspaceId: row.botWorkspaceId,
            providerDirectoryUserId: null,
            serviceUrl: null,
            providerChannelId: CONV,
            providerChannelType: 'im',
            providerTarget: {
              hostRef: HOST,
              communicationChannelNamespace: NS,
              communicationChannelName: CHANNEL,
            },
          },
          { gateway },
          slackChannelMediumAdapter
        )

        // Witness: the email link reached Slack once for the row.
        expect(slack.authCalls).toBe(1)
        expect(slack.usersInfoCalls).toBe(1)
        if (row.fullMember) {
          expect(result).toEqual(admittedSender(userId, CHANNEL))
        } else {
          expect(result).toEqual(NOT_FOUND)
          expect(await remembered()).toEqual([{ outcome: 'provider_only', matched_user_id: null }])
        }
      }
    )
  }
)
