import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader } from '../main'
import { RPCClient } from '../rpcClient'
import type { ChannelAdapter } from '../types'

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

function harness() {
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
    adapters: new Map([['slack', adapter]]),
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
