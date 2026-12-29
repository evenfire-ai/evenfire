/**
 * X204 and X205: a Slack or Teams message hand-off and the adapter it needs.
 *
 * - X204: a job accepted while `restart()` rebuilds the adapters waits for the
 *   rebuild and runs on the rebuilt adapter (S210).
 * - X205: with no rebuild in progress, a hand-off whose adapter does not
 *   resolve (S211), or resolves and cannot deliver (S212), is refused with a
 *   503 before anything is queued.
 *
 * The Slack boundary is the real `SlackAdapter` whose `WebClient` is routed to
 * a local listener (precedent `slackClientRequestErrors.test.ts`), so the
 * adapters are built by the real `initializeAdapters()` and survive a
 * `restart()`. The mcp-host boundary is the global `fetch`, answered by
 * `FakeMcpHost`; `RPCClient` is real (precedent `handoffOutcome.test.ts`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { SlackAdapter } from '../channels/slack'
import { TeamsAdapter } from '../channels/teams'
import { config } from '../config'
import type { ResolvedCredentials } from '../credentials'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader } from '../main'
import { RPCClient } from '../rpcClient'
import { initializeFromResolver } from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, CommunicationChannelCRD, Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const slackApi = vi.hoisted(() => ({ url: '' }))

// The run of every created task ends at once (see the helper).
vi.mock('../progressClient', async () => ({
  createProgressStream: (await import('../testSupport/endedProgressStream'))
    .createEndedProgressStream,
}))

vi.mock('@slack/web-api', async importOriginal => {
  const actual = await importOriginal<typeof import('@slack/web-api')>()
  class RoutedWebClient extends actual.WebClient {
    constructor(token?: string, options: Record<string, unknown> = {}) {
      super(token, { ...options, slackApiUrl: slackApi.url, retryConfig: { retries: 0 } })
    }
  }
  return { ...actual, WebClient: RoutedWebClient }
})

const SLACK_TOKEN_A = 'xoxb-fixture-avail-token-a'
const SLACK_TOKEN_B = 'xoxb-fixture-avail-token-b'
const TEAMS_APP_ID = '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82'
const TEAMS_TENANT_ID = '21e08d37-8d53-4144-87cb-557b8298aed3'
const SLACK_WORKSPACE_ID = 'T0AVAIL'
const SLACK_DM_CHANNEL_ID = 'D0AVAIL'
const CLICK_ACTION_TOKEN = 'AbCdEfGhIjKlMnOp'

const AUTH_OK = { ok: true, user: 'fixture-bot', user_id: 'U0BOT', team_id: SLACK_WORKSPACE_ID }
const AUTH_INVALID = { ok: false, error: 'invalid_auth' }

type AuthAnswer = Record<string, unknown>

type SlackApiListener = {
  /** Bearer token of each `auth.test` request, in arrival order. */
  authTests: string[]
  /** Paths of every other request; the tests mock every other Slack call but the name lookup. */
  otherPaths: string[]
  close: () => Promise<void>
}

/**
 * A local Slack Web API. `answerAuthTest` decides each `auth.test` answer from
 * the request's bearer token and its index; it may hold the answer.
 */
async function startSlackApi(
  answerAuthTest: (token: string, index: number) => AuthAnswer | Promise<AuthAnswer>
): Promise<SlackApiListener> {
  const authTests: string[] = []
  const otherPaths: string[] = []
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // Drain the form body.
    }
    const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    let body: AuthAnswer = { ok: false, error: 'unexpected_request' }
    if (req.url?.endsWith('/auth.test')) {
      const index = authTests.push(token) - 1
      body = await answerAuthTest(token, index)
    } else {
      otherPaths.push(req.url ?? '')
    }
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(body))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const { address, port } = server.address() as AddressInfo
  slackApi.url = `http://${address}:${port}/api/`
  return {
    authTests,
    otherPaths,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(r => {
    resolve = r
  })
  return { promise, resolve }
}

const MCP_HOST_BASE_URL = `http://${['mcp-host', 'test'].join('.')}`

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** The mcp-host HTTP boundary: every `fetch` of the real `RPCClient` lands here. */
class FakeMcpHost {
  readonly requests: Array<{ path: string; body: unknown }> = []

  readonly fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    this.requests.push({ path: url.pathname, body })
    switch (url.pathname) {
      case '/v1/runtime/provider-messages/authorize':
        return json(200, { authorized: true })
      case '/v1/runtime/messages':
        // mcp-host's answer to an async create (mcp-host/src/messageHandler.ts).
        return json(200, {
          success: true,
          taskId: `task-${this.createCount}`,
          status: 'pending',
        })
      case '/v1/runtime/channel-attachments/ingest':
        return json(200, {
          ok: true,
          attachmentId: `att-${this.count(url.pathname)}`,
          fileReference: { name: 'report.pdf' },
          expiresAt: '2026-12-31T00:00:00.000Z',
        })
    }
    if (/^\/v1\/runtime\/tasks\/[^/]+\/result$/.test(url.pathname)) {
      return json(200, { success: true, status: 'completed', response: 'fixture reply' })
    }
    throw new Error(`unexpected mcp-host request ${url.pathname}`)
  })

  count(path: string): number {
    return this.requests.filter(request => request.path === path).length
  }

  get authorizeCount(): number {
    return this.count('/v1/runtime/provider-messages/authorize')
  }

  get createCount(): number {
    return this.count('/v1/runtime/messages')
  }

  get ingestCount(): number {
    return this.count('/v1/runtime/channel-attachments/ingest')
  }

  get createBodies(): unknown[] {
    return this.requests
      .filter(request => request.path === '/v1/runtime/messages')
      .map(request => request.body)
  }
}

/** A real `RPCClient` whose `fetch` is answered by a `FakeMcpHost`. */
function mcpHost(): { rpc: RPCClient; host: FakeMcpHost } {
  const host = new FakeMcpHost()
  vi.stubGlobal('fetch', host.fetch)
  return { rpc: new RPCClient(MCP_HOST_BASE_URL), host }
}

function slackChannel(name: string): CommunicationChannelCRD {
  return {
    name,
    namespace: 'channels',
    spec: {
      hostRef: 'test-host',
      credentialsSecretRef: { name: `cc-${name}-credentials` },
      slackSettings: { workspaceId: SLACK_WORKSPACE_ID },
    },
  }
}

/**
 * The same channel after an edit of its spec. `restart()` rebuilds the adapters
 * only when the channel set differs from the running one.
 */
function editedSlackChannel(name: string): CommunicationChannelCRD {
  const channel = slackChannel(name)
  return {
    ...channel,
    spec: {
      ...channel.spec,
      slackSettings: { ...channel.spec.slackSettings, replyOnlyWhenMentioned: true },
    },
  }
}

function teamsChannel(name: string): CommunicationChannelCRD {
  return {
    name,
    namespace: 'channels',
    spec: {
      hostRef: 'test-host',
      credentialsSecretRef: { name: `cc-${name}-credentials` },
      teams: [],
      teamsSettings: {
        appId: TEAMS_APP_ID,
        tenantId: TEAMS_TENANT_ID,
        appName: 'evenfire',
        replyOnlyWhenMentioned: false,
      },
    },
  }
}

function providerTarget(channelName: string) {
  return {
    hostRef: 'test-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: channelName,
  }
}

function slackMessageHandoff(channelName: string, eventId: string): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content: 'hello bot',
    providerUserId: 'U0AVAILUSER',
    providerWorkspaceId: SLACK_WORKSPACE_ID,
    providerChannelId: SLACK_DM_CHANNEL_ID,
    providerEventId: `slack:${SLACK_WORKSPACE_ID}:${SLACK_DM_CHANNEL_ID}:${eventId}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: null,
    slackEventKind: 'event_callback',
    providerTarget: providerTarget(channelName),
    mentionedTargetBot: true,
  }
}

/** A tool-approval button click, handed off as a `slack.message` (`parseToolApprovalAction`). */
function slackClickHandoff(channelName: string, eventId: string): SlackMessageHandoff {
  return {
    ...slackMessageHandoff(channelName, eventId),
    content: `tool:a:${CLICK_ACTION_TOKEN}`,
    slackEventKind: 'block_actions',
  }
}

function slackFileHandoff(channelName: string, eventId: string): SlackMessageHandoff {
  return {
    ...slackMessageHandoff(channelName, eventId),
    kind: 'slack.attachment-message.v1',
    content: '',
    attachments: [
      {
        providerAttachmentId: 'F0AVAIL',
        filename: 'report.pdf',
        declaredMediaType: 'application/pdf',
        reportedSizeBytes: 100,
        downloadRef: {
          provider: 'slack',
          fileId: 'F0AVAIL',
          urlPrivateDownload: 'https://files.slack.com/files-pri/T0AVAIL-F0AVAIL/report.pdf',
        },
      },
    ],
  }
}

function teamsMessageHandoff(channelName: string, eventId: string): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content: 'hello',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: TEAMS_TENANT_ID,
    providerChannelId: 'teams-conversation-1',
    providerConversationId: 'teams-conversation-1',
    providerReplyToMessageId: null,
    providerChannelType: 'personal',
    providerEventId: `teams:${TEAMS_TENANT_ID}:teams-conversation-1:${eventId}`,
    providerMessageId: eventId,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: providerTarget(channelName),
  }
}

type ReaderInternals = {
  watcher: { getChannels: () => CommunicationChannelCRD[] }
  adapters: Map<string, ChannelAdapter>
  conversationQueues: Map<string, { queue: unknown[]; running: boolean }>
  adapterForMessage: (message: Message) => ChannelAdapter | undefined
}

function internals(reader: ChannelReader): ReaderInternals {
  return reader as unknown as ReaderInternals
}

/** Let pending callbacks and timers of the current turn run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

function quietConsole(): { log: ReturnType<typeof vi.spyOn> } {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  return { log }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  slackApi.url = ''
})

describe('X204 and X205 · message hand-offs and adapter availability', () => {
  it('a message accepted during an adapter rebuild waits and runs on the rebuilt adapter', async () => {
    quietConsole()
    const secondAuthTestArrived = deferred()
    const releaseSecondAuthTest = deferred()
    const api = await startSlackApi(async (_token, index) => {
      if (index === 1) {
        secondAuthTestArrived.resolve()
        await releaseSecondAuthTest.promise
      }
      return AUTH_OK
    })
    const downloadAttachment = vi
      .spyOn(SlackAdapter.prototype, 'downloadAttachment')
      .mockImplementation(async descriptor => ({
        ok: true,
        bytes: Buffer.from('fixture-bytes'),
        filename: descriptor.filename,
        declaredMediaType: descriptor.declaredMediaType,
      }))
    const sendMessage = vi
      .spyOn(SlackAdapter.prototype, 'sendMessage')
      .mockResolvedValue('1764500000.000200')
    const editMessage = vi.spyOn(SlackAdapter.prototype, 'editMessage').mockResolvedValue(undefined)
    const savedDevMode = config.devMode
    config.devMode = false
    try {
      const { rpc, host } = mcpHost()
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels: [slackChannel('slack-a')],
        credentialsResolver: {
          resolve: vi.fn(
            async (): Promise<ResolvedCredentials> => ({
              slackBotToken: SLACK_TOKEN_A,
            })
          ),
        },
      })
      internals(reader).watcher = { getChannels: vi.fn(() => [editedSlackChannel('slack-a')]) }
      await initializeFromResolver(reader)
      const adapterBefore = internals(reader).adapters.get('slack:channels/slack-a')
      expect(adapterBefore).toBeInstanceOf(SlackAdapter)

      const restarting = reader.restart()
      // The hand-off is sent only once the rebuild is under way: the adapters
      // are torn down and the second auth.test is held.
      await secondAuthTestArrived.promise
      expect(internals(reader).adapters.size).toBe(0)

      const answer = await reader.handleSlackHandoff(slackFileHandoff('slack-a', 'EvRebuild1'))
      expect(answer).toEqual({ ok: true })
      await settle()
      // The job is parked on the rebuild: its queue is running, and it has
      // not reached authorize.
      const queues = internals(reader).conversationQueues
      expect(queues.size).toBe(1)
      expect([...queues.values()][0]?.running).toBe(true)
      expect(host.authorizeCount).toBe(0)
      expect(downloadAttachment).not.toHaveBeenCalled()

      releaseSecondAuthTest.resolve()
      await restarting
      await reader.flushConversationQueues()

      const rebuilt = internals(reader).adapters.get('slack:channels/slack-a')
      expect(rebuilt).toBeInstanceOf(SlackAdapter)
      expect(rebuilt).not.toBe(adapterBefore)
      expect(api.authTests).toEqual([SLACK_TOKEN_A, SLACK_TOKEN_A])
      expect(host.authorizeCount).toBe(1)
      expect(downloadAttachment).toHaveBeenCalledTimes(1)
      expect(downloadAttachment.mock.contexts[0]).toBe(rebuilt)
      expect(host.ingestCount).toBe(1)
      expect(host.createCount).toBe(1)
      const created = host.createBodies[0] as { channelAttachmentIds?: string[] }
      // The created message carries the ingested file.
      expect(created.channelAttachmentIds).toEqual(['att-1'])
      expect(JSON.stringify(host.requests)).not.toContain('channel_attachment_ingest_unavailable')
      expect(sendMessage.mock.calls.length).toBeGreaterThanOrEqual(1)
      for (const context of sendMessage.mock.contexts) {
        expect(context).toBe(rebuilt)
      }
      expect(JSON.stringify(sendMessage.mock.calls)).not.toContain(
        'channel_attachment_ingest_unavailable'
      )
      // The run's final answer reaches Slack through the rebuilt adapter.
      await vi.waitFor(() => expect(editMessage).toHaveBeenCalledTimes(1))
      expect(editMessage.mock.calls[0]?.[2]).toBe('fixture reply')
      expect(editMessage.mock.contexts[0]).toBe(rebuilt)
      // The sender's name, asked once for the one message forwarded.
      expect(api.otherPaths).toEqual(['/api/users.info'])
    } finally {
      releaseSecondAuthTest.resolve()
      config.devMode = savedDevMode
      await api.close()
    }
  })

  it('with no adapter and no rebuild a hand-off is refused before the enqueue', async () => {
    quietConsole()
    const api = await startSlackApi(() => AUTH_OK)
    const savedDevMode = config.devMode
    config.devMode = false
    try {
      const channels = [slackChannel('slack-a'), teamsChannel('teams-a')]
      const resolverError = new Error('fixture secret read failed with status 500')
      let answer: 'tokens' | 'fails' | 'no-tokens' = 'tokens'
      const resolve = vi.fn(async (cc: CommunicationChannelCRD): Promise<ResolvedCredentials> => {
        if (answer === 'fails') throw resolverError
        if (answer === 'no-tokens') return {}
        return cc.name === 'teams-a'
          ? { teamsAppPassword: ['fixture', 'teams', 'secret'].join('-') }
          : { slackBotToken: SLACK_TOKEN_A }
      })
      const { rpc, host } = mcpHost()
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels,
        credentialsResolver: { resolve },
      })
      const getChannels = vi.fn(() => [editedSlackChannel('slack-a'), teamsChannel('teams-a')])
      internals(reader).watcher = { getChannels }
      await initializeFromResolver(reader)
      expect(internals(reader).adapters.size).toBe(2)

      // A restart that cannot read a Secret tears nothing down.
      answer = 'fails'
      await expect(reader.restart()).rejects.toBe(resolverError)
      expect(getChannels).toHaveBeenCalledTimes(1)
      expect(internals(reader).adapters.size).toBe(2)

      // A restart whose Secrets hold no token builds no adapter.
      answer = 'no-tokens'
      await expect(reader.restart()).resolves.toBeUndefined()
      expect(getChannels).toHaveBeenCalledTimes(2)
      expect(internals(reader).adapters.size).toBe(0)

      const adapterForMessage = vi.spyOn(internals(reader), 'adapterForMessage')

      // Case 1 (R227): a message and a click.
      const message = await reader.handleSlackHandoff(slackMessageHandoff('slack-a', 'EvNone1'))
      const click = await reader.handleSlackHandoff(slackClickHandoff('slack-a', 'EvNone2'))
      expect(message).toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })
      expect(click).toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })

      // Case 2 (R228): a Teams message.
      const teams = await reader.handleTeamsHandoff(teamsMessageHandoff('teams-a', 'activity-1'))
      expect(teams).toEqual({ ok: false, status: 503, error: 'teams_adapter_unavailable' })

      await settle()
      expect(adapterForMessage).toHaveBeenCalledTimes(3)
      for (const result of adapterForMessage.mock.results) {
        expect(result).toEqual({ type: 'return', value: undefined })
      }
      expect(internals(reader).conversationQueues.size).toBe(0)
      expect(host.authorizeCount).toBe(0)
      expect(host.createCount).toBe(0)
      expect(api.authTests).toEqual([SLACK_TOKEN_A])
    } finally {
      config.devMode = savedDevMode
      await api.close()
    }
  })
})

describe('Slack hand-off is refused with 503 when the adapter that resolves cannot deliver', () => {
  it('case 1 (R229) · start with a failed connect: a message and a click get 503', async () => {
    quietConsole()
    const api = await startSlackApi(() => AUTH_INVALID)
    const canDeliver = vi.spyOn(SlackAdapter.prototype, 'canDeliver')
    try {
      const { rpc, host } = mcpHost()
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels: [slackChannel('slack-a')],
        credentialsResolver: {
          resolve: vi.fn(
            async (): Promise<ResolvedCredentials> => ({
              slackBotToken: SLACK_TOKEN_A,
            })
          ),
        },
      })
      await initializeFromResolver(reader)
      const adapter = internals(reader).adapters.get('slack:channels/slack-a')
      expect(adapter).toBeInstanceOf(SlackAdapter)

      const message = await reader.handleSlackHandoff(slackMessageHandoff('slack-a', 'EvStart1'))
      const click = await reader.handleSlackHandoff(slackClickHandoff('slack-a', 'EvStart2'))
      expect(message).toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })
      expect(click).toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })

      await settle()
      expect(api.authTests).toEqual([SLACK_TOKEN_A])
      expect(canDeliver).toHaveBeenCalledTimes(2)
      expect(canDeliver.mock.contexts).toEqual([adapter, adapter])
      expect(canDeliver.mock.results.map(result => result.value)).toEqual([false, false])
      expect(internals(reader).conversationQueues.size).toBe(0)
      expect(host.authorizeCount).toBe(0)
      expect(host.createCount).toBe(0)
    } finally {
      await api.close()
    }
  })

  it('case 2 (R230 a) · a restart whose connect fails completes, and a later hand-off gets 503', async () => {
    const { log } = quietConsole()
    const api = await startSlackApi((_token, index) => (index === 0 ? AUTH_OK : AUTH_INVALID))
    const canDeliver = vi.spyOn(SlackAdapter.prototype, 'canDeliver')
    const savedDevMode = config.devMode
    config.devMode = false
    try {
      const { rpc, host } = mcpHost()
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels: [slackChannel('slack-a')],
        credentialsResolver: {
          resolve: vi.fn(
            async (): Promise<ResolvedCredentials> => ({
              slackBotToken: SLACK_TOKEN_A,
            })
          ),
        },
      })
      internals(reader).watcher = { getChannels: vi.fn(() => [editedSlackChannel('slack-a')]) }
      await initializeFromResolver(reader)

      await expect(reader.restart()).resolves.toBeUndefined()
      expect(log).toHaveBeenCalledWith('[Main] Restart complete')
      const rebuilt = internals(reader).adapters.get('slack:channels/slack-a')
      expect(rebuilt).toBeInstanceOf(SlackAdapter)

      const answer = await reader.handleSlackHandoff(slackMessageHandoff('slack-a', 'EvRestart1'))
      expect(answer).toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })

      await settle()
      expect(api.authTests).toEqual([SLACK_TOKEN_A, SLACK_TOKEN_A])
      expect(canDeliver).toHaveBeenCalledTimes(1)
      expect(canDeliver.mock.contexts[0]).toBe(rebuilt)
      expect(canDeliver.mock.results[0]?.value).toBe(false)
      expect(internals(reader).conversationQueues.size).toBe(0)
      expect(host.authorizeCount).toBe(0)
      expect(host.createCount).toBe(0)
    } finally {
      config.devMode = savedDevMode
      await api.close()
    }
  })

  it('case 3 (R231) · a channel whose own adapter cannot deliver gets 503, not the default adapter', async () => {
    quietConsole()
    // slack-a sorts first, so its adapter is the Slack default; slack-b's own
    // adapter fails auth.test.
    const api = await startSlackApi(token => (token === SLACK_TOKEN_A ? AUTH_OK : AUTH_INVALID))
    const canDeliver = vi.spyOn(SlackAdapter.prototype, 'canDeliver')
    try {
      const { rpc, host } = mcpHost()
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels: [slackChannel('slack-a'), slackChannel('slack-b')],
        credentialsResolver: {
          resolve: vi.fn(
            async (cc: CommunicationChannelCRD): Promise<ResolvedCredentials> => ({
              slackBotToken: cc.name === 'slack-a' ? SLACK_TOKEN_A : SLACK_TOKEN_B,
            })
          ),
        },
      })
      await initializeFromResolver(reader)
      const defaultAdapter = internals(reader).adapters.get('slack:channels/slack-a')
      const ownAdapter = internals(reader).adapters.get('slack:channels/slack-b')
      expect(defaultAdapter).toBeInstanceOf(SlackAdapter)
      expect(ownAdapter).toBeInstanceOf(SlackAdapter)
      expect(ownAdapter).not.toBe(defaultAdapter)

      const answer = await reader.handleSlackHandoff(slackMessageHandoff('slack-b', 'EvDefault1'))
      expect(answer).toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })

      await settle()
      expect(new Set(api.authTests)).toEqual(new Set([SLACK_TOKEN_A, SLACK_TOKEN_B]))
      expect(api.authTests).toHaveLength(2)
      expect(canDeliver).toHaveBeenCalledTimes(1)
      expect(canDeliver.mock.contexts[0]).toBe(ownAdapter)
      expect(canDeliver.mock.contexts).not.toContain(defaultAdapter)
      expect(canDeliver.mock.results[0]?.value).toBe(false)
      expect(internals(reader).conversationQueues.size).toBe(0)
      expect(host.authorizeCount).toBe(0)
      expect(host.createCount).toBe(0)
      // The default adapter could have delivered: no fallback to it.
      expect(defaultAdapter!.canDeliver!()).toBe(true)
    } finally {
      await api.close()
    }
  })

  it('case 4 (R232) · a Teams adapter with a whitespace-only password gets 503', async () => {
    quietConsole()
    const canDeliver = vi.spyOn(TeamsAdapter.prototype, 'canDeliver')
    const { rpc, host } = mcpHost()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      channels: [teamsChannel('teams-a')],
      credentialsResolver: {
        resolve: vi.fn(
          async (): Promise<ResolvedCredentials> => ({
            teamsAppPassword: ' '.repeat(3),
          })
        ),
      },
    })
    await initializeFromResolver(reader)
    const adapter = internals(reader).adapters.get('teams:channels/teams-a')
    expect(adapter).toBeInstanceOf(TeamsAdapter)

    const answer = await reader.handleTeamsHandoff(teamsMessageHandoff('teams-a', 'activity-2'))
    expect(answer).toEqual({ ok: false, status: 503, error: 'teams_adapter_unavailable' })

    await settle()
    expect(canDeliver).toHaveBeenCalledTimes(1)
    expect(canDeliver.mock.contexts[0]).toBe(adapter)
    expect(canDeliver.mock.results[0]?.value).toBe(false)
    expect(internals(reader).conversationQueues.size).toBe(0)
    expect(host.authorizeCount).toBe(0)
    expect(host.createCount).toBe(0)
  })

  it('case 5 · positive control: an adapter whose connect succeeded takes the hand-off', async () => {
    quietConsole()
    const api = await startSlackApi(() => AUTH_OK)
    const canDeliver = vi.spyOn(SlackAdapter.prototype, 'canDeliver')
    const sendMessage = vi
      .spyOn(SlackAdapter.prototype, 'sendMessage')
      .mockResolvedValue('1764500000.000300')
    const editMessage = vi.spyOn(SlackAdapter.prototype, 'editMessage').mockResolvedValue(undefined)
    try {
      const { rpc, host } = mcpHost()
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels: [slackChannel('slack-a')],
        credentialsResolver: {
          resolve: vi.fn(
            async (): Promise<ResolvedCredentials> => ({
              slackBotToken: SLACK_TOKEN_A,
            })
          ),
        },
      })
      await initializeFromResolver(reader)
      const adapter = internals(reader).adapters.get('slack:channels/slack-a')

      const answer = await reader.handleSlackHandoff(slackMessageHandoff('slack-a', 'EvOk1'))
      expect(answer).toEqual({ ok: true })
      expect(internals(reader).conversationQueues.size).toBe(1)
      await reader.flushConversationQueues()

      expect(api.authTests).toEqual([SLACK_TOKEN_A])
      expect(canDeliver).toHaveBeenCalledTimes(1)
      expect(canDeliver.mock.contexts[0]).toBe(adapter)
      expect(canDeliver.mock.results[0]?.value).toBe(true)
      expect(host.authorizeCount).toBe(1)
      expect(host.createCount).toBe(1)
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(sendMessage.mock.contexts[0]).toBe(adapter)
      // The final answer edits the status message.
      await vi.waitFor(() => expect(editMessage).toHaveBeenCalledTimes(1))
      expect(editMessage.mock.calls[0]?.[2]).toBe('fixture reply')
      expect(editMessage.mock.contexts[0]).toBe(adapter)
      // The sender's name, asked once for the one message forwarded.
      expect(api.otherPaths).toEqual(['/api/users.info'])
    } finally {
      await api.close()
    }
  })
})
