import { randomBytes, randomUUID } from 'node:crypto'
import { type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool, type PoolClient } from 'pg'
import { config } from '../../src/config.js'
import { initDb } from '../../src/db.js'
import type { K8sGateway } from '../../src/k8s.js'
import type { ExternalChannelExclusionScope } from '../../src/services/externalChannelExclusions.js'
import { lockExternalChannelIdentityKeys } from '../../src/services/externalChannelIdentityKeyLock.js'
import {
  disableExternalChannelIdentityKey,
  resolveExternalChannelSender,
} from '../../src/services/externalChannelIdentityService.js'
import {
  externalChannelMediumAdapterFor,
  slackChannelMediumAdapter,
} from '../../src/services/externalChannelMediumAdapters.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../../src/services/workflowApprovalMediumLinkSessionService.js'
import { endPoolAndWaitForClients } from './realPostgresTeardown.js'

// Members, provider accounts, channels and exclusions for the tests of who may
// link or be resolved while excluded. The database is real; Slack is a local
// HTTP fake and the channels are a gateway double. A test file binds its mocked
// `db.js` to `pool` before it calls anything here.

export const HOST = 'host-fixture'
export const NAMESPACE = 'channels'
export const WORKSPACE = 'T0FIXTURE1'
export const OTHER_WORKSPACE = 'T0FIXTURE2'
export const TENANT = '11111111-1111-4111-8111-111111111111'

export const ACCESS_DENIED = {
  ok: false,
  status: 403,
  error: 'communication_channel_access_denied',
} as const
export const NOT_FOUND = { ok: false, status: 404, error: 'medium_account_not_found' } as const

export type Key = {
  medium: 'slack' | 'teams'
  providerScopeId: string
  providerAccountId: string
}
export type EndReason = 'user_unlink' | 'admin_removal' | 'retire' | 'email_revalidation'
type Queryable = Pick<PoolClient, 'query'>

/** The active and ended identities, oldest first, without their ids and times. */
export type IdentityState = {
  userId: string
  account: string
  origin: string
  ended: EndReason | null
}

export async function createExclusionDatabase(prefix: string) {
  const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
  if (!adminUrl) throw new Error('the real PostgreSQL admin URL is not set')
  const adminPool = new Pool({ connectionString: adminUrl })
  const database = `${prefix}_${randomBytes(6).toString('hex')}`
  await adminPool.query(`CREATE DATABASE "${database}"`)
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  const pool = new Pool({ connectionString: url.toString() })
  await initDb({ connect: () => pool.connect() })
  return {
    pool,
    async close(): Promise<void> {
      try {
        await endPoolAndWaitForClients(pool)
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

/**
 * Excludes a member as one transaction of the caller: the user row is locked,
 * then the keys of the member's active links in the scope, the exclusion is
 * written and each key is ended. The caller begins and ends the transaction.
 */
export async function excludeInTransaction(
  client: PoolClient,
  userId: string,
  scope: Exclude<ExternalChannelExclusionScope, { kind: 'telegram' }>
): Promise<void> {
  await client.query(`SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, [userId])
  const providerScopeId = 'providerScopeId' in scope ? scope.providerScopeId : null
  const active = await client.query<Key>(
    `SELECT medium, provider_scope_id AS "providerScopeId",
            provider_account_id AS "providerAccountId"
       FROM external_channel_identities
      WHERE user_id = $1 AND disabled_at IS NULL
        AND ($2 = 'all_channels'
             OR (medium = CASE $2 WHEN 'slack_workspace' THEN 'slack' ELSE 'teams' END
                 AND lower(provider_scope_id) = lower($3)))`,
    [userId, scope.kind, providerScopeId]
  )
  const keys = active.rows.map(({ medium, ...key }) => ({ medium, key }))
  await lockExternalChannelIdentityKeys(client, keys)
  await client.query(
    `INSERT INTO external_channel_exclusions (user_id, scope_kind, provider_scope_id, created_by)
     VALUES ($1, $2, $3, 'fixture-admin')`,
    [userId, scope.kind, providerScopeId]
  )
  for (const { medium, key } of keys) {
    const adapter = externalChannelMediumAdapterFor(medium)!
    await disableExternalChannelIdentityKey(client, adapter, key, 'admin_removal')
  }
}

export async function startExclusionScenario(pool: Pool) {
  const channels = new Map<string, { workspaceId: string; botToken: string }>()
  const slack = {
    /** The email of each account; an account that is not here has none. */
    emails: new Map<string, string>(),
    status: 200,
    scopes: 'users:read,users:read.email',
    usersInfoCalls: 0,
  }

  const workspaceOf = (token: string) =>
    [...channels.values()].find(channel => channel.botToken === token)?.workspaceId
  const json = (res: ServerResponse, status: number, body: unknown) =>
    res
      .writeHead(status, { 'content-type': 'application/json', 'x-oauth-scopes': slack.scopes })
      .end(JSON.stringify(body))
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake.invalid')
    const teamId = workspaceOf(String(req.headers.authorization).replace(/^Bearer /, ''))
    if (url.pathname === '/api/auth.test') {
      return json(res, 200, { ok: true, user_id: 'U0BOT1', team_id: teamId })
    }
    if (url.pathname === '/api/users.info') {
      slack.usersInfoCalls += 1
      const account = url.searchParams.get('user')!
      const email = slack.emails.get(account)
      return json(res, slack.status, {
        ok: true,
        user: { id: account, team_id: teamId, profile: email ? { email } : {} },
      })
    }
    return json(res, 404, {})
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const previousRoot = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`

  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      const channel = namespace === NAMESPACE ? channels.get(name) : undefined
      if (plural !== 'communicationchannels' || !channel) {
        throw Object.assign(new Error('not found'), { statusCode: 404 })
      }
      return {
        metadata: { name, namespace },
        spec: {
          hostRef: HOST,
          credentialsSecretRef: { name: `cc-${name}-credentials` },
          slackSettings: { workspaceId: channel.workspaceId },
          access: { mode: 'workspace' },
        },
      }
    },
    async getSecret(name: string) {
      const channel = channels.get(name.replace(/^cc-(.*)-credentials$/, '$1'))
      if (!channel) throw Object.assign(new Error('not found'), { statusCode: 404 })
      return { data: { 'slack-bot-token': Buffer.from(channel.botToken).toString('base64') } }
    },
    async listResource() {
      return []
    },
  } as unknown as K8sGateway

  /** A channel open to everyone who has its agent, in one workspace. */
  function addChannel(name: string, workspaceId = WORKSPACE): void {
    // The service keeps an `auth.test` answer per token for a minute.
    channels.set(name, { workspaceId, botToken: `xoxb-fixture-${randomUUID()}` })
  }

  /** A member who has the agent, and a Slack account with the member's email. */
  async function member(): Promise<{ userId: string; email: string; account: string }> {
    const userId = randomUUID()
    const email = `member-${userId}@example.test`
    const account = `U0${randomBytes(5).toString('hex').toUpperCase()}`
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'exclusion fixture')`, [
      userId,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [userId, HOST])
    slack.emails.set(account, email)
    return { userId, email, account }
  }

  function slackKey(account: string, providerScopeId = WORKSPACE): Key {
    return { medium: 'slack', providerScopeId, providerAccountId: account }
  }

  /** One Slack message, resolved as the Host asks for it. */
  function message(account: string, channelName: string, conversation = `D0${account}`) {
    return resolveExternalChannelSender(
      {
        providerUserId: account,
        providerWorkspaceId: channels.get(channelName)!.workspaceId,
        providerDirectoryUserId: null,
        serviceUrl: null,
        providerChannelId: conversation,
        providerChannelType: 'im',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: NAMESPACE,
          communicationChannelName: channelName,
        },
      },
      { gateway },
      slackChannelMediumAdapter
    )
  }

  /** Issues a link code for the member and confirms it from the account of `key`. */
  async function confirmCode(userId: string, key: Key) {
    const communicationChannelRef = `${NAMESPACE}/${key.medium}-code`
    const session = await createMediumLinkSession({
      userId,
      medium: key.medium,
      providerWorkspaceId: key.providerScopeId,
      communicationChannelRef,
    })
    const teams = key.medium === 'teams'
    const result = await confirmMediumLinkSessionFromReader({
      nonce: session.nonce,
      identity: {
        medium: key.medium,
        providerUserId: teams ? `29:fixture-${key.providerAccountId}` : key.providerAccountId,
        providerDirectoryUserId: teams ? key.providerAccountId : null,
        providerWorkspaceId: key.providerScopeId,
        providerChannelId: `conversation-${key.providerAccountId}`,
        communicationChannelRef,
      },
      adapter: externalChannelMediumAdapterFor(key.medium),
    })
    const { rows } = await pool.query<{ consumed: boolean }>(
      `SELECT consumed_at IS NOT NULL AS consumed FROM workflow_approval_medium_challenges
        WHERE id = $1`,
      [session.id]
    )
    return { result, consumed: rows[0]!.consumed }
  }

  async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }

  return {
    slack,
    gateway,
    addChannel,
    member,
    slackKey,
    message,
    confirmCode,

    async reset(): Promise<void> {
      await pool.query(
        `TRUNCATE external_channel_exclusions, external_channel_identities,
                  external_channel_unmatched_senders, external_channel_lookup_pauses,
                  workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                  user_notification_preferences, user_agents, users CASCADE`
      )
      channels.clear()
      slack.emails.clear()
      Object.assign(slack, {
        status: 200,
        scopes: 'users:read,users:read.email',
        usersInfoCalls: 0,
      })
    },

    exclude(userId: string, scope: Parameters<typeof excludeInTransaction>[2]): Promise<void> {
      return transaction(client => excludeInTransaction(client, userId, scope))
    },

    /** Reverts every active exclusion of the member. */
    async revert(userId: string): Promise<void> {
      const { rowCount } = await pool.query(
        `UPDATE external_channel_exclusions
            SET reverted_at = clock_timestamp(), reverted_by = 'fixture-admin'
          WHERE user_id = $1 AND reverted_at IS NULL`,
        [userId]
      )
      if (!rowCount) throw new Error('the member has no active exclusion to revert')
    },

    /** Ends the active link of the key, with no exclusion record. */
    endLink(key: Key, reason: EndReason): Promise<void> {
      return transaction(async client => {
        const adapter = externalChannelMediumAdapterFor(key.medium)!
        await lockExternalChannelIdentityKeys(client, [{ medium: key.medium, key }])
        await disableExternalChannelIdentityKey(client, adapter, key, reason)
      })
    },

    /** Writes an identity directly; an active email link counts as checked now. */
    async insertIdentity(
      userId: string,
      key: Key,
      state: { origin?: 'email' | 'code'; ended?: EndReason; endedAt?: string } = {},
      db: Queryable = pool
    ): Promise<void> {
      await db.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at,
            disabled_at, disabled_reason)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $5::text = 'email' THEN now() END,
                 CASE WHEN $6::text IS NOT NULL THEN COALESCE($7::timestamptz, now()) END, $6)`,
        [
          userId,
          key.medium,
          key.providerScopeId,
          key.providerAccountId,
          state.origin ?? 'code',
          state.ended ?? null,
          state.endedAt ?? null,
        ]
      )
    },

    async identities(): Promise<IdentityState[]> {
      const { rows } = await pool.query<IdentityState>(
        `SELECT user_id AS "userId", provider_account_id AS account, origin,
                disabled_reason AS ended
           FROM external_channel_identities ORDER BY created_at, id`
      )
      return rows
    },

    /** The active account rows. */
    async activeRows(): Promise<Array<{ userId: string; conversation: string }>> {
      const { rows } = await pool.query(
        `SELECT user_id AS "userId", provider_channel_id AS conversation
           FROM workflow_approval_medium_accounts WHERE disabled_at IS NULL
          ORDER BY created_at, id`
      )
      return rows
    },

    async rememberedSenders(): Promise<Array<{ account: string; outcome: string }>> {
      const { rows } = await pool.query(
        `SELECT provider_account_id AS account, outcome
           FROM external_channel_unmatched_senders ORDER BY first_seen_at`
      )
      return rows
    },

    async close(): Promise<void> {
      config.workflowApprovalSlackApiRoot = previousRoot
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

export type ExclusionScenario = Awaited<ReturnType<typeof startExclusionScenario>>
