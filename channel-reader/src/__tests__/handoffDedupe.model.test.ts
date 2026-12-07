import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import type { ChannelAdapter, Message, ProviderIdentity } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const MENTION_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'

const TARGETS = ['slack-a', 'slack-b'] as const
const EVENT_IDS = ['e1', 'e2', 'e3'] as const

/**
 * Fixed, labelled contents. The reference model classifies a delivery by its
 * label, never by calling the production recognisers.
 */
const CONTENTS = {
  chat: { text: 'hello bot', isCommand: false },
  toolCommand: { text: '/approve', isCommand: true },
  workflowCommand: { text: '/deny my-workflow', isCommand: true },
  notACommand: { text: '/deny always', isCommand: false },
} as const
type ContentLabel = keyof typeof CONTENTS

type Target = (typeof TARGETS)[number]
type EventId = (typeof EVENT_IDS)[number]

type Delivery = {
  seq: number
  target: Target
  eventId: EventId
  label: ContentLabel
  mentioned: boolean
  authorized: boolean
  /** Reference model: first delivery of (target, event id), so it must be processed. */
  processed: boolean
}

type Model = {
  deliveries: Delivery[]
  delivered: Set<string>
  inFlight: Set<string>
}

const completedResponse: MessageResponse = { success: true, status: 'completed', response: 'ok' }

function deliveryKey(target: string, eventId: string): string {
  return `${target}|${eventId}`
}

function messageTs(seq: number): string {
  return `${1764500000 + seq}.000100`
}

function seqFromTs(ts: string | undefined): number {
  return Number.parseInt(String(ts).split('.')[0]!, 10) - 1764500000
}

class Real {
  readonly sent: Array<{ threadTs: string | undefined; content: string }> = []
  readonly authorizeCalls: ProviderIdentity[] = []
  /** Most authorizations waiting at once, to show that the scheduler reordered them. */
  maxPendingAuthorizations = 0
  readonly inFlight: Array<Promise<unknown>> = []
  readonly handlerSeqs: number[] = []
  readonly forwardedSeqs: number[] = []
  /**
   * The answer for each (target, event id). The queue worker asks for the
   * authorization after the hand-off returned, so it is set per delivery.
   */
  readonly authorizedFor = new Map<string, boolean>()
  readonly reader: ChannelReader

  constructor(readonly scheduler: fc.Scheduler) {
    const rpc: NonNullable<ChannelReaderOptions['rpcClient']> = {
      healthCheck: vi.fn(async () => true),
      sendMessage: vi.fn(async (message: Message) => {
        this.forwardedSeqs.push(seqFromTs(message.messageId))
        return completedResponse
      }),
      getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
      getTaskResult: vi.fn(async () => completedResponse),
      sendApproval: vi.fn(async () => ({ success: true })),
      sendDenial: vi.fn(async () => ({ success: true })),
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
      // The scheduler decides when each authorization answers, which walks the
      // await between the dedupe check and the dedupe mark.
      authorizeProviderMessage: vi.fn((identity: ProviderIdentity) => {
        this.authorizeCalls.push(identity)
        const authorized =
          this.authorizedFor.get(
            deliveryKey(
              identity.providerTarget?.communicationChannelName ?? '',
              identity.providerEventId.split(':').at(-1) ?? ''
            )
          ) ?? false
        // A refused sender is refused with reason 'unresolved', as
        // RPCClient.authorizeProviderMessage reports it (src/rpcClient.ts).
        const answer = scheduler.schedule(
          Promise.resolve(
            authorized ? { authorized } : { authorized, reason: 'unresolved' as const }
          ),
          `authorize ${identity.providerTarget?.communicationChannelName} ${identity.providerEventId}`
        )
        this.maxPendingAuthorizations = Math.max(this.maxPendingAuthorizations, scheduler.count())
        return answer
      }),
    }
    const adapter: ChannelAdapter = {
      channelType: 'slack',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (_channelId, content, replyTo) => {
        this.sent.push({ threadTs: replyTo, content })
        return `sent-${this.sent.length}`
      }),
      editMessage: vi.fn(async () => undefined),
    }
    this.reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })
    bindChannelsToMediumAdapters(this.reader)
    const internals = this.reader as unknown as {
      handleApprovalCommand: (msg: Message, ...rest: unknown[]) => Promise<void>
      workflowApprovalCoordinator: {
        handleDecisionCommand: (msg: Message, ...rest: unknown[]) => Promise<void>
      }
    }
    const handleApprovalCommand = internals.handleApprovalCommand.bind(this.reader)
    internals.handleApprovalCommand = async (msg, ...rest) => {
      this.handlerSeqs.push(seqFromTs(msg.messageId))
      return handleApprovalCommand(msg, ...rest)
    }
    const coordinator = internals.workflowApprovalCoordinator
    const handleDecisionCommand = coordinator.handleDecisionCommand.bind(coordinator)
    coordinator.handleDecisionCommand = async (msg, ...rest) => {
      this.handlerSeqs.push(seqFromTs(msg.messageId))
      return handleDecisionCommand(msg, ...rest)
    }
  }
}

class DeliverCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    private readonly target: Target,
    private readonly eventId: EventId,
    private readonly label: ContentLabel,
    private readonly mentioned: boolean,
    private readonly authorized: boolean
  ) {}

  // A second delivery of the same (target, event id) while the first still
  // waits on its authorization is excluded: both pass the dedupe check before
  // either marks it. That gap is pre-existing and outside this model; on the
  // production path the approval reader marks the event before the hand-off.
  check(model: Readonly<Model>): boolean {
    return !model.inFlight.has(deliveryKey(this.target, this.eventId))
  }

  async run(model: Model, real: Real): Promise<void> {
    const key = deliveryKey(this.target, this.eventId)
    const seq = model.deliveries.length
    model.deliveries.push({
      seq,
      target: this.target,
      eventId: this.eventId,
      label: this.label,
      mentioned: this.mentioned,
      authorized: this.authorized,
      processed: !model.delivered.has(key),
    })
    model.delivered.add(key)
    model.inFlight.add(key)

    const handoff: SlackMessageHandoff = {
      kind: 'slack.message',
      content: CONTENTS[this.label].text,
      // One sender per event id. The per-conversation FIFO (conversationQueueKey
      // in src/main.ts) runs one sender's messages one at a time, so two
      // senders are needed for two authorizations to wait at once.
      providerUserId: this.eventId === 'e2' ? 'U0FIXTUREUSER2' : 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'C0FIXTURE',
      providerEventId: `slack:T0FIXTURE:C0FIXTURE:${this.eventId}`,
      providerMessageTs: messageTs(seq),
      responseThreadTs: messageTs(seq),
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: this.target,
      },
      mentionedTargetBot: this.mentioned,
    }
    // A repeat is never authorized, so only the first delivery's answer is read.
    if (model.deliveries[seq]!.processed) real.authorizedFor.set(key, this.authorized)
    real.inFlight.push(real.reader.handleSlackHandoff(handoff))
  }

  toString(): string {
    return `Deliver(${this.target},${this.eventId},${this.label},${this.mentioned ? 'mentioned' : 'bare'},${this.authorized ? 'authorized' : 'unauthorized'})`
  }
}

class ResolveOneCommand implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }

  async run(_model: Model, real: Real): Promise<void> {
    if (real.scheduler.count() > 0) await real.scheduler.waitOne()
  }

  toString(): string {
    return 'ResolveOne'
  }
}

/**
 * A hand-off returns once its message is queued on the per-conversation FIFO
 * (`enqueueConversationMessage` in src/main.ts); the queue worker asks for the
 * authorization later, one message at a time. Release every authorization the
 * workers ask for until the queues are drained.
 */
async function settle(model: Model, real: Real): Promise<void> {
  let drained = false
  const drain = Promise.all(real.inFlight)
    .then(() => real.reader.flushConversationQueues())
    .then(() => {
      drained = true
    })
  while (!drained) {
    if (real.scheduler.count() > 0) await real.scheduler.waitAll()
    else await new Promise(resolve => setTimeout(resolve, 0))
  }
  await drain
  model.inFlight.clear()
}

function count(values: number[], seq: number): number {
  return values.filter(value => value === seq).length
}

/** The invariants, evaluated with no authorization pending. */
function violationsAtRest(model: Model, real: Real): string[] {
  const violations: string[] = []

  // A delivery to one target never suppresses a delivery to another, and a
  // repeat of one (target, event id) is authorized once.
  const expectedAuthorized = model.deliveries
    .filter(d => d.processed)
    .map(d => deliveryKey(d.target, d.eventId))
    .sort()
  const actualAuthorized = real.authorizeCalls
    .map(identity =>
      deliveryKey(
        identity.providerTarget?.communicationChannelName ?? '',
        identity.providerEventId.split(':').at(-1) ?? ''
      )
    )
    .sort()
  if (JSON.stringify(actualAuthorized) !== JSON.stringify(expectedAuthorized)) {
    violations.push(
      `authorizations ${JSON.stringify(actualAuthorized)} != ${JSON.stringify(expectedAuthorized)}`
    )
  }

  const noticeSeqs = real.sent
    .filter(reply => reply.content === MENTION_NOTICE)
    .map(reply => seqFromTs(reply.threadTs))
  let expectedNotices = 0
  for (const d of model.deliveries) {
    const acted = d.processed && d.authorized
    const isCommand = CONTENTS[d.label].isCommand
    const wantNotice = acted && isCommand && !d.mentioned ? 1 : 0
    const wantHandler = acted && isCommand && d.mentioned ? 1 : 0
    const wantForward = acted && !isCommand ? 1 : 0
    expectedNotices += wantNotice
    const got = {
      notice: count(noticeSeqs, d.seq),
      handler: count(real.handlerSeqs, d.seq),
      forward: count(real.forwardedSeqs, d.seq),
    }
    if (got.notice !== wantNotice || got.handler !== wantHandler || got.forward !== wantForward) {
      violations.push(
        `delivery ${d.seq} ${JSON.stringify(d)}: got ${JSON.stringify(got)}, want notice ${wantNotice} handler ${wantHandler} forward ${wantForward}`
      )
    }
  }
  // One notice per target that received a bare command, and no approval
  // decided by a command that did not mention the bot.
  if (noticeSeqs.length !== expectedNotices) {
    violations.push(`notices ${noticeSeqs.length} != ${expectedNotices}`)
  }
  for (const seq of real.handlerSeqs) {
    if (!model.deliveries[seq]?.mentioned)
      violations.push(`unmentioned delivery ${seq} reached a handler`)
  }
  return violations
}

class SettleCommand implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }

  async run(model: Model, real: Real): Promise<void> {
    await settle(model, real)
    expect(violationsAtRest(model, real)).toEqual([])
  }

  toString(): string {
    return 'Settle'
  }
}

describe('channel-reader hand-off dedupe and mention model', () => {
  it('keeps per-target dedupe, the mention notice and the approval handlers consistent under any authorization order', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let runs = 0
    let deliveriesChecked = 0
    // Volume witnesses: every invariant above must have been exercised.
    const coverage = {
      runsWithConcurrentAuthorizations: 0,
      droppedRepeats: 0,
      eventIdsDeliveredToBothTargets: 0,
      notices: 0,
      handlerEntries: 0,
      forwards: 0,
      unauthorizedDeliveries: 0,
    }
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands(
            [
              fc
                .tuple(
                  fc.constantFrom(...TARGETS),
                  fc.constantFrom(...EVENT_IDS),
                  fc.constantFrom(...(Object.keys(CONTENTS) as ContentLabel[])),
                  fc.boolean(),
                  fc.boolean()
                )
                .map(args => new DeliverCommand(...args) as fc.AsyncCommand<Model, Real>),
              fc.constant(new SettleCommand()),
              fc.constant(new ResolveOneCommand()),
            ],
            { maxCommands: 30 }
          ),
          async (s, commands) => {
            const model: Model = { deliveries: [], delivered: new Set(), inFlight: new Set() }
            const real = new Real(s)
            await fc.asyncModelRun(() => ({ model, real }), commands)
            await settle(model, real)
            expect(violationsAtRest(model, real)).toEqual([])
            runs += 1
            deliveriesChecked += model.deliveries.length
            if (real.maxPendingAuthorizations >= 2) coverage.runsWithConcurrentAuthorizations += 1
            coverage.droppedRepeats += model.deliveries.filter(d => !d.processed).length
            coverage.eventIdsDeliveredToBothTargets += EVENT_IDS.filter(id =>
              TARGETS.every(target => model.delivered.has(deliveryKey(target, id)))
            ).length
            coverage.notices += real.sent.filter(reply => reply.content === MENTION_NOTICE).length
            coverage.handlerEntries += real.handlerSeqs.length
            coverage.forwards += real.forwardedSeqs.length
            coverage.unauthorizedDeliveries += model.deliveries.filter(
              d => d.processed && !d.authorized
            ).length
          }
        ),
        { numRuns: 200 }
      )
    } finally {
      log.mockRestore()
      warn.mockRestore()
    }
    expect(runs).toBe(200)
    expect(deliveriesChecked).toBeGreaterThan(0)
    for (const [name, value] of Object.entries(coverage)) {
      expect(value, name).toBeGreaterThan(0)
    }
  })
})

/**
 * A10: a ChannelReader resolves a CommunicationChannel only to the adapter bound to it. The
 * readers in this file are built without initialize(), so this binds every CommunicationChannel
 * the tests use to its medium's adapter, the adapter the removed default fallback returned.
 */
function bindChannelsToMediumAdapters(reader: unknown): void {
  const internals = reader as {
    adapters: Map<string, unknown>
    adapterKeysByCommunicationChannel: Map<string, string>
  }
  const names = ['slack-a', 'slack-b']
  for (const medium of ['telegram', 'slack', 'teams', 'email']) {
    if (!internals.adapters.has(medium)) continue
    for (const name of names) {
      internals.adapterKeysByCommunicationChannel.set(`${medium}:channels/${name}`, medium)
    }
  }
}
