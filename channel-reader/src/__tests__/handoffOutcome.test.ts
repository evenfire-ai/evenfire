import { afterEach, describe, expect, it, vi } from 'vitest'
import { SlackAdapter } from '../channels/slack'
import { config } from '../config'
import type {
  SlackEnrollmentHandoff,
  SlackMessageHandoff,
  TeamsMessageHandoff,
} from '../handoffServer'
import { ChannelReader } from '../main'
import { RPCClient } from '../rpcClient'
import type { ChannelAdapter, Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

// The only fakes are the mcp-host HTTP boundary (global fetch, answered by
// FakeMcpHost) and the provider adapter. ChannelReader and RPCClient are real.
const MCP_HOST_BASE_URL = `http://${['mcp-host', 'test'].join('.')}`
const TARGET = 'slack-a'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

type McpHostRequest = { path: string; async: boolean; body: unknown }

class FakeMcpHost {
  readonly requests: McpHostRequest[] = []
  authorize: () => Promise<Response> = async () => json(200, { authorized: true })
  create: () => Promise<Response> = async () =>
    json(200, { success: true, status: 'completed', response: 'done' })
  workflowResult: () => Promise<Response> = async () =>
    json(200, { success: true, response: 'Workflow result fixture' })
  confirm: () => Promise<Response> = async () => json(200, { ok: true })

  readonly fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    this.requests.push({
      path: url.pathname,
      async: url.searchParams.get('async') === 'true',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })
    switch (url.pathname) {
      case '/v1/runtime/provider-messages/authorize':
        return this.authorize()
      case '/v1/runtime/messages':
        return this.create()
      case '/v1/runtime/workflow-results/latest':
        return this.workflowResult()
      case '/v1/runtime/workflow-approval-mediums/link-sessions/confirm':
        return this.confirm()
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
}

type Sent = { channelId: string; content: string; replyTo: string | undefined }
type Ephemeral = { channelId: string; userId: string; content: string }

function harness(options: { withAdapter?: boolean } = {}) {
  const host = new FakeMcpHost()
  vi.stubGlobal('fetch', host.fetch)
  const sent: Sent[] = []
  const ephemeral: Ephemeral[] = []
  const adapter: ChannelAdapter = {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async (channelId: string, content: string, replyTo?: string) => {
      sent.push({ channelId, content, replyTo })
      return `sent-${sent.length}`
    }),
    editMessage: vi.fn(async () => undefined),
    sendEphemeral: vi.fn(async (channelId: string, userId: string, content: string) => {
      ephemeral.push({ channelId, userId, content })
    }),
  }
  const reader = new ChannelReader({
    rpcClient: new RPCClient(MCP_HOST_BASE_URL),
    notificationDeliveryClient: null,
    adapters: options.withAdapter === false ? new Map() : new Map([['slack', adapter]]),
  })
  const entries = (
    reader as unknown as {
      processedProviderEvents: Map<string, { seenAt: number; state: string }>
    }
  ).processedProviderEvents
  return { host, sent, ephemeral, adapter, reader, entries }
}

function slackHandoff(eventId: string, content = 'hello bot'): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: `slack:T0FIXTURE:C0FIXTURE:${eventId}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: null,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: TARGET,
    },
    mentionedTargetBot: true,
  }
}

function entryKey(eventId: string): string {
  return `provider:channels/${TARGET}:slack:T0FIXTURE:C0FIXTURE:${eventId}`
}

const ENROLLMENT_FAILED = 'Slack verification failed. Check that the code is active and try again.'
const ENROLLMENT_UNCONFIRMED =
  'I could not confirm whether this Slack account was linked. On the profile UI, open ' +
  'Social channels > Slack to check. If it is not linked there, request a new code and ' +
  'send it again.'

async function withProfileUiUrl(
  value: string | undefined,
  run: () => Promise<void>
): Promise<void> {
  const previous = config.profileUiUrl
  config.profileUiUrl = value
  try {
    await run()
  } finally {
    config.profileUiUrl = previous
  }
}

function errorLines(error: { mock: { calls: unknown[][] } }, msg: string): string[] {
  return error.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes(`"msg":"${msg}"`))
}

function quietLogs(): void {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
}

describe('Slack hand-off outcomes', () => {
  it('definitive outcomes answer ok and mark done', async () => {
    quietLogs()

    // R44: an unresolved sender gets one notice; the attempt is definitive.
    const unresolved = harness()
    unresolved.host.authorize = async () => json(200, { authorized: false, reason: 'unresolved' })
    await expect(
      unresolved.reader.handleSlackHandoff(slackHandoff('ev-unresolved'))
    ).resolves.toEqual({ ok: true })
    expect(unresolved.ephemeral).toHaveLength(1)
    expect(unresolved.ephemeral[0]?.userId).toBe('U0FIXTUREUSER')
    expect(unresolved.entries.get(entryKey('ev-unresolved'))?.state).toBe('done')
    expect(unresolved.host.authorizeCount).toBe(1)
    expect(unresolved.host.createCount).toBe(0)
    // The done entry skips a repeat without another authorization.
    await expect(
      unresolved.reader.handleSlackHandoff(slackHandoff('ev-unresolved'))
    ).resolves.toEqual({ ok: true })
    expect(unresolved.host.authorizeCount).toBe(1)
    expect(unresolved.ephemeral).toHaveLength(1)

    // R45: another unauthorized reason is definitive and sends no notice.
    const notLinked = harness()
    notLinked.host.authorize = async () => json(200, { authorized: false, reason: 'not_linked' })
    await expect(notLinked.reader.handleSlackHandoff(slackHandoff('ev-other'))).resolves.toEqual({
      ok: true,
    })
    expect(notLinked.entries.get(entryKey('ev-other'))?.state).toBe('done')
    expect(notLinked.host.authorizeCount).toBe(1)
    expect(notLinked.ephemeral).toHaveLength(0)

    // R47: a 400 create is definitive.
    const refused = harness()
    refused.host.create = async () => json(400, { error: 'invalid_message' })
    await expect(refused.reader.handleSlackHandoff(slackHandoff('ev-create-400'))).resolves.toEqual(
      {
        ok: true,
      }
    )
    expect(refused.entries.get(entryKey('ev-create-400'))?.state).toBe('done')
    expect(refused.host.authorizeCount).toBe(1)
    expect(refused.host.createCount).toBe(1)
    expect(refused.host.requests.find(r => r.path === '/v1/runtime/messages')?.async).toBe(true)
  })

  it('an overlapping attempt is refused in flight', async () => {
    quietLogs()
    const { host, reader, entries } = harness()
    const authorization = deferred<Response>()
    host.authorize = () => authorization.promise

    // Handoff 1 owns the entry and waits on its authorization.
    const first = reader.handleSlackHandoff(slackHandoff('ev-overlap'))
    expect(entries.get(entryKey('ev-overlap'))?.state).toBe('in_flight')
    const ownerEntry = entries.get(entryKey('ev-overlap'))

    // R53: handoff 2 for the same key is refused while handoff 1 runs.
    await expect(reader.handleSlackHandoff(slackHandoff('ev-overlap'))).resolves.toEqual({
      ok: false,
      status: 503,
      error: 'provider_event_in_flight',
    })
    // R82: the refused message left the owner's entry as it was.
    expect(entries.get(entryKey('ev-overlap'))).toBe(ownerEntry)
    expect(entries.get(entryKey('ev-overlap'))?.state).toBe('in_flight')

    // R82: handoff 3 is refused again; the entry stays in flight.
    await expect(reader.handleSlackHandoff(slackHandoff('ev-overlap'))).resolves.toEqual({
      ok: false,
      status: 503,
      error: 'provider_event_in_flight',
    })
    expect(entries.get(entryKey('ev-overlap'))).toBe(ownerEntry)
    expect(entries.get(entryKey('ev-overlap'))?.state).toBe('in_flight')
    expect(host.authorizeCount).toBe(1)
    expect(host.createCount).toBe(0)

    // Handoff 1's authorization resolves: it alone creates, answers ok, and settles done.
    authorization.resolve(json(200, { authorized: true }))
    await expect(first).resolves.toEqual({ ok: true })
    expect(host.authorizeCount).toBe(1)
    expect(host.createCount).toBe(1)
    expect(entries.get(entryKey('ev-overlap'))?.state).toBe('done')
  })
})

describe('Slack hand-off transient outcomes', () => {
  const undecidedAuthorizations: Array<[string, () => Promise<Response>]> = [
    // R41/R150: a retryable non-ok answer, even with a well-formed body.
    ['retryable non-ok answer', async () => json(503, { authorized: false, reason: 'unresolved' })],
    // R42: a throw, the 15 s timeout and an unparsable 200 body.
    [
      'request throw',
      async () => {
        throw new TypeError('fetch failed')
      },
    ],
    [
      'timeout',
      async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      },
    ],
    ['unparsable 200', async () => new Response('not json', { status: 200 })],
    // R43: mcp-host's own undecided answer.
    ['mcp-host error reason', async () => json(200, { authorized: false, reason: 'error' })],
  ]

  it.each(undecidedAuthorizations)(
    'transient authorization and create outcomes release the mark (%s)',
    async (_case, undecided) => {
      quietLogs()
      const { host, ephemeral, reader, entries } = harness()
      host.authorize = undecided

      await expect(reader.handleSlackHandoff(slackHandoff('ev-undecided'))).resolves.toEqual({
        ok: false,
        status: 503,
        error: 'transient',
      })
      expect(host.authorizeCount).toBe(1)
      expect(entries.has(entryKey('ev-undecided'))).toBe(false)
      expect(ephemeral).toHaveLength(0)
      expect(host.createCount).toBe(0)

      // Slack's retry of the same event is authorized again and runs.
      host.authorize = async () => json(200, { authorized: true })
      await expect(reader.handleSlackHandoff(slackHandoff('ev-undecided'))).resolves.toEqual({
        ok: true,
      })
      expect(host.authorizeCount).toBe(2)
      expect(host.createCount).toBe(1)
      expect(entries.get(entryKey('ev-undecided'))?.state).toBe('done')
      expect(ephemeral).toHaveLength(0)
    }
  )
})

describe('Slack hand-off transient create outcomes', () => {
  // R46: a retryable create failure leaves no task, so Slack's retry may create one.
  it.each([429, 502, 503, 504])(
    'transient authorization and create outcomes release the mark (create %i)',
    async status => {
      quietLogs()
      const { host, ephemeral, reader, entries } = harness()
      host.create = async () => json(status, { error: 'unavailable' })

      await expect(reader.handleSlackHandoff(slackHandoff('ev-create'))).resolves.toEqual({
        ok: false,
        status: 503,
        error: 'transient',
      })
      expect(host.authorizeCount).toBe(1)
      expect(host.createCount).toBe(1)
      expect(entries.has(entryKey('ev-create'))).toBe(false)
      expect(ephemeral).toHaveLength(0)

      // Slack's retry is authorized and created again.
      host.create = async () => json(200, { success: true, status: 'completed', response: 'done' })
      await expect(reader.handleSlackHandoff(slackHandoff('ev-create'))).resolves.toEqual({
        ok: true,
      })
      expect(host.authorizeCount).toBe(2)
      expect(host.createCount).toBe(2)
      expect(entries.get(entryKey('ev-create'))?.state).toBe('done')
    }
  )
})

describe('transient outcomes on the other callers', () => {
  function teamsHandoff(): TeamsMessageHandoff {
    return {
      kind: 'teams.message',
      content: 'hello',
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: '19:channel-1@thread.tacv2',
      providerConversationId: '19:channel-1@thread.tacv2;messageid=post-1',
      providerReplyToMessageId: 'post-1',
      providerChannelType: 'channel',
      providerEventId: 'teams:tenant-1:post-1:activity-1',
      providerMessageId: 'activity-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-a',
      },
    }
  }

  function telegramMessage(): Message {
    return {
      channelType: 'telegram',
      channelId: '424242',
      sender: '123456',
      content: 'list workflows',
      timestamp: new Date('2026-05-28T10:00:00.000Z'),
      messageId: '9001',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
        providerEventId: 'telegram:424242:9001',
      },
    }
  }

  it('Teams and poll callers keep their answers on a transient outcome', async () => {
    quietLogs()

    // R56, Teams hand-off: the answer stays ok; the event is not marked.
    const teams = harness()
    teams.host.authorize = async () => json(503, { error: 'unavailable' })
    await expect(teams.reader.handleTeamsHandoff(teamsHandoff())).resolves.toEqual({ ok: true })
    expect(teams.host.authorizeCount).toBe(1)
    expect(teams.host.createCount).toBe(0)
    expect(teams.entries.size).toBe(0)

    // R56, poll caller: pollCycle still returns what it polled; the event is not marked.
    const poll = harness()
    poll.host.authorize = async () => json(503, { error: 'unavailable' })
    const polled = telegramMessage()
    const telegram: ChannelAdapter = {
      channelType: 'telegram',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => [polled]),
      sendMessage: vi.fn(async () => undefined),
      editMessage: vi.fn(async () => undefined),
    }
    const pollReader = new ChannelReader({
      rpcClient: new RPCClient(MCP_HOST_BASE_URL),
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', telegram]]),
      channels: [
        {
          name: 'telegram-a',
          namespace: 'channels',
          spec: {
            hostRef: 'test-host',
            telegram: [{ channelId: '424242', chatType: 'private', userIds: ['123456'] }],
          },
        },
      ],
    })
    const pollEntries = (
      pollReader as unknown as {
        processedProviderEvents: Map<string, unknown>
      }
    ).processedProviderEvents
    await expect(pollReader.pollCycle()).resolves.toEqual([polled])
    expect(telegram.fetchMessages).toHaveBeenCalledOnce()
    expect(poll.host.authorizeCount).toBe(1)
    expect(poll.host.createCount).toBe(0)
    expect(pollEntries.size).toBe(0)
  })

  it('a refused authorization ends the event', async () => {
    quietLogs()
    const refusedLogs = (): unknown[] =>
      vi
        .mocked(console.warn)
        .mock.calls.map(call => String(call[0]))
        .filter(line => line.includes('provider_authorization_refused'))
        .map(line => JSON.parse(line))

    // R151, Slack hand-off: a 403 is definitive. The hand-off answers ok, the
    // event is done, and Slack's retry is skipped without a new authorization.
    const slack = harness()
    slack.host.authorize = async () => json(403, { error: 'forbidden' })
    await expect(slack.reader.handleSlackHandoff(slackHandoff('ev-refused'))).resolves.toEqual({
      ok: true,
    })
    expect(slack.entries.get(entryKey('ev-refused'))?.state).toBe('done')
    await expect(slack.reader.handleSlackHandoff(slackHandoff('ev-refused'))).resolves.toEqual({
      ok: true,
    })
    expect(slack.host.authorizeCount).toBe(1)
    expect(slack.host.createCount).toBe(0)
    expect(slack.sent).toHaveLength(0)
    expect(slack.ephemeral).toHaveLength(0)
    expect(refusedLogs()).toEqual([
      { level: 'warn', msg: 'provider_authorization_refused', status: 403 },
    ])

    // R150, the same input with a 503: transient, and the retry authorizes again.
    const retry = harness()
    retry.host.authorize = async () => json(503, { error: 'unavailable' })
    await expect(retry.reader.handleSlackHandoff(slackHandoff('ev-retry'))).resolves.toEqual({
      ok: false,
      status: 503,
      error: 'transient',
    })
    expect(retry.entries.has(entryKey('ev-retry'))).toBe(false)
    await expect(retry.reader.handleSlackHandoff(slackHandoff('ev-retry'))).resolves.toEqual({
      ok: false,
      status: 503,
      error: 'transient',
    })
    expect(retry.host.authorizeCount).toBe(2)
    expect(retry.host.createCount).toBe(0)

    // R155, Teams hand-off: the 403 ends the event done, with no notice.
    const teamsHost = new FakeMcpHost()
    vi.stubGlobal('fetch', teamsHost.fetch)
    teamsHost.authorize = async () => json(403, { error: 'forbidden' })
    const teamsAdapter: ChannelAdapter = {
      channelType: 'teams',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => 'teams-sent'),
      editMessage: vi.fn(async () => undefined),
    }
    const teamsReader = new ChannelReader({
      rpcClient: new RPCClient(MCP_HOST_BASE_URL),
      notificationDeliveryClient: null,
      adapters: new Map([['teams', teamsAdapter]]),
    })
    const teamsEntries = (
      teamsReader as unknown as {
        processedProviderEvents: Map<string, { state: string }>
      }
    ).processedProviderEvents
    await expect(teamsReader.handleTeamsHandoff(teamsHandoff())).resolves.toEqual({ ok: true })
    expect(teamsHost.authorizeCount).toBe(1)
    expect(teamsHost.createCount).toBe(0)
    expect([...teamsEntries.entries()]).toEqual([
      [
        'provider:channels/teams-a:teams:tenant-1:post-1:activity-1',
        expect.objectContaining({ state: 'done' }),
      ],
    ])
    expect(teamsAdapter.sendMessage).not.toHaveBeenCalled()

    // R155, poll caller: the 403 ends the polled event done, with no notice.
    const pollHost = new FakeMcpHost()
    vi.stubGlobal('fetch', pollHost.fetch)
    pollHost.authorize = async () => json(403, { error: 'forbidden' })
    const polled = telegramMessage()
    const telegram: ChannelAdapter = {
      channelType: 'telegram',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => [polled]),
      sendMessage: vi.fn(async () => undefined),
      editMessage: vi.fn(async () => undefined),
    }
    const pollReader = new ChannelReader({
      rpcClient: new RPCClient(MCP_HOST_BASE_URL),
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', telegram]]),
      channels: [
        {
          name: 'telegram-a',
          namespace: 'channels',
          spec: {
            hostRef: 'test-host',
            telegram: [{ channelId: '424242', chatType: 'private', userIds: ['123456'] }],
          },
        },
      ],
    })
    const pollEntries = (
      pollReader as unknown as {
        processedProviderEvents: Map<string, { state: string }>
      }
    ).processedProviderEvents
    await expect(pollReader.pollCycle()).resolves.toEqual([polled])
    expect(telegram.fetchMessages).toHaveBeenCalledOnce()
    expect(pollHost.authorizeCount).toBe(1)
    expect(pollHost.createCount).toBe(0)
    expect([...pollEntries.values()]).toEqual([expect.objectContaining({ state: 'done' })])
    expect(telegram.sendMessage).not.toHaveBeenCalled()
    expect(refusedLogs()).toHaveLength(3)
  })
})

describe('Slack hand-offs that report their own failures', () => {
  function enrollmentHandoff(
    overrides: Partial<SlackEnrollmentHandoff> = {}
  ): SlackEnrollmentHandoff {
    return {
      kind: 'slack.enrollment',
      nonce: 'fixture-nonce-1',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'D0FIXTURE',
      providerChannelType: 'im',
      providerChannelTitle: null,
      responseThreadTs: null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: TARGET,
      },
      ...overrides,
    } as SlackEnrollmentHandoff
  }

  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  }

  it('a workflow-result handoff answers before the delivery runs', async () => {
    quietLogs()
    const { host, sent, reader } = harness()
    const download = deferred<Response>()
    host.workflowResult = () => download.promise

    // R34: the hand-off answers while the download is still pending.
    await expect(
      reader.handleSlackHandoff({
        ...slackHandoff('ev-download'),
        workflowRunId: '11111111-2222-4333-8444-555555555555',
      })
    ).resolves.toEqual({ ok: true })
    expect(host.count('/v1/runtime/workflow-results/latest')).toBe(1)
    expect(sent).toHaveLength(0)

    // The detached delivery posts the result once the download resolves.
    download.resolve(json(200, { success: true, response: 'Workflow result fixture' }))
    await flush()
    expect(sent.map(reply => reply.content)).toEqual(['Workflow result fixture'])
    expect(host.authorizeCount).toBe(0)
    expect(host.createCount).toBe(0)

    // R35: with no adapter the hand-off still answers ok and nothing is sent.
    const noAdapter = harness({ withAdapter: false })
    await expect(
      noAdapter.reader.handleSlackHandoff({
        ...slackHandoff('ev-download-no-adapter'),
        workflowRunId: '11111111-2222-4333-8444-555555555555',
      })
    ).resolves.toEqual({ ok: true })
    await flush()
    expect(noAdapter.sent).toHaveLength(0)
    expect(noAdapter.host.requests).toHaveLength(0)
  })

  it('the enrollment handoff answers after validation and confirms once', async () => {
    quietLogs()
    const { host, sent, reader } = harness()
    const confirmation = deferred<Response>()
    host.confirm = () => confirmation.promise
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'

    // R37: the answer comes while the confirm is still pending.
    await expect(reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({ ok: true })
    expect(host.count(confirmPath)).toBe(1)
    expect(sent).toHaveLength(0)
    confirmation.resolve(json(200, { ok: true }))
    await flush()
    expect(host.count(confirmPath)).toBe(1)
    expect(sent.map(reply => reply.content)).toEqual(['Slack identity confirmed.'])

    // R38: a missing nonce answers 400 before any confirm.
    const invalid = harness()
    await expect(
      invalid.reader.handleSlackHandoff(enrollmentHandoff({ nonce: '' }))
    ).resolves.toEqual({ ok: false, status: 400, error: 'invalid_slack_enrollment_handoff' })
    // R38: a missing adapter answers 503 before any confirm.
    const noAdapter = harness({ withAdapter: false })
    await expect(noAdapter.reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({
      ok: false,
      status: 503,
      error: 'slack_adapter_unavailable',
    })
    await flush()
    expect(invalid.host.count(confirmPath)).toBe(0)
    expect(noAdapter.host.count(confirmPath)).toBe(0)
    expect(invalid.sent).toHaveLength(0)
    expect(noAdapter.sent).toHaveLength(0)

    // R39 (a): a refused confirm (mcp-host's 409 with a refusal code) still
    // gets its failure reply.
    const refused = harness()
    refused.host.confirm = async () => json(409, { ok: false, error: 'link_session_expired' })
    await expect(refused.reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({
      ok: true,
    })
    await flush()
    expect(refused.host.count(confirmPath)).toBe(1)
    expect(refused.sent.map(reply => reply.content)).toEqual([ENROLLMENT_FAILED])

    // R39 (b), superseded by R134: control-api unreachable. The detached step
    // logs and posts the neutral reply.
    await withProfileUiUrl(undefined, async () => {
      const unreachable = harness()
      const error = vi.mocked(console.error)
      error.mockClear()
      unreachable.host.confirm = async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        })
      }
      await expect(unreachable.reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({
        ok: true,
      })
      await flush()
      expect(unreachable.host.count(confirmPath)).toBe(1)
      expect(errorLines(error, 'slack_enrollment_confirm_unanswered')).toHaveLength(1)
      expect(errorLines(error, 'slack_enrollment_handoff_failed')).toHaveLength(0)
      expect(unreachable.sent.map(reply => reply.content)).toEqual([ENROLLMENT_UNCONFIRMED])
    })
  })

  it('an unanswered enrollment confirm gets the neutral reply', async () => {
    quietLogs()
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    const unreachable = async (): Promise<Response> => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      })
    }

    // R134 and R142 (unset): the confirm throws; one reply, the copy alone,
    // in the hand-off's channel and thread.
    await withProfileUiUrl(undefined, async () => {
      const thrown = harness()
      thrown.host.confirm = unreachable
      await expect(
        thrown.reader.handleSlackHandoff(
          enrollmentHandoff({ responseThreadTs: '1764500000.000200' })
        )
      ).resolves.toEqual({ ok: true })
      await flush()
      expect(thrown.host.count(confirmPath)).toBe(1)
      // Liveness witness: exactly one message was sent, and it is not the failure copy.
      expect(thrown.adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(thrown.sent).toEqual([
        { channelId: 'D0FIXTURE', content: ENROLLMENT_UNCONFIRMED, replyTo: '1764500000.000200' },
      ])
      expect(thrown.sent.map(reply => reply.content)).not.toContain(ENROLLMENT_FAILED)
    })

    // R142 (set): the copy, a space and the Slack Social channels URL.
    await withProfileUiUrl('https://profile.example.com/', async () => {
      const withUrl = harness()
      withUrl.host.confirm = unreachable
      await withUrl.reader.handleSlackHandoff(enrollmentHandoff())
      await flush()
      expect(withUrl.adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(withUrl.sent.map(reply => reply.content)).toEqual([
        `${ENROLLMENT_UNCONFIRMED} https://profile.example.com/channels/slack`,
      ])
    })

    // R136: the conversation metadata read throws before the confirm. No
    // reply, no confirm and no mark, so a later hand-off of the event confirms.
    const reading = harness()
    const readingSent: string[] = []
    const getConversationMetadata = vi
      .fn<SlackAdapter['getConversationMetadata']>()
      .mockRejectedValueOnce(new Error('conversations.info failed'))
      .mockResolvedValueOnce({ providerChannelType: 'im' })
    const slackAdapter = Object.assign(Object.create(SlackAdapter.prototype) as SlackAdapter, {
      channelType: 'slack' as const,
      getConversationMetadata,
      sendMessage: vi.fn(async (_channelId: string, content: string) => {
        readingSent.push(content)
        return 'sent'
      }),
    })
    ;(reading.reader as unknown as { adapters: Map<string, ChannelAdapter> }).adapters.set(
      'slack',
      slackAdapter
    )
    const eventId = 'slack:T0FIXTURE:D0FIXTURE:enroll-metadata'
    await expect(
      reading.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: true })
    await flush()
    // Liveness witness: the block ran and read the metadata once.
    expect(getConversationMetadata).toHaveBeenCalledTimes(1)
    expect(reading.host.count(confirmPath)).toBe(0)
    expect(readingSent).toEqual([])
    await expect(
      reading.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: true })
    await flush()
    expect(getConversationMetadata).toHaveBeenCalledTimes(2)
    expect(reading.host.count(confirmPath)).toBe(1)
    expect(readingSent).toEqual(['Slack identity confirmed.'])
  })

  it('a non-refusal confirm answer gets the neutral reply', async () => {
    quietLogs()
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    // R135, R148, R149: bodies as mcp-host answers them (producer trace in
    // rpcClient.test.ts). R147: a route-level refusal code keeps the failure copy.
    const rows: Array<[number, unknown, string]> = [
      [
        500,
        { ok: false, error: 'Workflow approval medium enrollment unavailable' },
        ENROLLMENT_UNCONFIRMED,
      ],
      [409, { ok: false, error: 'Internal Server Error' }, ENROLLMENT_UNCONFIRMED],
      [
        409,
        { ok: false, error: 'communicationchannels/slack-a not found in namespace channels' },
        ENROLLMENT_UNCONFIRMED,
      ],
      [409, { ok: false, error: 'invalid_response' }, ENROLLMENT_UNCONFIRMED],
      [403, { error: 'Runtime edge source mismatch' }, ENROLLMENT_UNCONFIRMED],
      [409, { ok: false, error: 'slack_target_not_ready' }, ENROLLMENT_FAILED],
      [409, { ok: false, error: 'medium_identity_already_bound' }, ENROLLMENT_FAILED],
    ]
    await withProfileUiUrl(undefined, async () => {
      for (const [status, body, reply] of rows) {
        const answered = harness()
        answered.host.confirm = async () => json(status, body)
        await expect(answered.reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({
          ok: true,
        })
        await flush()
        // Liveness witness: the confirm ran once and its answer was replied to.
        expect(answered.host.count(confirmPath)).toBe(1)
        expect(
          answered.sent.map(sent => sent.content),
          `${status} ${JSON.stringify(body)}`
        ).toEqual([reply])
      }
    })
  })

  it('one enrollment event is confirmed once', async () => {
    quietLogs()
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    const confirmed = 'Slack identity confirmed.'
    const eventId = 'slack:T0FIXTURE:D0FIXTURE:enroll-1'
    const duplicateLines = (): string[] =>
      vi
        .mocked(console.warn)
        .mock.calls.map(call => String(call[0]))
        .filter(line => line.includes('"msg":"slack_enrollment_duplicate_ignored"'))

    // R132: the same event handed off again after the first confirm started is
    // answered ok and starts nothing.
    const late = harness()
    const confirmation = deferred<Response>()
    late.host.confirm = () => confirmation.promise
    await expect(
      late.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: true })
    expect(late.host.count(confirmPath)).toBe(1)
    await expect(
      late.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: true })
    confirmation.resolve(json(200, { ok: true }))
    await flush()
    expect(late.host.count(confirmPath)).toBe(1)
    expect(late.sent.map(reply => reply.content)).toEqual([confirmed])
    expect(duplicateLines()).toHaveLength(1)

    // R132: two hand-offs of one event accepted while both still read the
    // conversation metadata: the second block ends before its confirm.
    const reading = harness()
    const metadata = deferred<{ providerChannelType?: string }>()
    const readingSent: string[] = []
    const slackAdapter = Object.assign(Object.create(SlackAdapter.prototype) as SlackAdapter, {
      channelType: 'slack' as const,
      getConversationMetadata: vi.fn(() => metadata.promise),
      sendMessage: vi.fn(async (_channelId: string, content: string) => {
        readingSent.push(content)
        return 'sent'
      }),
    })
    ;(reading.reader as unknown as { adapters: Map<string, ChannelAdapter> }).adapters.set(
      'slack',
      slackAdapter
    )
    await expect(
      reading.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: true })
    await expect(
      reading.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: true })
    // Liveness witness: both blocks were started and read the metadata.
    expect(slackAdapter.getConversationMetadata).toHaveBeenCalledTimes(2)
    expect(reading.host.count(confirmPath)).toBe(0)
    metadata.resolve({ providerChannelType: 'im' })
    await flush()
    expect(reading.host.count(confirmPath)).toBe(1)
    expect(readingSent).toEqual([confirmed])

    // R131: a 503 before accept writes no mark, so the retry confirms.
    const retried = harness({ withAdapter: false })
    await expect(
      retried.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })
    expect(retried.entries.size).toBe(0)
    ;(retried.reader as unknown as { adapters: Map<string, ChannelAdapter> }).adapters.set(
      'slack',
      retried.adapter
    )
    await expect(
      retried.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: true })
    await flush()
    expect(retried.host.count(confirmPath)).toBe(1)
    expect(retried.sent.map(reply => reply.content)).toEqual([confirmed])

    // R139: hand-offs without an event id have no mark and confirm every time.
    const noEventId = harness()
    await noEventId.reader.handleSlackHandoff(enrollmentHandoff())
    await noEventId.reader.handleSlackHandoff(enrollmentHandoff())
    await flush()
    expect(noEventId.host.count(confirmPath)).toBe(2)
    expect(noEventId.entries.size).toBe(0)

    // R138: the code sent again is a new event id: the confirm runs again.
    const resent = harness()
    await resent.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    await flush()
    await resent.reader.handleSlackHandoff(
      enrollmentHandoff({ providerEventId: 'slack:T0FIXTURE:D0FIXTURE:enroll-2' })
    )
    await flush()
    expect(resent.host.count(confirmPath)).toBe(2)

    // R146: one event handed off by two CommunicationChannels of one Host
    // confirms once per channel; a repeat on one of them adds none.
    const two = harness()
    const sentBy: Record<string, string[]> = { a: [], b: [] }
    const channelAdapter = (name: 'a' | 'b'): ChannelAdapter => ({
      channelType: 'slack',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (_channelId: string, content: string) => {
        sentBy[name]!.push(content)
        return 'sent'
      }),
      editMessage: vi.fn(async () => undefined),
    })
    const internals = two.reader as unknown as {
      adapters: Map<string, ChannelAdapter>
      adapterKeysByCommunicationChannel: Map<string, string>
    }
    internals.adapters.set('slack:a', channelAdapter('a'))
    internals.adapters.set('slack:b', channelAdapter('b'))
    internals.adapterKeysByCommunicationChannel.set('slack:channels/slack-a', 'slack:a')
    internals.adapterKeysByCommunicationChannel.set('slack:channels/slack-b', 'slack:b')
    const onChannel = (name: string): SlackEnrollmentHandoff =>
      enrollmentHandoff({
        providerEventId: eventId,
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: name,
        },
      })
    await two.reader.handleSlackHandoff(onChannel('slack-a'))
    await two.reader.handleSlackHandoff(onChannel('slack-b'))
    await flush()
    const confirmRefs = (): unknown[] =>
      two.host.requests
        .filter(request => request.path === confirmPath)
        .map(
          request => (request.body as { communicationChannelRef: string }).communicationChannelRef
        )
    expect(confirmRefs()).toEqual(['channels/slack-a', 'channels/slack-b'])
    expect(sentBy).toEqual({ a: [confirmed], b: [confirmed] })
    await expect(two.reader.handleSlackHandoff(onChannel('slack-a'))).resolves.toEqual({
      ok: true,
    })
    await flush()
    expect(confirmRefs()).toHaveLength(2)
    expect(sentBy).toEqual({ a: [confirmed], b: [confirmed] })
    // The repeat on slack-a was refused at accept.
    expect(duplicateLines()).toHaveLength(2)

    // The marks are done entries keyed by the receiving channel and event id.
    expect(late.entries.get(`enrollment:channels/${TARGET}:${eventId}`)?.state).toBe('done')
    expect([...two.entries.entries()]).toEqual([
      [`enrollment:channels/slack-a:${eventId}`, expect.objectContaining({ state: 'done' })],
      [`enrollment:channels/slack-b:${eventId}`, expect.objectContaining({ state: 'done' })],
    ])
  })
})
