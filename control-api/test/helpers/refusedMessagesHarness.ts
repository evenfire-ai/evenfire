import { vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { config } from '../../src/config.js'
import { pool } from '../../src/db.js'
import { clerumErrorHandler } from '../../src/http/errorHandler.js'
import type { K8sGateway } from '../../src/k8s.js'
import type { UiAuthedRequest } from '../../src/middleware/controlUIAuth.js'
import { createAdminResourcesRouter } from '../../src/routes/admin/resources.js'
import { createUserApprovalRequestsRoutes } from '../../src/routes/mcp-host/user-approval-requests.routes.js'
import type { RefusedMessagesOverview } from '../../src/services/externalChannelRefusedMessages.js'
import { DirectRunAttributionBindingService } from '../../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../../src/utils/auth/mcpHostJwtToken.js'
import type { RefusedMessagesDatabase } from './refusedMessagesDatabase.js'
import {
  TEAMS_FIXTURE,
  teamsFixtureSecretData,
  teamsReaderMessageIdentity,
  teamsResolveBody,
} from './teamsIdentityFixtures.js'

export const NAMESPACE = config.communicationChannelsNamespace
export const HOST = 'test-host'
export const OTHER_HOST = 'other-host'
export const WORKSPACE = 'T0FIXTURE'
export const TENANT = TEAMS_FIXTURE.tenantId
export const CHANNEL = 'channel-a'

export const MEDIA = ['slack', 'teams', 'telegram'] as const
export type Medium = (typeof MEDIA)[number]

/** One sender of each provider: the ids of a request, and the account of its row. */
export const SENDERS = {
  slack: { id: 'U0SENDER', account: 'U0SENDER', scope: WORKSPACE, conversation: 'D0PRIVATE' },
  teams: {
    id: TEAMS_FIXTURE.senderId,
    account: TEAMS_FIXTURE.objectUserId,
    scope: TENANT,
    conversation: TEAMS_FIXTURE.conversationId,
  },
  telegram: { id: '700100', account: '700100', scope: '', conversation: '700100' },
} as const

export type Access = { mode?: 'workspace'; users?: string[]; teams?: string[] }
export type MessageCopy = { id: string; text: string }
export type SenderRequest = {
  channel?: string
  hostRef?: string
  conversation?: string
  /** Another account of the same provider. */
  sender?: string
}
export type Answer = { status: number; text: string }

type StoredChannel = {
  metadata: { name: string; namespace: string; uid: string; resourceVersion: string }
  spec: Record<string, unknown>
}

export const refusal = (status: number, error: string): Answer => ({
  status,
  text: JSON.stringify({ error }),
})
export const NOT_LINKED = refusal(404, 'medium_account_not_found')
export const ACCESS_DENIED = refusal(403, 'communication_channel_access_denied')

function kubernetesError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode })
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
  })

/**
 * The real resolve route and the real admin routes of a channel over real
 * PostgreSQL. Only Kubernetes and the HTTP answers of Slack and Microsoft are
 * fakes. A channel of this harness is connected to the three providers.
 */
export function refusedMessagesHarness(database: RefusedMessagesDatabase) {
  const channels = new Map<string, StoredChannel>()
  /** The email that Slack and Microsoft give for a sender. */
  const emails = { slack: null as string | null, teams: null as string | null }
  const slack = { scopes: 'users:read,users:read.email', usersInfoStatus: 200 }
  const reads: string[] = []
  let readHook: ((signal?: AbortSignal) => void | Promise<void>) | null = null
  let readGate: (() => Promise<void>) | null = null
  let deleteHook: (() => void | Promise<void>) | null = null
  const slackToken = `xoxb-fixture-${randomUUID()}`

  const find = (name: string): StoredChannel => {
    const channel = channels.get(name)
    if (!channel) throw kubernetesError(404, 'communicationchannel not found')
    return channel
  }
  const gateway = {
    async getResource(plural: string, name: string, _namespace?: string, signal?: AbortSignal) {
      if (plural !== 'communicationchannels') throw kubernetesError(404, `${plural} not found`)
      reads.push(name)
      const answer = channels.has(name) ? structuredClone(find(name)) : null
      const hook = readHook
      readHook = null
      await hook?.(signal)
      await readGate?.()
      if (!answer) throw kubernetesError(404, 'communicationchannel not found')
      return answer
    },
    async listResource() {
      return []
    },
    async deleteResource(_plural: string, name: string) {
      find(name)
      channels.delete(name)
      const hook = deleteHook
      deleteHook = null
      await hook?.()
      return { status: 'Success' }
    },
    async getSecret() {
      return {
        data: {
          'slack-bot-token': Buffer.from(slackToken).toString('base64'),
          ...teamsFixtureSecretData(),
        },
      }
    },
  } as unknown as K8sGateway

  vi.stubGlobal('fetch', async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(String(input))
    if (url.href.startsWith(`${config.workflowApprovalSlackApiRoot}/auth.test`)) {
      return json(
        { ok: true, user_id: 'U0BOT', team_id: WORKSPACE },
        { headers: { 'x-oauth-scopes': slack.scopes } }
      )
    }
    if (url.href.startsWith(`${config.workflowApprovalSlackApiRoot}/users.info`)) {
      return json(
        {
          ok: true,
          user: {
            id: url.searchParams.get('user'),
            team_id: WORKSPACE,
            profile: emails.slack === null ? {} : { email: emails.slack },
          },
        },
        { status: slack.usersInfoStatus }
      )
    }
    if (url.hostname === 'login.microsoftonline.com') {
      return json({ access_token: 'fixture-teams-access-token' })
    }
    if (url.hostname === 'smba.trafficmanager.net') {
      return json({
        aadObjectId: TEAMS_FIXTURE.objectUserId,
        tenantId: TENANT,
        userRole: 'user',
        ...(emails.teams === null ? {} : { email: emails.teams, userPrincipalName: emails.teams }),
      })
    }
    throw new Error(`unexpected request to ${url.hostname}`)
  })

  const app = express()
  app.use(express.json())
  app.use(
    createUserApprovalRequestsRoutes(
      gateway,
      new DirectRunAttributionBindingService(async work => {
        const client = await pool.connect()
        try {
          return await work(client)
        } finally {
          client.release()
        }
      })
    )
  )
  // The session of an old administrator, as the middleware of the admin routes
  // sets it. The routes ask who started a write.
  app.use((req: UiAuthedRequest, _res, next) => {
    req.adminAuth = { sub: 'admin-fixture' } as UiAuthedRequest['adminAuth']
    next()
  })
  app.use(createAdminResourcesRouter(gateway))
  app.use(clerumErrorHandler)

  async function resolveBody(body: unknown, hostRefs = [HOST]): Promise<Answer> {
    const { token } = issueMcpHostControlJwt('sandbox-recipes', 'refused-messages', hostRefs, {
      scopes: ['workflow:approval:resolve'],
    })
    const response = await request(app)
      .post('/workflow-approval-mediums/resolve')
      .set('Authorization', `Bearer ${token}`)
      .send(body as object)
    return { status: response.status, text: response.text }
  }

  function identity(medium: Medium, options: SenderRequest = {}): Record<string, unknown> {
    const channelName = options.channel ?? CHANNEL
    const hostRef = options.hostRef ?? HOST
    if (medium === 'teams') {
      const body = teamsResolveBody({
        identity: teamsReaderMessageIdentity({
          channelId: options.conversation,
          senderId: options.sender,
        }),
        channelName,
        hostRef,
      })
      return body.providerIdentity as Record<string, unknown>
    }
    const conversation = options.conversation ?? SENDERS[medium].conversation
    return {
      medium,
      providerUserId: options.sender ?? SENDERS[medium].id,
      ...(medium === 'slack' ? { providerWorkspaceId: WORKSPACE } : {}),
      providerChannelId: conversation,
      ...(medium === 'telegram'
        ? { providerChannelType: conversation.startsWith('-') ? 'supergroup' : 'private' }
        : {}),
      providerTarget: {
        hostRef,
        communicationChannelNamespace: NAMESPACE,
        communicationChannelName: channelName,
      },
    }
  }

  return {
    emails,
    slack,
    app,
    gateway,
    /** The names of the channels read from Kubernetes, in order. */
    reads,
    resolveBody,
    identity,
    /** Runs once, inside the next channel read, after the channel was looked up. */
    onNextRead(run: (signal?: AbortSignal) => void | Promise<void>): void {
      readHook = run
    },
    /** Every channel read waits for `run` before its answer arrives. */
    setReadGate(run: () => Promise<void>): void {
      readGate = run
    },
    /** Runs once, after Kubernetes deleted a channel and before the route goes on. */
    afterNextDelete(run: () => void | Promise<void>): void {
      deleteHook = run
    },

    /** Creates the channel, or changes it and keeps its uid. Returns the uid. */
    setChannel(options: { name?: string; hostRef?: string; access?: Access } = {}): string {
      const name = options.name ?? CHANNEL
      const uid = channels.get(name)?.metadata.uid ?? randomUUID()
      channels.set(name, {
        metadata: { name, namespace: NAMESPACE, uid, resourceVersion: '1' },
        spec: {
          hostRef: options.hostRef ?? HOST,
          credentialsSecretRef: { name: `cc-${name}-credentials` },
          slackSettings: { workspaceId: WORKSPACE },
          slack: [{ channelId: 'C0TITLED', title: 'Invoices' }, { channelId: 'C0UNTITLED' }],
          teamsSettings: {
            appName: TEAMS_FIXTURE.appName,
            appId: TEAMS_FIXTURE.appId,
            tenantId: TENANT,
          },
          telegram: [
            { channelId: SENDERS.telegram.conversation, chatType: 'private' },
            { channelId: '-100700', chatType: 'supergroup', title: 'Warehouse' },
          ],
          access: options.access ?? { mode: 'workspace' },
        },
      })
      return uid
    },
    /** What `kubectl delete` does: no route runs. */
    removeChannel(name = CHANNEL): void {
      find(name)
      channels.delete(name)
    },

    async addUser(options: { email?: string; name?: string; agent?: string } = {}) {
      const id = randomUUID()
      await database.pool.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [
        id,
        options.email ?? `${id}@example.test`,
        options.name ?? 'Fixture person',
      ])
      if (options.agent) {
        await database.pool.query('INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)', [
          id,
          options.agent,
        ])
      }
      return id
    },
    /** Links the sender of the medium to the person, as a code does. */
    async link(
      medium: Medium,
      userId: string,
      options: { conversation?: string; verifiedAt?: string } = {}
    ): Promise<void> {
      const { account, scope, conversation } = SENDERS[medium]
      if (medium === 'telegram') {
        await database.pool.query(
          `INSERT INTO workflow_approval_medium_accounts
             (user_id, medium, provider_user_id, provider_channel_id,
              communication_channel_ref, verified_at)
           VALUES ($1, 'telegram', $2, $3, $4, COALESCE($5::timestamptz, now()))`,
          [
            userId,
            account,
            options.conversation ?? conversation,
            `${NAMESPACE}/${CHANNEL}`,
            options.verifiedAt ?? null,
          ]
        )
        return
      }
      await database.pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, $2, $3, $4, 'code')`,
        [userId, medium, scope, account]
      )
    },
    async retire(userId: string): Promise<void> {
      const actor = randomUUID()
      const client = await database.pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Operator')`, [
          actor,
          `${actor}@example.test`,
        ])
        const operation = await client.query<{ id: string }>(
          `INSERT INTO desktop_user_retirement_operations
             (actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
              request_fingerprint, reason)
           VALUES ('platform_user', $1, $2, repeat('a', 64), repeat('b', 64), 'left the company')
           RETURNING id`,
          [actor, userId]
        )
        await client.query(
          `UPDATE users
              SET lifecycle_state = 'retired', retired_at = now(),
                  retirement_reason = 'left the company', retired_by_type = 'platform_user',
                  retired_by_desktop_user_id = $2, retirement_operation_id = $3
            WHERE id = $1`,
          [userId, actor, operation.rows[0]!.id]
        )
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },

    /** A message of the medium's sender, with its copy, through the resolve route. */
    send(medium: Medium, message: MessageCopy, options: SenderRequest = {}): Promise<Answer> {
      return resolveBody({ providerIdentity: identity(medium, options), message })
    },
    async list(name = CHANNEL): Promise<{ status: number; body: RefusedMessagesOverview }> {
      const response = await request(app).get(
        `/admin/communication-channels/${name}/refused-messages`
      )
      return { status: response.status, body: response.body as RefusedMessagesOverview }
    },
    async deleteChannel(name = CHANNEL): Promise<number> {
      const response = await request(app).delete(`/admin/communication-channels/${name}`)
      return response.status
    },
  }
}

export type RefusedMessagesHarness = ReturnType<typeof refusedMessagesHarness>
