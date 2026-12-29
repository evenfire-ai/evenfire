import { afterEach, describe, expect, it, vi } from 'vitest'
import { config } from '../config'
import type { SlackMessageHandoff } from '../handoffServer'
import { CONVERSATION_QUEUE_FULL_NOTICE, ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message } from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

// The run of every created task ends at once (see the helper).
vi.mock('../progressClient', async () => ({
  createProgressStream: (await import('../testSupport/endedProgressStream'))
    .createEndedProgressStream,
}))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/**
 * The channel-reader accept mark (PR #1764, X1-X3): a Slack hand-off Key
 * (target, provider event id) is accepted at most once while its mark lives.
 * The mark is written only when the hand-off is accepted: after an `ok`
 * enqueue for a message, after the adapter resolves for a result click.
 */

/** mcp-host's answer to an async create (mcp-host/src/messageHandler.ts). */
const createdResponse: MessageResponse = {
  success: true,
  taskId: 'task-fixture-1',
  status: 'pending',
}

const completedResponse: MessageResponse = {
  success: true,
  status: 'completed',
  response: 'ok',
}

const SLACK_UNAVAILABLE = { ok: false, status: 503, error: 'slack_adapter_unavailable' }
const SATURATED = { ok: false, status: 429, error: 'conversation_queue_saturated' }
const MARK_TTL_MS = 10 * 60 * 1000
const MINUTE_MS = 60 * 1000
const CLICK_TOKEN = 'clickfixturetok1'

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => createdResponse),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => completedResponse),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({
      ok: true as const,
      accountId: 'account-1',
      userEmail: 'user@example.com',
    })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
    downloadWorkflowResultByRun: vi.fn(async () => ({
      success: true,
      response: 'workflow result fixture',
    })),
  }
}

function slackAdapter(): ChannelAdapter & { deliverable: boolean } {
  const adapter = {
    channelType: 'slack' as const,
    deliverable: true,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => adapter.deliverable,
    lookUpNames: noSlackNames,
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent'),
    editMessage: vi.fn(async () => undefined),
  }
  return adapter
}

type ReaderInternals = {
  processedProviderEvents: Map<string, { seenAt: number }>
  pendingApprovals: Map<string, Record<string, unknown>>
  slackMessageFromHandoff: (handoff: SlackMessageHandoff) => Message | null
  pendingApprovalKey: (msg: Message) => string
}

function internals(reader: ChannelReader): ReaderInternals {
  return reader as unknown as ReaderInternals
}

// Two channels that share one bot token, so both are bound to one adapter,
// stored under the first channel's key.
const SLACK_CHANNELS = [
  adapterTestChannel('slack', 'slack-a'),
  adapterTestChannel('slack', 'slack-b'),
]
const SLACK_ADAPTER_KEY = channelAdapterKey('slack', SLACK_CHANNELS[0])

async function harness() {
  const rpc = rpcClient()
  const adapter = slackAdapter()
  const adapters = new Map<string, ChannelAdapter>([[SLACK_ADAPTER_KEY, adapter]])
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters,
    channels: SLACK_CHANNELS,
  })
  await reader.initializeAdapters(channelCredentials(SLACK_CHANNELS, { sharedToken: true }))
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  return { rpc, adapter, adapters, reader, log, warn }
}

let seq = 0
function eventId(label: string): string {
  return `slack:T0FIXTURE:C0FIXTURE:${label}`
}

function handoff(
  channelName: string,
  providerEventId: string,
  overrides: Partial<SlackMessageHandoff> = {}
): SlackMessageHandoff {
  seq += 1
  return {
    kind: 'slack.message',
    content: 'hello team',
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId,
    providerMessageTs: `1764500000.${String(100 + seq).padStart(6, '0')}`,
    responseThreadTs: null,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: channelName,
    },
    mentionedTargetBot: false,
    ...overrides,
  }
}

function resultClick(channelName: string, providerEventId: string): SlackMessageHandoff {
  return handoff(channelName, providerEventId, {
    content: 'Download result',
    workflowRunId: 'run-fixture-1',
    slackEventKind: 'block_actions',
    mentionedTargetBot: true,
  })
}

function acceptKey(channelName: string, providerEventId: string): string {
  return `accepted:channels/${channelName}:${providerEventId}`
}

function lines(spy: { mock: { calls: unknown[][] } }, needle: string): string[] {
  return spy.mock.calls.map(call => String(call[0])).filter(line => line.includes(needle))
}

function duplicateLines(warn: { mock: { calls: unknown[][] } }): string[] {
  return lines(warn, 'Duplicate provider message ignored')
}

function providerEventLines(log: { mock: { calls: unknown[][] } }): string[] {
  return lines(log, 'Provider Event:')
}

function acceptMarks(reader: ChannelReader): string[] {
  return [...internals(reader).processedProviderEvents.keys()].filter(key =>
    key.startsWith('accepted:')
  )
}

function storePendingApproval(reader: ChannelReader): void {
  const r = internals(reader)
  const original = r.slackMessageFromHandoff(handoff('slack-a', eventId('prompt')))
  if (!original) throw new Error('fixture prompt is not a valid Slack hand-off')
  r.pendingApprovals.set(r.pendingApprovalKey(original), {
    taskId: 'task-fixture',
    requestId: 'request-fixture',
    userId: original.sender,
    channelType: original.channelType,
    channelId: original.channelId,
    originalMessage: original,
    createdAt: new Date(),
    actionToken: CLICK_TOKEN,
  })
}

describe('Slack accept mark (X1-X3)', () => {
  // S1 (R1, R34)
  it('a message is accepted once per channel', async () => {
    const { rpc, adapter, reader, log, warn } = await harness()
    awaitQueuedHandoffs(reader)
    const id = eventId('s1')

    await expect(reader.handleSlackHandoff(handoff('slack-a', id))).resolves.toEqual({ ok: true })
    await expect(reader.handleSlackHandoff(handoff('slack-b', id))).resolves.toEqual({ ok: true })
    expect(acceptMarks(reader).sort()).toEqual([acceptKey('slack-a', id), acceptKey('slack-b', id)])
    expect(duplicateLines(warn)).toEqual([])

    await expect(reader.handleSlackHandoff(handoff('slack-a', id))).resolves.toEqual({ ok: true })
    await expect(reader.handleSlackHandoff(handoff('slack-b', id))).resolves.toEqual({ ok: true })

    // One job per channel: the repeats ran no job.
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(duplicateLines(warn)).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey('slack-a', id)}`,
      `[Main] Duplicate provider message ignored: ${acceptKey('slack-b', id)}`,
    ])
    // Liveness witness: the two accepted hand-offs entered handleMessages.
    expect(providerEventLines(log)).toHaveLength(2)
    // Each accepted copy got its final answer: one edit of its status message.
    await vi.waitFor(() => expect(adapter.editMessage).toHaveBeenCalledTimes(2))
    expect(vi.mocked(adapter.editMessage!).mock.calls.map(call => call[2])).toEqual(['ok', 'ok'])
  })

  // S4 (R14-R16)
  it('a repeated click is delivered once; a new click is a new key', async () => {
    const { rpc, adapter, reader, warn } = await harness()
    const first = resultClick('slack-a', eventId('trigger-1'))

    await expect(reader.handleSlackHandoff(first)).resolves.toEqual({ ok: true })
    await vi.waitFor(() => expect(adapter.sendMessage).toHaveBeenCalledTimes(1))
    await expect(reader.handleSlackHandoff({ ...first })).resolves.toEqual({ ok: true })
    // The download call starts synchronously inside handleSlackHandoff, so a
    // second delivery would already be counted here.
    expect(rpc.downloadWorkflowResultByRun).toHaveBeenCalledTimes(1)
    expect(duplicateLines(warn)).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey('slack-a', first.providerEventId)}`,
    ])

    await expect(
      reader.handleSlackHandoff(resultClick('slack-a', eventId('trigger-2')))
    ).resolves.toEqual({ ok: true })
    expect(rpc.downloadWorkflowResultByRun).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(adapter.sendMessage).toHaveBeenCalledTimes(2))
    expect(vi.mocked(adapter.sendMessage).mock.calls.map(call => call[1])).toEqual([
      'workflow result fixture',
      'workflow result fixture',
    ])
  })

  // S4, approval click through the enqueue path
  it('a repeated approval click reaches the approve call once; a new click is a new key', async () => {
    const { rpc, reader, warn } = await harness()
    awaitQueuedHandoffs(reader)
    storePendingApproval(reader)
    const click = handoff('slack-a', eventId('approve-1'), { content: `tool:a:${CLICK_TOKEN}` })

    await expect(reader.handleSlackHandoff(click)).resolves.toEqual({ ok: true })
    expect(rpc.sendApproval).toHaveBeenCalledTimes(1)
    await expect(reader.handleSlackHandoff({ ...click })).resolves.toEqual({ ok: true })
    expect(rpc.sendApproval).toHaveBeenCalledTimes(1)
    expect(duplicateLines(warn)).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey('slack-a', click.providerEventId)}`,
    ])

    storePendingApproval(reader)
    await expect(
      reader.handleSlackHandoff(
        handoff('slack-a', eventId('approve-2'), { content: `tool:a:${CLICK_TOKEN}` })
      )
    ).resolves.toEqual({ ok: true })
    expect(rpc.sendApproval).toHaveBeenCalledTimes(2)
  })

  // MS-7: a click refused for a missing adapter writes no mark, so Slack's
  // retry of that click is delivered once the adapter is back.
  it('a click refused for a missing adapter is delivered on its retry', async () => {
    const { rpc, adapter, adapters, reader, warn } = await harness()
    const click = resultClick('slack-a', eventId('trigger-retry'))
    adapters.delete(SLACK_ADAPTER_KEY)

    await expect(reader.handleSlackHandoff(click)).resolves.toEqual(SLACK_UNAVAILABLE)
    expect(acceptMarks(reader)).toEqual([])
    expect(rpc.downloadWorkflowResultByRun).not.toHaveBeenCalled()

    adapters.set(SLACK_ADAPTER_KEY, adapter)
    await expect(reader.handleSlackHandoff({ ...click })).resolves.toEqual({ ok: true })
    expect(rpc.downloadWorkflowResultByRun).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(adapter.sendMessage).toHaveBeenCalledTimes(1))
    expect(acceptMarks(reader)).toEqual([acceptKey('slack-a', click.providerEventId)])
    expect(duplicateLines(warn)).toEqual([])
  })

  // D1: the mark check runs before any adapter check.
  it('a repeat of an accepted message is answered ok while the adapter cannot deliver', async () => {
    const { rpc, adapter, reader, warn } = await harness()
    awaitQueuedHandoffs(reader)
    const accepted = handoff('slack-a', eventId('d1-message'))
    await expect(reader.handleSlackHandoff(accepted)).resolves.toEqual({ ok: true })

    adapter.deliverable = false
    await expect(reader.handleSlackHandoff({ ...accepted })).resolves.toEqual({ ok: true })
    expect(duplicateLines(warn)).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey('slack-a', accepted.providerEventId)}`,
    ])
    // Liveness witness: the adapter check is live for a Key with no mark.
    await expect(
      reader.handleSlackHandoff(handoff('slack-a', eventId('d1-fresh')))
    ).resolves.toEqual(SLACK_UNAVAILABLE)
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
  })

  // D1, click branch
  it('a repeat of an accepted click is answered ok while the adapter is missing', async () => {
    const { rpc, adapter, adapters, reader, warn } = await harness()
    const click = resultClick('slack-a', eventId('d1-click'))
    await expect(reader.handleSlackHandoff(click)).resolves.toEqual({ ok: true })
    await vi.waitFor(() => expect(adapter.sendMessage).toHaveBeenCalledTimes(1))

    adapters.delete(SLACK_ADAPTER_KEY)
    await expect(reader.handleSlackHandoff({ ...click })).resolves.toEqual({ ok: true })
    expect(duplicateLines(warn)).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey('slack-a', click.providerEventId)}`,
    ])
    await expect(
      reader.handleSlackHandoff(resultClick('slack-a', eventId('d1-click-fresh')))
    ).resolves.toEqual(SLACK_UNAVAILABLE)
    expect(rpc.downloadWorkflowResultByRun).toHaveBeenCalledTimes(1)
  })

  // S7 (R7, R9, R13)
  it('a saturated queue writes no mark', async () => {
    const saved = {
      depth: config.perConversationQueueMaxDepth,
      total: config.conversationQueueMaxTotal,
    }
    config.perConversationQueueMaxDepth = 1
    config.conversationQueueMaxTotal = 256
    try {
      const { rpc, adapter, reader, log } = await harness()
      let release: (() => void) | undefined
      const held = eventId('s7-held')
      vi.mocked(rpc.authorizeProviderMessage!).mockImplementation(async identity => {
        if (identity.providerEventId === held) {
          await new Promise<void>(resolve => {
            release = resolve
          })
        }
        return { authorized: true }
      })

      await expect(reader.handleSlackHandoff(handoff('slack-a', held))).resolves.toEqual({
        ok: true,
      })
      await vi.waitFor(() => expect(release).toBeDefined())
      const refused = handoff('slack-a', eventId('s7-refused'))
      await expect(reader.handleSlackHandoff(refused)).resolves.toEqual(SATURATED)
      const notices = vi
        .mocked(adapter.sendMessage)
        .mock.calls.filter(call => call[1] === CONVERSATION_QUEUE_FULL_NOTICE)
      expect(notices).toHaveLength(1)
      expect(acceptMarks(reader)).toEqual([acceptKey('slack-a', held)])

      release!()
      await reader.flushConversationQueues()
      await expect(reader.handleSlackHandoff({ ...refused })).resolves.toEqual({ ok: true })
      await reader.flushConversationQueues()
      expect(acceptMarks(reader).sort()).toEqual(
        [acceptKey('slack-a', held), acceptKey('slack-a', refused.providerEventId)].sort()
      )
      // Witness: the Key refused by the full queue ran its job after the drain.
      expect(
        providerEventLines(log).filter(line => line.includes(refused.providerEventId))
      ).toHaveLength(1)
    } finally {
      config.perConversationQueueMaxDepth = saved.depth
      config.conversationQueueMaxTotal = saved.total
    }
  })

  // S13 (R28, R36)
  it("the mark outlives Slack's last retry", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = new Date('2026-12-01T10:00:00.000Z').getTime()
    const { rpc, reader, log, warn } = await harness()
    awaitQueuedHandoffs(reader)
    const control = handoff('slack-a', eventId('s13-control'))
    const key = handoff('slack-a', eventId('s13-key'))

    vi.setSystemTime(t0 - 2 * MINUTE_MS)
    await expect(reader.handleSlackHandoff(control)).resolves.toEqual({ ok: true })
    vi.setSystemTime(t0)
    await expect(reader.handleSlackHandoff(key)).resolves.toEqual({ ok: true })
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)

    // Slack's last retry comes at about 6 minutes.
    vi.setSystemTime(t0 + 6 * MINUTE_MS)
    await expect(reader.handleSlackHandoff({ ...key })).resolves.toEqual({ ok: true })
    expect(duplicateLines(warn)).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey('slack-a', key.providerEventId)}`,
    ])

    // At +9 min the sweep removes the control mark (11 min old) and keeps K.
    vi.setSystemTime(t0 + 9 * MINUTE_MS)
    await reader.pollCycle()
    expect(acceptMarks(reader)).toEqual([acceptKey('slack-a', key.providerEventId)])

    vi.setSystemTime(t0 + MARK_TTL_MS + 1)
    await reader.pollCycle()
    expect(acceptMarks(reader)).toEqual([])
    await expect(reader.handleSlackHandoff({ ...key })).resolves.toEqual({ ok: true })
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(3)
    expect(duplicateLines(warn)).toHaveLength(1)
    expect(providerEventLines(log).filter(line => line.includes(key.providerEventId))).toHaveLength(
      2
    )
  })
})
