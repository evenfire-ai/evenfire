import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { config } from '../config'
import type { SlackHandoffResponse, SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import type { ChannelAdapter, Message, ProviderIdentity } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

/**
 * M-CR · the channel-reader accept mark model (PR #1764, X1-X3).
 *
 * A real ChannelReader with an rpcClient fake whose authorizations
 * fc.scheduler() releases in any order, so jobs, twins and repeats interleave.
 * The reference model keeps the live accept marks: a Slack hand-off is
 * accepted iff its Key (target, provider event id) has no live mark, the
 * adapter check passes and the conversation queue has room. It replaces the
 * dedupe and mention model of handoffDedupe.model.test.ts and keeps its
 * invariants: the mention notice, the approval handlers, one authorization per
 * accepted message and one forward per authorized non-command.
 */

const MENTION_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'
const DUPLICATE_PREFIX = '[Main] Duplicate provider message ignored: accepted:'
const MARK_TTL_MS = 10 * 60 * 1000
const MINUTE_MS = 60 * 1000
const QUEUE_DEPTH = 1
const SEED = 1764201
const NUM_RUNS = 200

const TARGETS = ['slack-a', 'slack-b'] as const
/** A small Key pool, so repeats, twins and re-acceptance after a sweep are common. */
const EVENT_IDS = ['e1', 'e2'] as const
const HOST_ANSWERS = ['ok', 'retryable', 'throw'] as const
const ADAPTER_STATES = ['deliverable', 'notDeliverable', 'absent'] as const
const ADVANCE_MINUTES = [3, 6, 11] as const

/**
 * Fixed, labelled contents. The reference model classifies a delivery by its
 * label, never by calling the production recognisers. `downloadClick` is a
 * workflow result button: a hand-off with a `workflowRunId`.
 */
const CONTENTS = {
  chat: { text: 'hello bot', isCommand: false },
  toolCommand: { text: '/approve', isCommand: true },
  workflowCommand: { text: '/deny my-workflow', isCommand: true },
  notACommand: { text: '/deny always', isCommand: false },
  downloadClick: { text: 'Download result', isCommand: false },
} as const
type ContentLabel = keyof typeof CONTENTS

type Target = (typeof TARGETS)[number]
type EventId = (typeof EVENT_IDS)[number]
type HostAnswer = (typeof HOST_ANSWERS)[number]
type AdapterState = (typeof ADAPTER_STATES)[number]

type Outcome = 'accepted' | 'markRefused' | 'unavailable' | 'saturated'

type Delivery = {
  seq: number
  target: Target
  eventId: EventId
  label: ContentLabel
  mentioned: boolean
  authorized: boolean
  hostAnswer: HostAnswer
  adapterState: AdapterState
  outcome: Outcome
}

type Model = {
  deliveries: Delivery[]
  /** Live accept marks: Key -> the time it was accepted. */
  live: Map<string, number>
  now: number
  adapterState: AdapterState
  swept: number
  reacceptedAfterSweep: number
  everSwept: Set<string>
  /** Mark refusals that came while the accepted copy's job was not yet authorized (R11). */
  refusedWhileJobPending: number
}

const UNAVAILABLE: SlackHandoffResponse = {
  ok: false,
  status: 503,
  error: 'slack_adapter_unavailable',
}
const SATURATED: SlackHandoffResponse = {
  ok: false,
  status: 429,
  error: 'conversation_queue_saturated',
}

const completedResponse: MessageResponse = { success: true, status: 'completed', response: 'ok' }
const retryableResponse: MessageResponse = {
  success: false,
  error: {
    code: 'HOST_UNAVAILABLE',
    message: 'mcp-host is unavailable',
    retryable: true,
    provider: 'unknown',
  },
}

function markKey(target: string, eventId: string): string {
  return `accepted:channels/${target}:slack:T0FIXTURE:C0FIXTURE:${eventId}`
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
  /** Keys whose authorization the scheduler has released, one entry per answer. */
  readonly authorizationsAnswered: string[] = []
  maxPendingAuthorizations = 0
  readonly handlerSeqs: number[] = []
  readonly forwardedSeqs: number[] = []
  readonly downloadSeqs: number[] = []
  /** Index of the first console.warn call of this run. */
  private readonly warnStart = vi.mocked(console.warn).mock.calls.length
  /** The authorization answer of each accepted Key, set when it is accepted. */
  readonly authorizedFor = new Map<string, boolean>()
  readonly hostAnswerFor = new Map<number, HostAnswer>()
  readonly adapter: ChannelAdapter & { deliverable: boolean }
  readonly adapters: Map<string, ChannelAdapter>
  readonly reader: ChannelReader

  constructor(readonly scheduler: fc.Scheduler) {
    const rpc: NonNullable<ChannelReaderOptions['rpcClient']> = {
      healthCheck: vi.fn(async () => true),
      sendMessage: vi.fn(async (message: Message) => {
        const seq = seqFromTs(message.messageId)
        this.forwardedSeqs.push(seq)
        const answer = this.hostAnswerFor.get(seq)
        if (answer === 'throw') throw new Error('mcp-host request failed')
        return answer === 'retryable' ? retryableResponse : completedResponse
      }),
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
      downloadWorkflowResultByRun: vi.fn(async (message: Message) => {
        this.downloadSeqs.push(seqFromTs(message.messageId))
        return { success: true, response: 'workflow result fixture' }
      }),
      authorizeProviderMessage: vi.fn((identity: ProviderIdentity) => {
        this.authorizeCalls.push(identity)
        const key = markKey(
          identity.providerTarget?.communicationChannelName ?? '',
          identity.providerEventId.split(':').at(-1) ?? ''
        )
        const authorized = this.authorizedFor.get(key) ?? false
        const answer = scheduler.schedule(
          Promise.resolve(
            authorized ? { authorized } : { authorized, reason: 'unresolved' as const }
          ),
          `authorize ${identity.providerTarget?.communicationChannelName} ${identity.providerEventId}`
        )
        this.maxPendingAuthorizations = Math.max(this.maxPendingAuthorizations, scheduler.count())
        return answer.then(value => {
          this.authorizationsAnswered.push(key)
          return value
        })
      }),
    }
    const adapter = {
      channelType: 'slack' as const,
      deliverable: true,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => adapter.deliverable,
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (_channelId: string, content: string, replyTo?: string) => {
        this.sent.push({ threadTs: replyTo, content })
        return `sent-${this.sent.length}`
      }),
      editMessage: vi.fn(async () => undefined),
    }
    this.adapter = adapter
    this.adapters = new Map<string, ChannelAdapter>([['slack', adapter]])
    this.reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: this.adapters,
    })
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

  duplicateLines(): string[] {
    return vi
      .mocked(console.warn)
      .mock.calls.slice(this.warnStart)
      .map(call => String(call[0]))
      .filter(line => line.startsWith(DUPLICATE_PREFIX))
  }

  acceptMarks(): string[] {
    const processed = (this.reader as unknown as { processedProviderEvents: Map<string, unknown> })
      .processedProviderEvents
    return [...processed.keys()].filter(key => key.startsWith('accepted:')).sort()
  }
}

class DeliverCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    private readonly target: Target,
    private readonly eventId: EventId,
    private readonly label: ContentLabel,
    private readonly mentioned: boolean,
    private readonly authorized: boolean,
    private readonly hostAnswer: HostAnswer
  ) {}

  // No precondition: a twin or a repeat may arrive while the first copy's job
  // still waits on its authorization (R11).
  check(): boolean {
    return true
  }

  async run(model: Model, real: Real): Promise<void> {
    const key = markKey(this.target, this.eventId)
    const seq = model.deliveries.length
    const isClick = this.label === 'downloadClick'
    const handoff: SlackMessageHandoff = {
      kind: 'slack.message',
      content: CONTENTS[this.label].text,
      // One sender per event id, so two senders can wait on authorization at once.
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
      ...(isClick ? { workflowRunId: 'run-fixture-1', slackEventKind: 'block_actions' } : {}),
    }
    real.hostAnswerFor.set(seq, this.hostAnswer)
    // The queue worker may ask for the authorization before the hand-off
    // returns, so the answer is set first. A Key with no live mark has no job
    // pending (sweeps run only after a settle), so this never changes the
    // answer of a job already queued.
    if (!model.live.has(key) && !isClick) real.authorizedFor.set(key, this.authorized)
    const answer = await real.reader.handleSlackHandoff(handoff)

    // Reference: the mark check comes first (D1), then the adapter check of
    // the branch, then the queue (messages only).
    let outcome: Outcome
    if (model.live.has(key)) {
      outcome = 'markRefused'
      expect(answer, `delivery ${seq}`).toEqual({ ok: true })
      const acceptedMessages = model.deliveries.filter(
        d =>
          d.outcome === 'accepted' &&
          d.label !== 'downloadClick' &&
          markKey(d.target, d.eventId) === key
      ).length
      const answered = real.authorizationsAnswered.filter(k => k === key).length
      if (answered < acceptedMessages) model.refusedWhileJobPending += 1
    } else if (isClick ? model.adapterState === 'absent' : model.adapterState !== 'deliverable') {
      outcome = 'unavailable'
      expect(answer, `delivery ${seq}`).toEqual(UNAVAILABLE)
    } else if (isClick) {
      outcome = 'accepted'
      expect(answer, `delivery ${seq}`).toEqual({ ok: true })
    } else {
      // Whether the queue has room depends on how far the scheduler let the
      // jobs run; both answers are legal and the mark must follow the answer.
      expect([{ ok: true }, SATURATED], `delivery ${seq}`).toContainEqual(answer)
      outcome = answer.ok ? 'accepted' : 'saturated'
    }
    if (outcome === 'accepted') {
      if (model.everSwept.has(key)) model.reacceptedAfterSweep += 1
      model.live.set(key, model.now)
    }
    model.deliveries.push({
      seq,
      target: this.target,
      eventId: this.eventId,
      label: this.label,
      mentioned: this.mentioned,
      authorized: this.authorized,
      hostAnswer: this.hostAnswer,
      adapterState: model.adapterState,
      outcome,
    })
    // S-a, L2: the real marks equal the reference marks after every hand-off.
    expect(real.acceptMarks(), `marks after delivery ${seq}`).toEqual([...model.live.keys()].sort())
  }

  toString(): string {
    return `Deliver(${this.target},${this.eventId},${this.label},${this.mentioned ? 'mentioned' : 'bare'},${this.authorized ? 'authorized' : 'unauthorized'},${this.hostAnswer})`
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

/** Release every authorization until the conversation queues are drained. */
async function settle(real: Real): Promise<void> {
  let drained = false
  const drain = real.reader.flushConversationQueues().then(() => {
    drained = true
  })
  while (!drained) {
    if (real.scheduler.count() > 0) await real.scheduler.waitAll()
    else await new Promise(resolve => setTimeout(resolve, 0))
  }
  await drain
  // Result clicks are delivered detached from the hand-off.
  await new Promise(resolve => setTimeout(resolve, 0))
}

class AdapterCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly state: AdapterState) {}

  check(model: Readonly<Model>): boolean {
    return model.adapterState !== this.state
  }

  async run(model: Model, real: Real): Promise<void> {
    // Change the adapter only between jobs, so an accepted job always meets
    // the adapter it was accepted with.
    await settle(real)
    real.adapter.deliverable = this.state === 'deliverable'
    if (this.state === 'absent') real.adapters.delete('slack')
    else real.adapters.set('slack', real.adapter)
    model.adapterState = this.state
  }

  toString(): string {
    return `Adapter(${this.state})`
  }
}

class AdvanceAndSweepCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly minutes: number) {}

  check(): boolean {
    return true
  }

  async run(model: Model, real: Real): Promise<void> {
    await settle(real)
    model.now += this.minutes * MINUTE_MS
    vi.setSystemTime(model.now)
    await real.reader.pollCycle()
    for (const [key, seenAt] of model.live) {
      if (model.now - seenAt > MARK_TTL_MS) {
        model.live.delete(key)
        model.everSwept.add(key)
        model.swept += 1
      }
    }
    expect(real.acceptMarks()).toEqual([...model.live.keys()].sort())
  }

  toString(): string {
    return `AdvanceAndSweep(+${this.minutes}m)`
  }
}

function count(values: number[], seq: number): number {
  return values.filter(value => value === seq).length
}

/** The invariants, evaluated with no authorization pending. */
function violationsAtRest(model: Model, real: Real): string[] {
  const violations: string[] = []

  // S-a, S-b, L2: the real marks are the reference marks.
  const marks = real.acceptMarks()
  const expectedMarks = [...model.live.keys()].sort()
  if (JSON.stringify(marks) !== JSON.stringify(expectedMarks)) {
    violations.push(`marks ${JSON.stringify(marks)} != ${JSON.stringify(expectedMarks)}`)
  }

  // L1, C-a: one authorization (one queue slot) per accepted message, none
  // for a copy refused by a mark, a 503 or a 429.
  const expectedAuthorized = model.deliveries
    .filter(d => d.outcome === 'accepted' && d.label !== 'downloadClick')
    .map(d => markKey(d.target, d.eventId))
    .sort()
  const actualAuthorized = real.authorizeCalls
    .map(identity =>
      markKey(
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

  // L1 for clicks: one download per accepted click.
  const noticeSeqs = real.sent
    .filter(reply => reply.content === MENTION_NOTICE)
    .map(reply => seqFromTs(reply.threadTs))
  let expectedNotices = 0
  for (const d of model.deliveries) {
    const accepted = d.outcome === 'accepted'
    const isClick = d.label === 'downloadClick'
    const acted = accepted && !isClick && d.authorized
    const isCommand = CONTENTS[d.label].isCommand
    const wantNotice = acted && isCommand && !d.mentioned ? 1 : 0
    const wantHandler = acted && isCommand && d.mentioned ? 1 : 0
    const wantDownload = accepted && isClick ? 1 : 0
    expectedNotices += wantNotice
    const got = {
      notice: count(noticeSeqs, d.seq),
      handler: count(real.handlerSeqs, d.seq),
      download: count(real.downloadSeqs, d.seq),
      forward: count(real.forwardedSeqs, d.seq),
    }
    // One forward per authorized non-command. A forward that throws is sent
    // again by the synchronous path of handleMessages, so it is at least one.
    const forwardOk =
      acted && !isCommand
        ? d.hostAnswer === 'throw'
          ? got.forward >= 1
          : got.forward === 1
        : got.forward === 0
    if (
      got.notice !== wantNotice ||
      got.handler !== wantHandler ||
      got.download !== wantDownload ||
      !forwardOk
    ) {
      violations.push(
        `delivery ${d.seq} ${JSON.stringify(d)}: got ${JSON.stringify(got)}, want notice ${wantNotice} handler ${wantHandler} download ${wantDownload}`
      )
    }
  }
  if (noticeSeqs.length !== expectedNotices) {
    violations.push(`notices ${noticeSeqs.length} != ${expectedNotices}`)
  }
  for (const seq of real.handlerSeqs) {
    if (!model.deliveries[seq]?.mentioned)
      violations.push(`unmentioned delivery ${seq} reached a handler`)
  }

  // Every mark refusal logged the duplicate line, and nothing else did.
  const refusals = model.deliveries.filter(d => d.outcome === 'markRefused').length
  const duplicates = real.duplicateLines().length
  if (duplicates !== refusals) {
    violations.push(`duplicate lines ${duplicates} != ${refusals}`)
  }
  return violations
}

class SettleCommand implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }

  async run(model: Model, real: Real): Promise<void> {
    await settle(real)
    expect(violationsAtRest(model, real)).toEqual([])
  }

  toString(): string {
    return 'Settle'
  }
}

describe('channel-reader Slack accept mark model (M-CR)', () => {
  it('accepts each Key once per mark life under any order of jobs, adapters and sweeps', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const savedDepth = config.perConversationQueueMaxDepth
    config.perConversationQueueMaxDepth = QUEUE_DEPTH
    vi.useFakeTimers({ toFake: ['Date'] })
    const deliverCommand = fc
      .tuple(
        fc.constantFrom(...TARGETS),
        fc.constantFrom(...EVENT_IDS),
        fc.constantFrom(...(Object.keys(CONTENTS) as ContentLabel[])),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom(...HOST_ANSWERS)
      )
      .map(args => new DeliverCommand(...args) as fc.AsyncCommand<Model, Real>)
    let runs = 0
    // Volume witnesses: every branch of the reference model must be exercised.
    const coverage = {
      runsWithConcurrentAuthorizations: 0,
      markRefusals: 0,
      markRefusalsWhileAdapterCannotDeliver: 0,
      markRefusalsWhileFirstJobPending: 0,
      clickMarkRefusals: 0,
      unavailable503: 0,
      saturated429: 0,
      acceptedClicks: 0,
      marksSwept: 0,
      reacceptedAfterSweep: 0,
      eventIdsAcceptedOnBothTargets: 0,
      notices: 0,
      handlerEntries: 0,
      forwards: 0,
      retryableForwards: 0,
      throwingForwards: 0,
      unauthorizedAccepted: 0,
    }
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands(
            [
              // Listed three times so hand-offs outnumber the other commands.
              deliverCommand,
              deliverCommand,
              deliverCommand,
              fc
                .constantFrom(...ADAPTER_STATES)
                .map(state => new AdapterCommand(state) as fc.AsyncCommand<Model, Real>),
              fc
                .constantFrom(...ADVANCE_MINUTES)
                .map(m => new AdvanceAndSweepCommand(m) as fc.AsyncCommand<Model, Real>),
              fc.constant(new SettleCommand()),
              fc.constant(new ResolveOneCommand()),
            ],
            { maxCommands: 40 }
          ),
          async (s, commands) => {
            const start = new Date('2026-12-01T10:00:00.000Z').getTime()
            vi.setSystemTime(start)
            const model: Model = {
              deliveries: [],
              live: new Map(),
              now: start,
              adapterState: 'deliverable',
              swept: 0,
              reacceptedAfterSweep: 0,
              everSwept: new Set(),
              refusedWhileJobPending: 0,
            }
            const real = new Real(s)
            await fc.asyncModelRun(() => ({ model, real }), commands)
            await settle(real)
            expect(violationsAtRest(model, real)).toEqual([])
            runs += 1
            const refused = model.deliveries.filter(d => d.outcome === 'markRefused')
            if (real.maxPendingAuthorizations >= 2) coverage.runsWithConcurrentAuthorizations += 1
            coverage.markRefusals += refused.length
            coverage.markRefusalsWhileAdapterCannotDeliver += refused.filter(
              d => d.adapterState !== 'deliverable'
            ).length
            coverage.clickMarkRefusals += refused.filter(d => d.label === 'downloadClick').length
            coverage.unavailable503 += model.deliveries.filter(
              d => d.outcome === 'unavailable'
            ).length
            coverage.saturated429 += model.deliveries.filter(d => d.outcome === 'saturated').length
            coverage.acceptedClicks += model.deliveries.filter(
              d => d.outcome === 'accepted' && d.label === 'downloadClick'
            ).length
            coverage.marksSwept += model.swept
            coverage.reacceptedAfterSweep += model.reacceptedAfterSweep
            coverage.eventIdsAcceptedOnBothTargets += EVENT_IDS.filter(id =>
              TARGETS.every(target =>
                model.deliveries.some(
                  d => d.outcome === 'accepted' && d.target === target && d.eventId === id
                )
              )
            ).length
            coverage.notices += real.sent.filter(reply => reply.content === MENTION_NOTICE).length
            coverage.handlerEntries += real.handlerSeqs.length
            coverage.forwards += real.forwardedSeqs.length
            const forwardedAccepted = model.deliveries.filter(
              d =>
                d.outcome === 'accepted' &&
                d.authorized &&
                !CONTENTS[d.label].isCommand &&
                d.label !== 'downloadClick'
            )
            coverage.retryableForwards += forwardedAccepted.filter(
              d => d.hostAnswer === 'retryable'
            ).length
            coverage.throwingForwards += forwardedAccepted.filter(
              d => d.hostAnswer === 'throw'
            ).length
            coverage.unauthorizedAccepted += model.deliveries.filter(
              d => d.outcome === 'accepted' && !d.authorized && d.label !== 'downloadClick'
            ).length
            coverage.markRefusalsWhileFirstJobPending += model.refusedWhileJobPending
          }
        ),
        { numRuns: NUM_RUNS, seed: SEED }
      )
    } finally {
      vi.useRealTimers()
      config.perConversationQueueMaxDepth = savedDepth
      log.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    }
    expect(runs).toBe(NUM_RUNS)
    process.stdout.write(`[M-CR coverage] ${JSON.stringify(coverage)}\n`)
    for (const [name, value] of Object.entries(coverage)) {
      expect(value, name).toBeGreaterThan(0)
    }
  })
})
