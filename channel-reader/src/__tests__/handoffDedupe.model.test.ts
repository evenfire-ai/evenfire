import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { SlackAdapter } from '../channels/slack'
import type { SlackEnrollmentHandoff, SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions, type ToolApprovalActionMode } from '../main'
import { type MessageResponse, RPCClient } from '../rpcClient'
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
  nextAuthorized = true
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
      // The scheduler decides when each authorization answers, which walks the
      // await between the dedupe check and the dedupe mark.
      authorizeProviderMessage: vi.fn((identity: ProviderIdentity) => {
        this.authorizeCalls.push(identity)
        const answer = scheduler.schedule(
          Promise.resolve({ authorized: this.nextAuthorized }),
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

  // A second delivery of the same (target, event id) may arrive while the
  // first still waits on its authorization. channel-reader marks the event in
  // flight before that wait, so the second is refused and never authorized:
  // every delivery after the first of a (target, event id) is not processed.
  check(): boolean {
    return true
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

    const handoff: SlackMessageHandoff = {
      kind: 'slack.message',
      content: CONTENTS[this.label].text,
      providerUserId: 'U0FIXTUREUSER',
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
    real.nextAuthorized = this.authorized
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

async function settle(model: Model, real: Real): Promise<void> {
  while (real.scheduler.count() > 0) await real.scheduler.waitAll()
  await Promise.all(real.inFlight)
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
            const model: Model = { deliveries: [], delivered: new Set() }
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

// ---------------------------------------------------------------------------
// I5 dedupe marks under transient and definitive outcomes (PR01 X5-X9).
//
// ChannelReader and RPCClient are real. The only fakes are the mcp-host HTTP
// boundary (global fetch) and the Slack adapter. fc.scheduler() decides when
// every authorization, create and status post answers, against new hand-offs of
// the same event.
// ---------------------------------------------------------------------------

const MARK_EVENT_IDS = ['m1', 'm2'] as const
type MarkEventId = (typeof MARK_EVENT_IDS)[number]

const AUTHORIZE_ANSWERS = [
  'authorized',
  'unresolved',
  'other',
  'error',
  'nonOk',
  'unparsable',
  'throw',
  'hang',
] as const
type AuthorizeAnswer = (typeof AUTHORIZE_ANSWERS)[number]

const CREATE_ANSWERS = [
  'taskId',
  'http429',
  'http502',
  'http503',
  'http504',
  'http400',
  'http500',
  'hang',
  'acceptedThenTimeout',
] as const
type CreateAnswer = (typeof CREATE_ANSWERS)[number]

const RETRY_NUMS = [undefined, 0, 1, 2, 3] as const

type Plan = {
  authorize: AuthorizeAnswer
  create: CreateAnswer
  statusPostThrows: boolean
}

type AttemptKind = 'owner' | 'refused' | 'skipped'

type Attempt = {
  seq: number
  eventId: MarkEventId
  kind: AttemptKind
  plan: Plan
  /** Reference model: the outcome an owner's plan must end in. */
  expected: 'handled' | 'transient' | null
  answer?: unknown
  done: boolean
  authorizeArrivals: number
  createArrivals: number
}

type MarkModel = { attempts: Attempt[] }

const MARK_TARGET = 'slack-a'
const MARK_BASE_URL = ['http://mcp-host', 'test'].join('.')

function markKey(eventId: string): string {
  return `provider:channels/${MARK_TARGET}:slack:T0FIXTURE:C0FIXTURE:${eventId}`
}

/** Written from C0/X7/X8/X9 without calling production code. */
function expectedOwnerOutcome(plan: Plan): 'handled' | 'transient' {
  switch (plan.authorize) {
    case 'unresolved':
    case 'other':
      return 'handled'
    case 'error':
    case 'nonOk':
    case 'unparsable':
    case 'throw':
    case 'hang':
      return 'transient'
    case 'authorized':
      break
  }
  switch (plan.create) {
    case 'taskId':
    case 'http400':
    case 'http500':
      return 'handled'
    case 'http429':
    case 'http502':
    case 'http503':
    case 'http504':
    case 'hang':
    case 'acceptedThenTimeout':
      return 'transient'
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function timeoutError(): DOMException {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError')
}

type Entry = { seenAt: number; state: 'in_flight' | 'done' }

class MarkReal {
  readonly reader: ChannelReader
  readonly entries: Map<string, Entry>
  readonly settles: Array<{ key: string; outcome: string }> = []
  readonly attemptsBySeq = new Map<number, Attempt>()
  /** The open owner per event, if any. */
  readonly openOwner = new Map<MarkEventId, Attempt>()
  /** I9 at the fake mcp-host: the task admitted for each event. */
  readonly admittedTask = new Map<MarkEventId, string>()
  readonly mintedTasks = new Map<MarkEventId, number>()
  readonly receivedTaskIds = new Map<MarkEventId, Set<string>>()
  readonly violations: string[] = []
  readonly inFlight: Array<Promise<unknown>> = []
  pending = 0
  maxScheduled = 0
  statusPostThrows = 0
  syncResubmits = 0

  constructor(readonly scheduler: fc.Scheduler) {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      this.fetch(input, init)
    )
    const adapter: ChannelAdapter = {
      channelType: 'slack',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      // The status post of the progress flow. A falsy message id ends the flow
      // before any progress stream opens; a throw sends it to the sync re-submit.
      sendMessage: vi.fn((_channelId: string, _content: string, replyTo?: string) => {
        const attempt = this.attemptsBySeq.get(seqFromTs(replyTo))
        if (!attempt) throw new Error(`status post for an unknown delivery ${replyTo}`)
        return this.schedule(`status ${attempt.seq}`, () => {
          if (attempt.plan.statusPostThrows) {
            this.statusPostThrows += 1
            throw new Error('status post failed')
          }
          return ''
        })
      }),
      editMessage: vi.fn(async () => undefined),
    }
    this.reader = new ChannelReader({
      rpcClient: new RPCClient(MARK_BASE_URL),
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })
    const internals = this.reader as unknown as {
      processedProviderEvents: Map<string, Entry>
      settleProviderEvent: (key: string, outcome: string) => void
    }
    this.entries = internals.processedProviderEvents
    const settle = internals.settleProviderEvent.bind(this.reader)
    internals.settleProviderEvent = (key, outcome) => {
      this.settles.push({ key, outcome })
      return settle(key, outcome)
    }
  }

  private schedule<T>(label: string, produce: () => T): Promise<T> {
    const answer = this.scheduler.schedule(Promise.resolve(), label).then(produce)
    this.maxScheduled = Math.max(this.maxScheduled, this.scheduler.count())
    return answer
  }

  private ownerFor(eventId: string, what: string): Attempt | undefined {
    const owner = this.openOwner.get(eventId as MarkEventId)
    if (!owner) this.violations.push(`${what} for ${eventId} with no open owner`)
    return owner
  }

  private async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input))
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (url.pathname === '/v1/runtime/provider-messages/authorize') {
      const eventId = String(body.providerIdentity?.providerEventId).split(':').at(-1)!
      const owner = this.ownerFor(eventId, 'authorize')
      if (!owner) throw new Error('authorize without owner')
      // S-4: one attempt past the I5 check per key; a refused or skipped
      // hand-off never reaches the authorization.
      owner.authorizeArrivals += 1
      if (owner.authorizeArrivals > 1) {
        this.violations.push(`owner ${owner.seq} authorized ${owner.authorizeArrivals} times`)
      }
      return this.schedule(`authorize ${owner.seq}`, () => this.authorizeAnswer(owner.plan))
    }
    if (url.pathname === '/v1/runtime/messages') {
      const attempt = this.attemptsBySeq.get(seqFromTs(body.messageId))
      if (!attempt) throw new Error(`create for an unknown delivery ${body.messageId}`)
      if (this.openOwner.get(attempt.eventId) !== attempt) {
        this.violations.push(`create ${attempt.seq} from an attempt that is not the open owner`)
      }
      attempt.createArrivals += 1
      const isAsync = url.searchParams.get('async') === 'true'
      if (!isAsync) {
        // The sync re-submit after a failed status post: mcp-host attaches it
        // to the admitted task (I9) and answers at once.
        this.syncResubmits += 1
        const taskId = this.admit(attempt.eventId)
        return jsonResponse(200, { success: true, status: 'pending', taskId })
      }
      return this.schedule(`create ${attempt.seq}`, () => this.createAnswer(attempt))
    }
    throw new Error(`unexpected mcp-host request ${url.pathname}`)
  }

  private authorizeAnswer(plan: Plan): Response {
    switch (plan.authorize) {
      case 'authorized':
        return jsonResponse(200, { authorized: true })
      case 'unresolved':
        return jsonResponse(200, { authorized: false, reason: 'unresolved' })
      case 'other':
        return jsonResponse(200, { authorized: false, reason: 'not_linked' })
      case 'error':
        return jsonResponse(200, { authorized: false, reason: 'error' })
      case 'nonOk':
        return jsonResponse(503, { authorized: false, reason: 'unresolved' })
      case 'unparsable':
        return new Response('not json', { status: 200 })
      case 'throw':
        throw new TypeError('fetch failed')
      case 'hang':
        throw timeoutError()
    }
  }

  /** I9: one task per event inside the record lifetime; a repeat gets its id. */
  private admit(eventId: MarkEventId): string {
    const prior = this.admittedTask.get(eventId)
    if (prior) return prior
    const minted = (this.mintedTasks.get(eventId) ?? 0) + 1
    this.mintedTasks.set(eventId, minted)
    const taskId = `task-${eventId}-${minted}`
    this.admittedTask.set(eventId, taskId)
    return taskId
  }

  private createAnswer(attempt: Attempt): Response {
    const status = /^http(\d+)$/.exec(attempt.plan.create)?.[1]
    if (status) return jsonResponse(Number(status), { error: 'create failed' })
    if (attempt.plan.create === 'hang') throw timeoutError()
    const taskId = this.admit(attempt.eventId)
    if (attempt.plan.create === 'acceptedThenTimeout') throw timeoutError()
    const received = this.receivedTaskIds.get(attempt.eventId) ?? new Set<string>()
    received.add(taskId)
    this.receivedTaskIds.set(attempt.eventId, received)
    return jsonResponse(200, { success: true, status: 'pending', taskId })
  }

  deliver(model: MarkModel, eventId: MarkEventId, retryNum: number | undefined, plan: Plan): void {
    const seq = model.attempts.length
    const key = markKey(eventId)
    const before = this.entries.get(key)
    const handoff = {
      kind: 'slack.message',
      content: 'hello bot',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'C0FIXTURE',
      providerEventId: `slack:T0FIXTURE:C0FIXTURE:${eventId}`,
      providerMessageTs: messageTs(seq),
      responseThreadTs: messageTs(seq),
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: MARK_TARGET,
      },
      mentionedTargetBot: true,
      ...(retryNum === undefined ? {} : { slackRetryNum: retryNum }),
    } as SlackMessageHandoff
    const kind: AttemptKind =
      before === undefined ? 'owner' : before.state === 'in_flight' ? 'refused' : 'skipped'
    const attempt: Attempt = {
      seq,
      eventId,
      kind,
      plan,
      expected: kind === 'owner' ? expectedOwnerOutcome(plan) : null,
      done: false,
      authorizeArrivals: 0,
      createArrivals: 0,
    }
    model.attempts.push(attempt)
    this.attemptsBySeq.set(seq, attempt)
    if (kind === 'owner') this.openOwner.set(eventId, attempt)
    const settlesBefore = this.settles.length

    this.pending += 1
    const answer = this.reader.handleSlackHandoff(handoff)

    // Everything up to the first await ran synchronously: the I5 check and mark.
    const after = this.entries.get(key)
    if (kind === 'owner') {
      if (after === undefined || after.state !== 'in_flight') {
        this.violations.push(`owner ${seq} did not mark its event in flight`)
      }
    } else if (after !== before || after?.state !== before?.state) {
      // R82: a refused or skipped hand-off leaves its key's entry as it was.
      this.violations.push(`${kind} ${seq} changed the entry of ${eventId}`)
    }
    if (kind !== 'owner' && this.settles.length !== settlesBefore) {
      this.violations.push(`${kind} ${seq} ran the settle`)
    }

    this.inFlight.push(
      answer.then(
        value => {
          attempt.answer = value
          attempt.done = true
          this.pending -= 1
          if (this.openOwner.get(eventId) === attempt) this.openOwner.delete(eventId)
        },
        error => {
          attempt.answer = { threw: String(error) }
          attempt.done = true
          this.pending -= 1
          if (this.openOwner.get(eventId) === attempt) this.openOwner.delete(eventId)
        }
      )
    )
  }
}

async function drainMarks(real: MarkReal): Promise<void> {
  let idle = 0
  for (;;) {
    if (real.scheduler.count() > 0) {
      idle = 0
      await real.scheduler.waitAll()
      continue
    }
    await new Promise(resolve => setImmediate(resolve))
    if (real.scheduler.count() > 0) continue
    if (real.pending === 0) break
    idle += 1
    if (idle > 100) throw new Error(`${real.pending} hand-off(s) never answered`)
  }
  await Promise.all(real.inFlight)
}

/** The invariants, evaluated at rest: nothing scheduled, every hand-off answered. */
function markViolationsAtRest(model: MarkModel, real: MarkReal): string[] {
  const violations = [...real.violations]

  // S-7: every attempt settled; no entry is left in flight.
  for (const [key, entry] of real.entries) {
    if (entry.state === 'in_flight') violations.push(`entry ${key} left in_flight`)
  }

  for (const attempt of model.attempts) {
    let want: unknown
    if (attempt.kind === 'refused') {
      want = { ok: false, status: 503, error: 'provider_event_in_flight' }
    } else if (attempt.kind === 'skipped' || attempt.expected === 'handled') {
      want = { ok: true }
    } else {
      // L-1: a transient end answers 503 so Slack retries.
      want = { ok: false, status: 503, error: 'transient' }
    }
    if (JSON.stringify(attempt.answer) !== JSON.stringify(want)) {
      violations.push(
        `attempt ${attempt.seq} (${attempt.kind}, ${JSON.stringify(attempt.plan)}) answered ${JSON.stringify(attempt.answer)}, want ${JSON.stringify(want)}`
      )
    }
    if (attempt.kind !== 'owner' && (attempt.authorizeArrivals > 0 || attempt.createArrivals > 0)) {
      violations.push(`${attempt.kind} ${attempt.seq} reached mcp-host`)
    }
  }

  for (const eventId of MARK_EVENT_IDS) {
    const key = markKey(eventId)
    const owners = model.attempts.filter(a => a.eventId === eventId && a.kind === 'owner')
    // R82: the settle runs once per owner and never for a refused or skipped hand-off.
    const settles = real.settles.filter(settle => settle.key === key)
    if (settles.length !== owners.length) {
      violations.push(`${eventId}: ${settles.length} settles for ${owners.length} owners`)
    }
    // L-1: a transient last owner leaves no entry; a definitive one leaves done.
    const last = owners.at(-1)
    const entry = real.entries.get(key)
    if (!last && entry) violations.push(`${eventId}: entry without an owner`)
    if (last?.expected === 'transient' && entry) {
      violations.push(`${eventId}: transient owner ${last.seq} left an entry`)
    }
    if (last?.expected === 'handled' && entry?.state !== 'done') {
      violations.push(`${eventId}: definitive owner ${last.seq} left ${JSON.stringify(entry)}`)
    }
    // S-3: at most one task per event, and the reader only ever saw that one.
    if ((real.mintedTasks.get(eventId) ?? 0) > 1) violations.push(`${eventId}: two tasks minted`)
    if ((real.receivedTaskIds.get(eventId)?.size ?? 0) > 1) {
      violations.push(`${eventId}: CR received two task ids`)
    }
  }
  return violations
}

class MarkDeliverCommand implements fc.AsyncCommand<MarkModel, MarkReal> {
  constructor(
    private readonly eventId: MarkEventId,
    private readonly retryNum: number | undefined,
    private readonly plan: Plan
  ) {}

  check(): boolean {
    return true
  }

  async run(model: MarkModel, real: MarkReal): Promise<void> {
    real.deliver(model, this.eventId, this.retryNum, this.plan)
  }

  toString(): string {
    return `Deliver(${this.eventId},retry=${this.retryNum},${JSON.stringify(this.plan)})`
  }
}

class MarkResolveOneCommand implements fc.AsyncCommand<MarkModel, MarkReal> {
  check(): boolean {
    return true
  }

  async run(_model: MarkModel, real: MarkReal): Promise<void> {
    if (real.scheduler.count() > 0) await real.scheduler.waitOne()
  }

  toString(): string {
    return 'ResolveOne'
  }
}

class MarkSettleCommand implements fc.AsyncCommand<MarkModel, MarkReal> {
  check(): boolean {
    return true
  }

  async run(model: MarkModel, real: MarkReal): Promise<void> {
    await drainMarks(real)
    expect(markViolationsAtRest(model, real)).toEqual([])
  }

  toString(): string {
    return 'Settle'
  }
}

describe('channel-reader I5 marks under transient and definitive outcomes', () => {
  it('settles every attempt, refuses overlaps and releases transient events under any answer order', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let runs = 0
    // Volume witnesses: every invariant above must have been exercised.
    const coverage = {
      runsWithConcurrentAnswers: 0,
      owners: 0,
      refusedInFlight: 0,
      skippedDone: 0,
      transientOwners: 0,
      definitiveOwners: 0,
      ownersAfterATransientOwner: 0,
      creates: 0,
      statusPostThrows: 0,
      syncResubmits: 0,
    }
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands(
            [
              fc
                .tuple(
                  fc.constantFrom(...MARK_EVENT_IDS),
                  fc.constantFrom(...RETRY_NUMS),
                  // Weighted so that enough attempts reach the create and the status post.
                  fc.oneof(
                    { arbitrary: fc.constant<AuthorizeAnswer>('authorized'), weight: 7 },
                    { arbitrary: fc.constantFrom(...AUTHORIZE_ANSWERS), weight: 8 }
                  ),
                  fc.oneof(
                    { arbitrary: fc.constant<CreateAnswer>('taskId'), weight: 4 },
                    { arbitrary: fc.constantFrom(...CREATE_ANSWERS), weight: 9 }
                  ),
                  fc.boolean()
                )
                .map(
                  ([eventId, retryNum, authorize, create, statusPostThrows]) =>
                    new MarkDeliverCommand(eventId, retryNum, {
                      authorize,
                      create,
                      statusPostThrows,
                    }) as fc.AsyncCommand<MarkModel, MarkReal>
                ),
              fc.constant(new MarkSettleCommand()),
              fc.constant(new MarkResolveOneCommand()),
            ],
            { maxCommands: 30 }
          ),
          async (s, commands) => {
            const model: MarkModel = { attempts: [] }
            const real = new MarkReal(s)
            try {
              await fc.asyncModelRun(() => ({ model, real }), commands)
              await drainMarks(real)
              expect(markViolationsAtRest(model, real)).toEqual([])
            } finally {
              vi.unstubAllGlobals()
            }
            runs += 1
            if (real.maxScheduled >= 2) coverage.runsWithConcurrentAnswers += 1
            const owners = model.attempts.filter(a => a.kind === 'owner')
            coverage.owners += owners.length
            coverage.refusedInFlight += model.attempts.filter(a => a.kind === 'refused').length
            coverage.skippedDone += model.attempts.filter(a => a.kind === 'skipped').length
            coverage.transientOwners += owners.filter(a => a.expected === 'transient').length
            coverage.definitiveOwners += owners.filter(a => a.expected === 'handled').length
            for (const eventId of MARK_EVENT_IDS) {
              const forEvent = owners.filter(a => a.eventId === eventId)
              coverage.ownersAfterATransientOwner += forEvent.filter(
                (_a, index) => index > 0 && forEvent[index - 1]!.expected === 'transient'
              ).length
            }
            coverage.creates += owners.reduce((sum, a) => sum + a.createArrivals, 0)
            coverage.statusPostThrows += real.statusPostThrows
            coverage.syncResubmits += real.syncResubmits
          }
        ),
        { numRuns: 200 }
      )
    } finally {
      log.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    }
    expect(runs).toBe(200)
    for (const [name, value] of Object.entries(coverage)) {
      expect(value, name).toBeGreaterThan(0)
    }
  })

  it('settles synchronously: the mark changes in the same tick as the call (E295)', () => {
    const reader = new ChannelReader({
      rpcClient: new RPCClient(MARK_BASE_URL),
      notificationDeliveryClient: null,
      adapters: new Map(),
    })
    const internals = reader as unknown as {
      processedProviderEvents: Map<string, Entry>
      settleProviderEvent: (key: string, outcome: string) => unknown
    }
    const handledKey = markKey('sync-handled')
    const transientKey = markKey('sync-transient')
    internals.processedProviderEvents.set(handledKey, { seenAt: 0, state: 'in_flight' })
    internals.processedProviderEvents.set(transientKey, { seenAt: 0, state: 'in_flight' })

    // No await between the call and the reads: a settle with an await inside
    // would return a promise and leave both entries in flight here.
    expect(internals.settleProviderEvent(handledKey, 'handled')).toBeUndefined()
    expect(internals.processedProviderEvents.get(handledKey)?.state).toBe('done')
    expect(internals.settleProviderEvent(transientKey, 'transient')).toBeUndefined()
    expect(internals.processedProviderEvents.has(transientKey)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// PR #1764 round 1 mechanism model (S110): the TTL sweep (X101) against
// running attempts, and the enrollment confirm mark (X102).
//
// ChannelReader and RPCClient are real. The fakes are the mcp-host HTTP
// boundary (global fetch), the Slack adapter and Date.now. fc.scheduler()
// decides when every mcp-host answer and every conversation metadata read
// arrives; a Sweep command advances the clock and runs the provider event
// sweep between any two answers.
//
// The reference model keeps, per mark key, whether an attempt runs, whether a
// done entry is live (and since when), or whether the key is free. It is
// written from C3/C4 of the fix spec, never from production state: a key is
// free only after its attempt settled transient or its done entry aged out.
// Per enrollment event it keeps when the confirm call started; a second
// confirm while that mark lives breaks K-101.
// ---------------------------------------------------------------------------

const R1_TARGET = 'slack-a'
const R1_BASE_URL = ['http://mcp-host', 'test'].join('.')
const R1_TTL_MS = 10 * 60 * 1000
const R1_START_MS = Date.parse('2026-12-03T10:00:00.000Z')
const R1_MESSAGE_EVENT_IDS = ['r1', 'r2'] as const
type R1MessageEventId = (typeof R1_MESSAGE_EVENT_IDS)[number]
/** Tool-approval clicks (X105): their own event ids, one approval card each. */
const R1_CLICK_EVENT_IDS = ['k1', 'k2'] as const
type R1ClickEventId = (typeof R1_CLICK_EVENT_IDS)[number]
const R1_APPROVED_REPLY = 'Approved. Processing...'
/** A 16-character action token, the only shape the reader parses as a click. */
function r1ClickToken(eventId: string): string {
  return `clicktoken000-${eventId}`
}
const R1_NO_PENDING_REPLY =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'
/**
 * Authorize answers by HTTP status: 200 authorizes, 403 is a definitive
 * refusal (R151), 503 is retryable (R150).
 */
const R1_AUTHORIZE_STATUSES = [200, 403, 503] as const
type R1AuthorizeStatus = (typeof R1_AUTHORIZE_STATUSES)[number]
/** Clock steps of a Sweep: inside the TTL, and past it. */
const R1_SWEEP_STEPS_MS = [60 * 1000, R1_TTL_MS + 1] as const

type R1KeyState = { kind: 'running'; seq: number } | { kind: 'done'; at: number }

type R1Attempt = {
  seq: number
  key: string
  kind: 'message' | 'click'
  eventId: string
  role: 'owner' | 'refused' | 'skipped'
  status: R1AuthorizeStatus
  answer?: unknown
  done: boolean
}

/** Enrollment hand-offs: two event ids, or none (no mark, R139). */
const R1_ENROLLMENT_EVENT_IDS = ['e1', 'e2', null] as const
type R1EnrollmentEventId = (typeof R1_ENROLLMENT_EVENT_IDS)[number]

type R1Enrollment = {
  eventId: R1EnrollmentEventId
  /** The reference mark was live when the hand-off arrived. */
  refusedAtAccept: boolean
  answer?: unknown
}

type R1Model = {
  attempts: R1Attempt[]
  /** Reference state per mark key; an absent key is free. */
  keys: Map<string, R1KeyState>
  enrollments: R1Enrollment[]
  /** Enrollment mark key -> clock of the confirm call that started it. */
  enrollMarks: Map<string, number>
}

function r1EmptyModel(): R1Model {
  return { attempts: [], keys: new Map(), enrollments: [], enrollMarks: new Map() }
}

function r1MessageKey(eventId: string): string {
  return `provider:channels/${R1_TARGET}:slack:T0FIXTURE:C0FIXTURE:${eventId}`
}

function r1EnrollmentKey(eventId: string): string {
  return `enrollment:channels/${R1_TARGET}:slack:T0FIXTURE:D0FIXTURE:${eventId}`
}

/** C4 S-107: a retryable authorize status releases the event; any other ends it. */
function r1ExpectedOutcome(status: R1AuthorizeStatus): 'handled' | 'transient' {
  return status === 503 ? 'transient' : 'handled'
}

class R1Real {
  readonly reader: ChannelReader
  readonly entries: Map<string, Entry>
  readonly violations: string[] = []
  readonly inFlight: Array<Promise<unknown>> = []
  readonly attemptsBySeq = new Map<number, R1Attempt>()
  /** The entry object each owner wrote, to check S-104 at its settle. */
  readonly ownerEntry = new Map<number, Entry>()
  /** Running attempts per mark key, counted at the real attempt (S-101). */
  readonly running = new Map<string, number>()
  readonly settles: Array<{ key: string; outcome: string; at: number }> = []
  /** The delivery whose attempt last started per mark key; it calls authorize next. */
  readonly startedSeq = new Map<string, number>()
  clock = R1_START_MS
  pending = 0
  maxScheduled = 0
  sweeps = 0
  sweepsWithRunningAttempt = 0
  /** Keys whose done entry the reference model aged out, until an owner takes them. */
  readonly agedOut = new Set<string>()
  ownersAfterAgedOut = 0
  /** The entry each enrollment mark wrote, to check that X102 never replaces one. */
  readonly enrollEntry = new Map<string, Entry>()
  /** Enrollment keys whose reference mark aged out, until a confirm takes them. */
  readonly enrollAgedOut = new Set<string>()
  metadataReads = 0
  keyedConfirms = 0
  unkeyedConfirms = 0
  confirmsAfterAgedMark = 0
  /**
   * Approve calls are answered outside the scheduler: they stay held until
   * every hand-off has answered, so a hand-off that waits on one is caught
   * (L-104).
   */
  readonly heldApprovals: Array<{ eventId: string; release: () => void }> = []
  /** Approve calls per click event id (R116). */
  readonly approveCalls = new Map<string, number>()
  releasedApprovals = 0
  approvedReplies = 0
  noPendingReplies = 0
  clicksAnsweredWhileApproveHeld = 0

  constructor(
    readonly scheduler: fc.Scheduler,
    readonly model: R1Model
  ) {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      this.fetch(input, init)
    )
    vi.spyOn(Date, 'now').mockImplementation(() => this.clock)
    // A SlackAdapter instance, so the enrollment block reads the conversation
    // metadata (scheduled) before its confirm.
    const adapter = Object.assign(Object.create(SlackAdapter.prototype) as SlackAdapter, {
      channelType: 'slack' as const,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      // A falsy status message id ends the progress flow after its create.
      sendMessage: vi.fn(async (_channelId: string, content: string) => {
        if (content === R1_APPROVED_REPLY) this.approvedReplies += 1
        if (content === R1_NO_PENDING_REPLY) this.noPendingReplies += 1
        return ''
      }),
      editMessage: vi.fn(async () => undefined),
      getConversationMetadata: vi.fn(() => {
        this.metadataReads += 1
        return this.schedule(`metadata ${this.metadataReads}`, () => ({}))
      }),
    })
    this.reader = new ChannelReader({
      rpcClient: new RPCClient(R1_BASE_URL),
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })
    const internals = this.reader as unknown as {
      processedProviderEvents: Map<string, Entry>
      settleProviderEvent: (key: string, outcome: string) => void
      handleMessageAttempt: (msg: Message, mode: ToolApprovalActionMode) => Promise<string>
    }
    this.entries = internals.processedProviderEvents
    const settle = internals.settleProviderEvent.bind(this.reader)
    internals.settleProviderEvent = (key, outcome) => {
      const owner = [...this.attemptsBySeq.values()].find(
        attempt => attempt.role === 'owner' && attempt.key === key && !attempt.done
      )
      // S-104: only the attempt that wrote the in-flight entry ends it, and
      // nothing replaced or removed that entry while the attempt ran.
      if (!owner) {
        this.violations.push(`settle of ${key} with no running owner`)
      } else if (this.entries.get(key) !== this.ownerEntry.get(owner.seq)) {
        this.violations.push(`owner ${owner.seq}'s entry of ${key} changed while it ran`)
      }
      this.settles.push({ key, outcome, at: this.clock })
      // The reference model learns that the attempt ended, and when.
      if (outcome === 'transient') this.model.keys.delete(key)
      else this.model.keys.set(key, { kind: 'done', at: this.clock })
      return settle(key, outcome)
    }
    const attempt = internals.handleMessageAttempt.bind(this.reader)
    internals.handleMessageAttempt = async (msg, mode) => {
      const key = r1MessageKey(String(msg.providerIdentity?.providerEventId).split(':').at(-1)!)
      const count = (this.running.get(key) ?? 0) + 1
      this.running.set(key, count)
      this.startedSeq.set(key, seqFromTs(msg.messageId))
      // S-101: at most one attempt per mark key runs at any instant.
      if (count > 1) this.violations.push(`${count} attempts of ${key} ran at once`)
      try {
        return await attempt(msg, mode)
      } finally {
        this.running.set(key, (this.running.get(key) ?? 1) - 1)
      }
    }
  }

  private schedule<T>(label: string, produce: () => T): Promise<T> {
    const answer = this.scheduler.schedule(Promise.resolve(), label).then(produce)
    this.maxScheduled = Math.max(this.maxScheduled, this.scheduler.count())
    return answer
  }

  private async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input))
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (url.pathname === '/v1/runtime/provider-messages/authorize') {
      // The attempt calls authorize in the same tick as it starts.
      const eventId = String(body.providerIdentity?.providerEventId).split(':').at(-1)!
      const attempt = this.attemptsBySeq.get(this.startedSeq.get(r1MessageKey(eventId)) ?? -1)
      if (!attempt) throw new Error('authorize for an unknown delivery')
      return this.schedule(`authorize ${attempt.seq}`, () =>
        attempt.status === 200
          ? jsonResponse(200, { authorized: true })
          : jsonResponse(attempt.status, { error: 'authorize failed' })
      )
    }
    if (url.pathname === '/v1/runtime/messages') {
      return jsonResponse(200, {
        success: true,
        status: 'pending',
        taskId: `task-${body.messageId}`,
      })
    }
    if (url.pathname === '/v1/runtime/workflow-approval-mediums/link-sessions/confirm') {
      this.confirmStarted(String(body.nonce).replace('fixture-nonce-', ''))
      return this.schedule(`confirm ${body.nonce}`, () => jsonResponse(200, { ok: true }))
    }
    if (url.pathname === '/v1/runtime/approvals/approve') {
      const eventId = String(body.requestId).replace('req-', '')
      this.approveCalls.set(eventId, (this.approveCalls.get(eventId) ?? 0) + 1)
      return new Promise<Response>(resolve => {
        this.heldApprovals.push({
          eventId,
          release: () => resolve(jsonResponse(200, { success: true })),
        })
      })
    }
    throw new Error(`unexpected mcp-host request ${url.pathname}`)
  }

  /** Answers every held approve call; returns whether there was one. */
  releaseHeldApprovals(): boolean {
    const held = this.heldApprovals.splice(0)
    for (const approval of held) approval.release()
    this.releasedApprovals += held.length
    return held.length > 0
  }

  /** K-101 and S-104 at the instant a confirm call reaches mcp-host. */
  private confirmStarted(eventId: string): void {
    if (eventId === 'none') {
      this.unkeyedConfirms += 1
      return
    }
    this.keyedConfirms += 1
    const key = r1EnrollmentKey(eventId)
    if (this.model.enrollMarks.has(key)) {
      this.violations.push(`a second confirm of ${key} while its mark lives`)
      return
    }
    if (this.enrollAgedOut.delete(key)) this.confirmsAfterAgedMark += 1
    this.model.enrollMarks.set(key, this.clock)
    // The mark was written right before the confirm call, with no await between.
    const entry = this.entries.get(key)
    if (entry?.state !== 'done' || entry.seenAt !== this.clock) {
      this.violations.push(`confirm of ${key} without its mark: ${JSON.stringify(entry)}`)
    } else {
      this.enrollEntry.set(key, entry)
    }
  }

  deliverEnrollment(eventId: R1EnrollmentEventId): void {
    const enrollment: R1Enrollment = {
      eventId,
      refusedAtAccept: eventId !== null && this.model.enrollMarks.has(r1EnrollmentKey(eventId)),
    }
    this.model.enrollments.push(enrollment)
    this.pending += 1
    const handoff: SlackEnrollmentHandoff = {
      kind: 'slack.enrollment',
      nonce: `fixture-nonce-${eventId ?? 'none'}`,
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'D0FIXTURE',
      providerChannelType: 'im',
      providerChannelTitle: null,
      ...(eventId ? { providerEventId: `slack:T0FIXTURE:D0FIXTURE:${eventId}` } : {}),
      responseThreadTs: null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: R1_TARGET,
      },
    }
    this.inFlight.push(
      this.reader.handleSlackHandoff(handoff).then(
        value => {
          enrollment.answer = value
          this.pending -= 1
        },
        error => {
          enrollment.answer = { threw: String(error) }
          this.pending -= 1
        }
      )
    )
  }

  deliverMessage(
    eventId: R1MessageEventId | R1ClickEventId,
    status: R1AuthorizeStatus,
    kind: R1Attempt['kind']
  ): void {
    const seq = this.model.attempts.length
    const key = r1MessageKey(eventId)
    const state = this.model.keys.get(key)
    const role: R1Attempt['role'] =
      state === undefined ? 'owner' : state.kind === 'running' ? 'refused' : 'skipped'
    const attempt: R1Attempt = { seq, key, kind, eventId, role, status, done: false }
    this.model.attempts.push(attempt)
    this.attemptsBySeq.set(seq, attempt)
    if (role === 'owner') {
      if (this.agedOut.delete(key)) this.ownersAfterAgedOut += 1
      this.model.keys.set(key, { kind: 'running', seq })
    }

    const handoff: SlackMessageHandoff = {
      kind: 'slack.message',
      content: kind === 'click' ? `tool:a:${r1ClickToken(eventId)}` : 'hello bot',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'C0FIXTURE',
      providerEventId: `slack:T0FIXTURE:C0FIXTURE:${eventId}`,
      providerMessageTs: messageTs(seq),
      // One card per click event id, each in its own thread.
      responseThreadTs: kind === 'click' ? `thread-${eventId}` : null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: R1_TARGET,
      },
      mentionedTargetBot: true,
    }
    if (kind === 'click') this.storeClickApproval(handoff, eventId)

    this.pending += 1
    const answer = this.reader.handleSlackHandoff(handoff)
    if (role === 'owner') {
      const entry = this.entries.get(key)
      if (entry?.state !== 'in_flight')
        this.violations.push(`owner ${seq} wrote no in-flight entry`)
      else this.ownerEntry.set(seq, entry)
    }
    this.track(attempt, answer)
  }

  /**
   * The pending approval a tool prompt in the click's thread leaves behind,
   * stored (or refreshed) under the key the reader itself derives for it.
   */
  private storeClickApproval(handoff: SlackMessageHandoff, eventId: string): void {
    const internals = this.reader as unknown as {
      pendingApprovals: Map<string, Record<string, unknown>>
      slackMessageFromHandoff: (handoff: SlackMessageHandoff) => Message | null
      pendingApprovalKey: (msg: Message) => string
    }
    const original = internals.slackMessageFromHandoff(handoff)
    if (!original) throw new Error('click fixture is not a valid Slack hand-off')
    internals.pendingApprovals.set(internals.pendingApprovalKey(original), {
      taskId: `task-${eventId}`,
      requestId: `req-${eventId}`,
      userId: 'U0FIXTUREUSER',
      channelType: 'slack',
      channelId: original.channelId,
      originalMessage: original,
      createdAt: new Date(this.clock),
      actionToken: r1ClickToken(eventId),
    })
  }

  sweep(stepMs: number): void {
    this.clock += stepMs
    this.sweeps += 1
    if ([...this.model.keys.values()].some(state => state.kind === 'running')) {
      this.sweepsWithRunningAttempt += 1
    }
    for (const [key, state] of this.model.keys) {
      if (state.kind === 'done' && this.clock - state.at > R1_TTL_MS) {
        this.model.keys.delete(key)
        this.agedOut.add(key)
      }
    }
    for (const [key, at] of this.model.enrollMarks) {
      if (this.clock - at > R1_TTL_MS) {
        this.model.enrollMarks.delete(key)
        this.enrollEntry.delete(key)
        this.enrollAgedOut.add(key)
      }
    }
    ;(this.reader as unknown as { cleanupStaleApprovals: () => void }).cleanupStaleApprovals()
  }

  private track(attempt: R1Attempt, answer: Promise<unknown>): void {
    this.inFlight.push(
      answer.then(
        value => {
          // L-104 witness: the authorized click answered while its own approve
          // call was still unanswered.
          if (
            attempt.kind === 'click' &&
            attempt.role === 'owner' &&
            attempt.status === 200 &&
            this.heldApprovals.some(held => held.eventId === attempt.eventId)
          ) {
            this.clicksAnsweredWhileApproveHeld += 1
          }
          attempt.answer = value
          attempt.done = true
          this.pending -= 1
        },
        error => {
          attempt.answer = { threw: String(error) }
          attempt.done = true
          this.pending -= 1
        }
      )
    )
  }
}

async function drainR1(real: R1Real): Promise<void> {
  let idle = 0
  for (;;) {
    if (real.scheduler.count() > 0) {
      idle = 0
      await real.scheduler.waitAll()
      continue
    }
    await new Promise(resolve => setImmediate(resolve))
    if (real.scheduler.count() > 0) continue
    if (real.pending === 0) {
      // Every hand-off answered: only now are the held approve calls answered.
      if (real.releaseHeldApprovals()) {
        idle = 0
        continue
      }
      if (real.approvedReplies === real.releasedApprovals) break
    } else if (idle > 20 && real.heldApprovals.length > 0) {
      // L-104: a hand-off is still waiting while only approve calls are held.
      real.violations.push(`${real.pending} hand-off(s) waited on a held approve call`)
      real.releaseHeldApprovals()
      idle = 0
      continue
    }
    idle += 1
    if (idle > 100) {
      throw new Error(
        `${real.pending} hand-off(s) never answered; ${real.releasedApprovals - real.approvedReplies} approval(s) never acknowledged`
      )
    }
  }
  await Promise.all(real.inFlight)
}

/** C4 S-101, S-104, S-107 and the reference keys, evaluated at rest. */
function r1ViolationsAtRest(model: R1Model, real: R1Real): string[] {
  const violations = [...real.violations]
  for (const attempt of model.attempts) {
    let want: unknown
    if (attempt.role === 'refused') {
      want = { ok: false, status: 503, error: 'provider_event_in_flight' }
    } else if (attempt.role === 'skipped' || r1ExpectedOutcome(attempt.status) === 'handled') {
      want = { ok: true }
    } else {
      want = { ok: false, status: 503, error: 'transient' }
    }
    if (JSON.stringify(attempt.answer) !== JSON.stringify(want)) {
      violations.push(
        `attempt ${attempt.seq} (${attempt.role}, ${attempt.status}) answered ${JSON.stringify(attempt.answer)}, want ${JSON.stringify(want)}`
      )
    }
  }
  // S-107: the owners settled once each, with the outcome of their authorize status.
  const ownerOutcomes = model.attempts
    .filter(a => a.role === 'owner')
    .map(a => r1ExpectedOutcome(a.status))
  const settleOutcomes = real.settles.map(s => s.outcome)
  if (JSON.stringify([...settleOutcomes].sort()) !== JSON.stringify([...ownerOutcomes].sort())) {
    violations.push(
      `settles ${JSON.stringify(settleOutcomes)} for owners ${JSON.stringify(ownerOutcomes)}`
    )
  }
  // R116: an authorized click owner reaches the approve call once, or finds its
  // card already gone (aged out by a sweep, or consumed by an earlier owner of
  // the same event); refused and skipped clicks never reach it.
  for (const eventId of R1_CLICK_EVENT_IDS) {
    const owners = model.attempts.filter(
      a => a.kind === 'click' && a.eventId === eventId && a.role === 'owner' && a.status === 200
    ).length
    const calls = real.approveCalls.get(eventId) ?? 0
    if (calls > owners) {
      violations.push(`click ${eventId}: ${calls} approve calls for ${owners} authorized owner(s)`)
    }
  }
  const authorizedClickOwners = model.attempts.filter(
    a => a.kind === 'click' && a.role === 'owner' && a.status === 200
  ).length
  const approveCalls = [...real.approveCalls.values()].reduce((sum, n) => sum + n, 0)
  if (approveCalls + real.noPendingReplies !== authorizedClickOwners) {
    violations.push(
      `${authorizedClickOwners} authorized click owner(s), ${approveCalls} approve call(s), ${real.noPendingReplies} no-pending reply(ies)`
    )
  }
  if (real.approvedReplies !== approveCalls) {
    violations.push(
      `${approveCalls} approve call(s) but ${real.approvedReplies} acknowledgement(s)`
    )
  }
  // Every enrollment hand-off has an adapter and is answered ok.
  for (const enrollment of model.enrollments) {
    if (JSON.stringify(enrollment.answer) !== JSON.stringify({ ok: true })) {
      violations.push(
        `enrollment ${enrollment.eventId} answered ${JSON.stringify(enrollment.answer)}`
      )
    }
  }
  // S-104 for X102: each live enrollment mark is the entry its confirm wrote.
  for (const key of model.enrollMarks.keys()) {
    if (real.entries.get(key) !== real.enrollEntry.get(key)) {
      violations.push(`enrollment mark ${key} was replaced or removed`)
    }
  }
  // At rest no attempt runs, and the real entries are the reference keys.
  for (const [key, entry] of real.entries) {
    if (key.startsWith('enrollment:')) {
      if (!model.enrollMarks.has(key)) violations.push(`enrollment mark ${key} has no confirm`)
      continue
    }
    const state = model.keys.get(key)
    if (entry.state === 'in_flight') violations.push(`entry ${key} left in_flight`)
    if (state?.kind !== 'done')
      violations.push(`entry ${key} is ${entry.state}, model ${JSON.stringify(state)}`)
  }
  for (const [key, state] of model.keys) {
    if (state.kind === 'done' && real.entries.get(key)?.state !== 'done') {
      violations.push(
        `model holds a done entry for ${key}; real holds ${JSON.stringify(real.entries.get(key))}`
      )
    }
  }
  return violations
}

class R1DeliverMessageCommand implements fc.AsyncCommand<R1Model, R1Real> {
  constructor(
    private readonly eventId: R1MessageEventId,
    private readonly status: R1AuthorizeStatus
  ) {}
  check(): boolean {
    return true
  }
  async run(_model: R1Model, real: R1Real): Promise<void> {
    real.deliverMessage(this.eventId, this.status, 'message')
  }
  toString(): string {
    return `Message(${this.eventId},${this.status})`
  }
}

class R1ClickCommand implements fc.AsyncCommand<R1Model, R1Real> {
  constructor(
    private readonly eventId: R1ClickEventId,
    private readonly status: R1AuthorizeStatus
  ) {}
  check(): boolean {
    return true
  }
  async run(_model: R1Model, real: R1Real): Promise<void> {
    real.deliverMessage(this.eventId, this.status, 'click')
  }
  toString(): string {
    return `Click(${this.eventId},${this.status})`
  }
}

class R1EnrollCommand implements fc.AsyncCommand<R1Model, R1Real> {
  constructor(private readonly eventId: R1EnrollmentEventId) {}
  check(): boolean {
    return true
  }
  async run(_model: R1Model, real: R1Real): Promise<void> {
    real.deliverEnrollment(this.eventId)
  }
  toString(): string {
    return `Enroll(${this.eventId})`
  }
}

class R1SweepCommand implements fc.AsyncCommand<R1Model, R1Real> {
  constructor(private readonly stepMs: number) {}
  check(): boolean {
    return true
  }
  async run(_model: R1Model, real: R1Real): Promise<void> {
    real.sweep(this.stepMs)
  }
  toString(): string {
    return `Sweep(+${this.stepMs}ms)`
  }
}

class R1ResolveOneCommand implements fc.AsyncCommand<R1Model, R1Real> {
  check(): boolean {
    return true
  }
  async run(_model: R1Model, real: R1Real): Promise<void> {
    if (real.scheduler.count() > 0) await real.scheduler.waitOne()
  }
  toString(): string {
    return 'ResolveOne'
  }
}

class R1SettleCommand implements fc.AsyncCommand<R1Model, R1Real> {
  check(): boolean {
    return true
  }
  async run(model: R1Model, real: R1Real): Promise<void> {
    await drainR1(real)
    expect(r1ViolationsAtRest(model, real)).toEqual([])
  }
  toString(): string {
    return 'Settle'
  }
}

describe('channel-reader round-1 mechanism model (S110)', () => {
  it('keeps one attempt per key, frees a key only by its settle or the TTL, and confirms an enrollment event once, under any answer and sweep order', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let runs = 0
    // Volume witnesses: every invariant above must have been exercised.
    const coverage = {
      runsWithConcurrentAnswers: 0,
      owners: 0,
      refusedInFlight: 0,
      skippedDone: 0,
      transientOwners: 0,
      refusedAuthorizationOwners: 0,
      sweepsWithRunningAttempt: 0,
      ownersAfterAnAgedDoneEntry: 0,
      keyedConfirms: 0,
      unkeyedConfirms: 0,
      enrollmentsRefusedAtAccept: 0,
      enrollmentsEndedBeforeConfirm: 0,
      confirmsAfterAnAgedMark: 0,
      approveCalls: 0,
      clicksAnsweredWhileApproveHeld: 0,
    }
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands(
            [
              fc
                .tuple(
                  fc.constantFrom(...R1_MESSAGE_EVENT_IDS),
                  fc.constantFrom(...R1_AUTHORIZE_STATUSES)
                )
                .map(
                  ([eventId, status]) =>
                    new R1DeliverMessageCommand(eventId, status) as fc.AsyncCommand<R1Model, R1Real>
                ),
              fc
                .tuple(
                  fc.constantFrom(...R1_CLICK_EVENT_IDS),
                  fc.constantFrom(...R1_AUTHORIZE_STATUSES)
                )
                .map(
                  ([eventId, status]) =>
                    new R1ClickCommand(eventId, status) as fc.AsyncCommand<R1Model, R1Real>
                ),
              fc
                .constantFrom(...R1_ENROLLMENT_EVENT_IDS)
                .map(eventId => new R1EnrollCommand(eventId) as fc.AsyncCommand<R1Model, R1Real>),
              fc
                .constantFrom(...R1_SWEEP_STEPS_MS)
                .map(step => new R1SweepCommand(step) as fc.AsyncCommand<R1Model, R1Real>),
              fc.constant(new R1SettleCommand()),
              fc.constant(new R1ResolveOneCommand()),
            ],
            // Full-length runs: an owner after an aged-out done entry needs a
            // settle, a TTL sweep and a new delivery of the same key in order.
            { maxCommands: 30, size: 'max' }
          ),
          async (s, commands) => {
            const model = r1EmptyModel()
            const real = new R1Real(s, model)
            try {
              await fc.asyncModelRun(() => ({ model, real }), commands)
              await drainR1(real)
              expect(r1ViolationsAtRest(model, real)).toEqual([])
            } finally {
              vi.unstubAllGlobals()
              vi.mocked(Date.now).mockRestore()
            }
            runs += 1
            if (real.maxScheduled >= 2) coverage.runsWithConcurrentAnswers += 1
            const owners = model.attempts.filter(a => a.role === 'owner')
            coverage.owners += owners.length
            coverage.refusedInFlight += model.attempts.filter(a => a.role === 'refused').length
            coverage.skippedDone += model.attempts.filter(a => a.role === 'skipped').length
            coverage.transientOwners += owners.filter(a => a.status === 503).length
            coverage.refusedAuthorizationOwners += owners.filter(a => a.status === 403).length
            coverage.sweepsWithRunningAttempt += real.sweepsWithRunningAttempt
            coverage.ownersAfterAnAgedDoneEntry += real.ownersAfterAgedOut
            const keyed = model.enrollments.filter(e => e.eventId !== null)
            const refusedAtAccept = keyed.filter(e => e.refusedAtAccept).length
            coverage.keyedConfirms += real.keyedConfirms
            coverage.unkeyedConfirms += real.unkeyedConfirms
            coverage.enrollmentsRefusedAtAccept += refusedAtAccept
            // Accepted keyed hand-offs whose block ended before its confirm.
            coverage.enrollmentsEndedBeforeConfirm +=
              keyed.length - refusedAtAccept - real.keyedConfirms
            coverage.confirmsAfterAnAgedMark += real.confirmsAfterAgedMark
            coverage.approveCalls += [...real.approveCalls.values()].reduce((a, b) => a + b, 0)
            coverage.clicksAnsweredWhileApproveHeld += real.clicksAnsweredWhileApproveHeld
          }
        ),
        { numRuns: 200 }
      )
    } finally {
      log.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    }
    expect(runs).toBe(200)
    for (const [name, value] of Object.entries(coverage)) {
      expect(value, name).toBeGreaterThan(0)
    }
  })
})
