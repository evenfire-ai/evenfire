import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { config } from '../config'
import type {
  SlackEnrollmentHandoff,
  SlackHandoffResponse,
  SlackMessageHandoff,
  TeamsMessageHandoff,
} from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { type MessageResponse, RPCClient } from '../rpcClient'
import type { ChannelAdapter, Message, ProviderIdentity } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

/**
 * The Slack boundary of the S110 model: every `WebClient` the real
 * `SlackAdapter`s build reads its `auth.test` answer from the harness of the
 * current run, and records its posts with the adapter generation that built it.
 * Dev's dedupe and mention model below uses an adapter fake and never builds one.
 */
const slackBoundary = vi.hoisted(() => ({
  generation: 0,
  authTest: null as null | (() => Promise<unknown>),
  /** When set, `conversations.info` answers once this gate releases it. */
  conversationsInfoGate: null as null | (() => Promise<void>),
  posts: [] as Array<{ generation: number; channel: string; text: string; threadTs?: string }>,
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    const generation = slackBoundary.generation
    return {
      auth: {
        test: vi.fn(() =>
          slackBoundary.authTest
            ? slackBoundary.authTest()
            : Promise.resolve({
                ok: true,
                user: 'bot',
                user_id: 'U0FIXTUREBOT',
                team_id: 'T0FIXTURE',
              })
        ),
      },
      conversations: {
        history: vi.fn(async () => ({ ok: true, messages: [] })),
        replies: vi.fn(async () => ({ ok: true, messages: [] })),
        info: vi.fn(async () => {
          if (slackBoundary.conversationsInfoGate) await slackBoundary.conversationsInfoGate()
          return { ok: true, channel: { is_im: true, user: 'U0FIXTUREONE' } }
        }),
        list: vi.fn(async () => ({ ok: true, channels: [] })),
      },
      users: { info: vi.fn(async () => ({ ok: true, user: { name: 'fixture-user' } })) },
      chat: {
        postMessage: vi.fn(async (args: { channel: string; text?: string; thread_ts?: string }) => {
          slackBoundary.posts.push({
            generation,
            channel: args.channel,
            text: args.text ?? '',
            threadTs: args.thread_ts,
          })
          return {
            ok: true,
            ts: `1764600000.${String(slackBoundary.posts.length).padStart(6, '0')}`,
          }
        }),
        update: vi.fn(async () => ({ ok: true })),
        postEphemeral: vi.fn(async () => ({ ok: true })),
      },
      files: { info: vi.fn(), uploadV2: vi.fn() },
    }
  }),
}))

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
      canDeliver: () => true,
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

// ---------------------------------------------------------------------------
// S110 · channel-reader accept-on-enqueue model (spec r8, C6 "Model-based test")
//
// A real ChannelReader and a real RPCClient; `fetch` answered by a fake
// mcp-host whose answers fc.scheduler() releases; the Slack boundary at the
// mocked WebClient, so restart() rebuilds real SlackAdapters whose
// canDeliver() changes only with the outcome of their connect (I126).
// ---------------------------------------------------------------------------

const S110_SEED = 1764110
const S110_NUM_RUNS = 300
const S110_MAX_COMMANDS = 50
const S110_BASE_URL = ['http://mcp-host', 'test'].join('.')
const S110_CHANNELS = ['slack-a', 'slack-b'] as const
const S110_SENDERS = ['u1', 'u2'] as const
const S110_EVENT_IDS = ['e1', 'e2', 'e3'] as const
const S110_RESTART_OUTCOMES = ['ok', 'connectFails', 'resolverThrows'] as const
const S110_LABELS = ['chat', 'toolClick'] as const
/** The Teams CommunicationChannel: its adapter is built from the resolver's password. */
const S110_TEAMS_CHANNEL = 'teams-c'
const S110_TEAMS_CONVERSATION_ID = 'a:fixtureconversation'
const S110_TEAMS_SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const S110_TEAMS_USER_ID: Record<'u1' | 'u2', string> = {
  u1: '29:fixture-user-one',
  u2: '29:fixture-user-two',
}
/** Bound on the rest loop; reaching it is a failure, never a silent stop. */
const S110_REST_ITERATIONS = 2000

type S110Channel = (typeof S110_CHANNELS)[number]
type S110Sender = (typeof S110_SENDERS)[number]
type S110EventId = (typeof S110_EVENT_IDS)[number]
type S110RestartOutcome = (typeof S110_RESTART_OUTCOMES)[number]
type S110Label = (typeof S110_LABELS)[number]
type S110AdapterState = 'deliverable' | 'notDeliverable' | 'absent'

const S110_SLACK_CHANNEL_ID: Record<S110Channel, string> = {
  'slack-a': 'C0FIXTUREA',
  'slack-b': 'C0FIXTUREB',
}
const S110_SLACK_USER_ID: Record<S110Sender, string> = { u1: 'U0FIXTUREONE', u2: 'U0FIXTURETWO' }

type S110Handoff = {
  seq: number
  medium: 'slack' | 'teams'
  channel: S110Channel | typeof S110_TEAMS_CHANNEL
  sender: S110Sender
  eventId: S110EventId
  label: S110Label
  providerEventId: string
  conversationKey: string
  markKey: string
  expected: SlackHandoffResponse
  /**
   * Why the model expects that answer, for the coverage witnesses.
   * `acceptMarked`: a Slack repeat of a Key channel-reader already accepted,
   * answered ok by the accept mark before any adapter or queue check (X1).
   */
  expectedReason: 'accepted' | 'acceptMarked' | 'notDeliverable' | 'absent' | 'saturated'
  /** An `acceptMarked` repeat sent while its adapter could not deliver (D1). */
  refusedWhileUndeliverable?: boolean
  acceptedDuringRebuild: boolean
  /** Index of the restart in progress when it was accepted during a rebuild. */
  rebuildRestart: number | null
  /** Idle key, no rebuild, and no earlier accepted delivery of its mark key (L-201). */
  idleFresh: boolean
  answer?: SlackHandoffResponse | { threw: string }
  authorizePendingAtAnswer?: boolean
}

const S110_ENROLLMENT_EVENT_IDS = ['e1', 'e2', null] as const
type S110EnrollmentEventId = (typeof S110_ENROLLMENT_EVENT_IDS)[number]

type S110Enrollment = {
  seq: number
  channel: S110Channel
  eventId: S110EnrollmentEventId
  /** Exact outside a rebuild; during one the adapter may or may not be rebuilt yet. */
  expected: SlackHandoffResponse[]
  duringRebuild: boolean
  answer?: SlackHandoffResponse | { threw: string }
}

/** A workflow-result hand-off (K-run): answered at once, delivered detached, never enqueued. */
type S110Run = {
  seq: number
  channel: S110Channel
  /** Exact outside a rebuild; during one the adapter may or may not be rebuilt yet. */
  expected: SlackHandoffResponse[]
  answer?: SlackHandoffResponse | { threw: string }
}

/** Run hand-off message timestamps start here, apart from the message hand-offs'. */
const S110_RUN_SEQ_BASE = 100000

function s110EnrollmentKey(channel: S110Channel, eventId: string): string {
  return `enrollment:channels/${channel}:slack:T0FIXTURE:D0FIXTURE:${eventId}`
}

type S110Model = {
  handoffs: S110Handoff[]
  /** Per conversation key: accepted hand-offs whose job has not ended. */
  queued: Map<string, number[]>
  /**
   * Mark keys of every accepted hand-off. For a Slack hand-off this is also
   * channel-reader's accept mark: no command removes one (no sweep runs, and
   * restart() keeps processedProviderEvents).
   */
  acceptedMarkKeys: Set<string>
  /** Set from the start of the restart's teardown until restart() settles. */
  rebuilding: boolean
  restartPending: boolean
  restarts: Array<{ outcome: S110RestartOutcome; generation: number; settled: boolean }>
  /** Per channel, changed only by a restart outcome. */
  adapters: Map<S110Channel, S110AdapterState>
  /** The Teams adapter: it has no connect call, so only a failed resolve removes it. */
  teamsAdapter: S110AdapterState
  /** Senders whose next authorize never settles (armed, not yet used). */
  armedHangs: Set<S110Sender>
  /** Conversation keys holding a job whose authorize never settles (R217). */
  hungKeys: Set<string>
  enrollments: S110Enrollment[]
  runs: S110Run[]
}

function s110EmptyModel(): S110Model {
  return {
    handoffs: [],
    queued: new Map(),
    acceptedMarkKeys: new Set(),
    rebuilding: false,
    restartPending: false,
    restarts: [],
    adapters: new Map(S110_CHANNELS.map(channel => [channel, 'deliverable' as const])),
    teamsAdapter: 'deliverable',
    armedHangs: new Set(),
    hungKeys: new Set(),
    enrollments: [],
    runs: [],
  }
}

function s110Ts(seq: number): string {
  return `${1764700000 + seq}.000100`
}

function s110SeqFromTs(ts: string | undefined): number {
  return Number.parseInt(String(ts).split('.')[0]!, 10) - 1764700000
}

function s110JsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function s110ConversationKey(channel: S110Channel, sender: S110Sender): string {
  return `slack:${S110_SLACK_CHANNEL_ID[channel]}:${S110_SLACK_USER_ID[sender]}`
}

/** A 16-character action token, unique per hand-off (TOOL_APPROVAL_ACTION_RE). */
function s110ClickToken(seq: number): string {
  return `fixturetok${String(seq).padStart(6, '0')}`
}

function s110MarkKey(channel: S110Channel, eventId: S110EventId): string {
  return `provider:channels/${channel}:slack:T0FIXTURE:${S110_SLACK_CHANNEL_ID[channel]}:${eventId}`
}

const S110_CRDS = [
  ...S110_CHANNELS.map(name => ({
    name,
    namespace: 'channels',
    spec: {
      hostRef: 'test-host',
      credentialsSecretRef: { name: `cc-${name}-credentials` },
      slack: [],
      slackSettings: { workspaceId: 'T0FIXTURE', botHandle: 'bot' },
    },
  })),
  {
    name: S110_TEAMS_CHANNEL,
    namespace: 'channels',
    spec: {
      hostRef: 'test-host',
      credentialsSecretRef: { name: `cc-${S110_TEAMS_CHANNEL}-credentials` },
      teams: [
        {
          channelId: S110_TEAMS_CONVERSATION_ID,
          tenantId: 'fixture-teams-tenant',
          serviceUrl: S110_TEAMS_SERVICE_URL,
        },
      ],
      teamsSettings: { appId: 'fixture-teams-app', tenantId: 'fixture-teams-tenant' },
    },
  },
] as unknown as NonNullable<ChannelReaderOptions['channels']>

class S110Real {
  readonly reader: ChannelReader
  readonly violations: string[] = []
  readonly answers: Array<Promise<unknown>> = []
  /** Hand-off seqs whose job entered handleMessages, and those whose job ended. */
  readonly jobsStarted: number[] = []
  readonly jobsEnded: number[] = []
  /** Jobs running per conversation key (S-101), and the most busy keys at once. */
  readonly running = new Map<string, number>()
  maxConcurrentKeys = 0
  readonly authorizeBySeq = new Map<number, 'pending' | 'answered' | 'hung'>()
  readonly authorizeCallsByMarkKey = new Map<string, number>()
  readonly createSeqs: number[] = []
  /** Hand-off seqs whose tool click reached mcp-host's approve route. */
  readonly approveSeqs: number[] = []
  /** Texts of the activities the Teams adapter posted, and its token requests. */
  readonly teamsActivityTexts: string[] = []
  teamsTokenRequests = 0
  /** Run hand-off seqs whose detached delivery downloaded the result. */
  readonly downloadSeqs: number[] = []
  /** Commands run (not only drawn), per command kind. */
  readonly commandsRun = {
    deliver: 0,
    restart: 0,
    resolveOne: 0,
    authorizeHang: 0,
    enrollment: 0,
    workflowResult: 0,
    teams: 0,
  }
  /** Confirm calls per enrollment key (K-101), and per nonce of an event-less hand-off. */
  readonly confirmsByKey = new Map<string, number>()
  readonly unkeyedConfirmNonces: string[] = []
  /** The mark entry each keyed confirm saw, to check that X102 never replaced it (S-104). */
  readonly markAtConfirm = new Map<string, unknown>()
  private restartOutcome: S110RestartOutcome = 'ok'
  readonly internals: {
    adapterRebuild: Promise<void> | null
    inFlightProviderEvents: Set<string>
    conversationQueues: Map<string, { queue: unknown[]; running: boolean }>
  }

  constructor(
    readonly scheduler: fc.Scheduler,
    readonly model: S110Model
  ) {
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      this.fetch(input, init)
    )
    this.reader = new ChannelReader({
      rpcClient: new RPCClient(S110_BASE_URL),
      notificationDeliveryClient: null,
      channels: S110_CRDS,
      credentialsResolver: {
        resolve: cc => {
          const creds =
            cc.name === S110_TEAMS_CHANNEL
              ? { teamsAppPassword: 'fixture-teams-password' }
              : { slackBotToken: `fixture-slack-token-${cc.name}` }
          // The initial build (no restart) answers at once.
          if (!this.model.restartPending) return Promise.resolve(creds)
          return this.scheduler.schedule(Promise.resolve(), `resolve ${cc.name}`).then(() => {
            if (this.restartOutcome === 'resolverThrows') {
              throw new Error('fixture credentials resolver failure')
            }
            return creds
          })
        },
      },
    })
    // The poll loop owns the watcher in production; restart() reads the same
    // CRDs back from it (inboundConcurrency.test.ts T-BR26 pattern).
    ;(this.reader as unknown as { watcher: { getChannels: () => unknown[] } }).watcher = {
      getChannels: () => S110_CRDS,
    }
    this.internals = this.reader as unknown as S110Real['internals']

    const internals = this.reader as unknown as {
      shutdownAdapters: () => Promise<void>
      handleMessages: (messages: Message[]) => Promise<void>
    }
    const shutdown = internals.shutdownAdapters.bind(this.reader)
    internals.shutdownAdapters = async () => {
      // restart() drained the queues and set its rebuild promise: the teardown
      // starts here, and the WebClients built from now on belong to the
      // rebuilt adapters.
      this.model.rebuilding = true
      slackBoundary.generation += 1
      this.model.restarts.at(-1)!.generation = slackBoundary.generation
      return shutdown()
    }
    const handleMessages = internals.handleMessages.bind(this.reader)
    internals.handleMessages = async messages => {
      const msg = messages[0]!
      const seq = s110SeqFromTs(msg.messageId)
      const handoff = this.model.handoffs[seq]
      if (!handoff) {
        // A workflow-result hand-off is never enqueued (CR/main.ts handleSlackHandoff).
        this.violations.push(`job for a hand-off that is not a message ${msg.messageId}`)
        throw new Error(`job for an unknown hand-off ${msg.messageId}`)
      }
      const key = handoff.conversationKey
      const count = (this.running.get(key) ?? 0) + 1
      this.running.set(key, count)
      // S-101: at most one job per conversation key runs at a time.
      if (count > 1) this.violations.push(`S-101: ${count} jobs of ${key} ran at once`)
      const busyKeys = [...this.running.values()].filter(value => value > 0).length
      this.maxConcurrentKeys = Math.max(this.maxConcurrentKeys, busyKeys)
      this.jobsStarted.push(seq)
      try {
        await handleMessages(messages)
      } finally {
        this.running.set(key, (this.running.get(key) ?? 1) - 1)
        this.jobsEnded.push(seq)
        const queue = this.model.queued.get(key) ?? []
        const index = queue.indexOf(seq)
        if (index >= 0) queue.splice(index, 1)
        if (queue.length === 0) this.model.queued.delete(key)
      }
    }
  }

  async initialize(): Promise<void> {
    await this.reader.initializeAdapters()
  }

  private schedule<T>(label: string, produce: () => T): Promise<T> {
    return this.scheduler.schedule(Promise.resolve(), label).then(produce)
  }

  private async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input))
    if (url.hostname === 'login.microsoftonline.com') {
      this.teamsTokenRequests += 1
      return s110JsonResponse(200, { access_token: 'fixture-teams-token', expires_in: 3600 })
    }
    if (url.hostname === new URL(S110_TEAMS_SERVICE_URL).hostname) {
      const activity = JSON.parse(String(init?.body)) as { text?: string }
      this.teamsActivityTexts.push(activity.text ?? '')
      return s110JsonResponse(200, { id: `activity-${this.teamsActivityTexts.length}` })
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (url.pathname === '/v1/runtime/provider-messages/authorize') {
      const identity = body.providerIdentity as ProviderIdentity
      // The job calls authorize in the same tick as it enters handleMessages.
      const seq = this.jobsStarted.at(-1)!
      const handoff = this.model.handoffs[seq]!
      if (identity.providerEventId !== handoff.providerEventId) {
        throw new Error(`authorize of ${identity.providerEventId} for job ${seq}`)
      }
      const markKey = handoff.markKey
      this.authorizeCallsByMarkKey.set(
        markKey,
        (this.authorizeCallsByMarkKey.get(markKey) ?? 0) + 1
      )
      const sender = handoff.sender
      // L-202: a job accepted during a rebuild reads the adapters only after
      // the rebuild promise resolved.
      if (handoff.acceptedDuringRebuild && this.internals.adapterRebuild !== null) {
        this.violations.push(`L-202: job ${seq} authorized while the rebuild promise is set`)
      }
      if (this.model.armedHangs.delete(sender)) {
        // R217: this authorize never settles, and is never scheduled.
        this.authorizeBySeq.set(seq, 'hung')
        this.model.hungKeys.add(handoff.conversationKey)
        return new Promise<Response>(() => undefined)
      }
      this.authorizeBySeq.set(seq, 'pending')
      return this.schedule(`authorize ${seq}`, () => {
        this.authorizeBySeq.set(seq, 'answered')
        return s110JsonResponse(200, { authorized: true })
      })
    }
    if (url.pathname === '/v1/runtime/messages') {
      const seq = s110SeqFromTs(body.messageId)
      this.createSeqs.push(seq)
      // No taskId: the job replies with the answer and ends, with no stream.
      return this.schedule(`create ${seq}`, () =>
        s110JsonResponse(200, { success: true, status: 'completed', response: `reply ${seq}` })
      )
    }
    if (url.pathname === '/v1/runtime/workflow-results/latest') {
      const seq = Number.parseInt(String(body.workflowRunId).replace('run-', ''), 10)
      this.downloadSeqs.push(seq)
      return this.schedule(`download ${seq}`, () =>
        s110JsonResponse(200, { success: true, response: `result ${seq}` })
      )
    }
    if (url.pathname === '/v1/runtime/approvals/approve') {
      const seq = Number.parseInt(String(body.requestId).replace('req-', ''), 10)
      this.approveSeqs.push(seq)
      return this.schedule(`approve ${seq}`, () => s110JsonResponse(200, { success: true }))
    }
    if (url.pathname === '/v1/runtime/workflow-approval-mediums/link-sessions/confirm') {
      const nonce = String(body.nonce)
      const [, channel, eventId] = nonce.split(':') as [string, S110Channel, string]
      if (eventId === 'none') {
        this.unkeyedConfirmNonces.push(nonce)
      } else {
        const key = s110EnrollmentKey(channel, eventId)
        const count = (this.confirmsByKey.get(key) ?? 0) + 1
        this.confirmsByKey.set(key, count)
        // The mark is written with no await before the confirm call.
        const mark = (
          this.reader as unknown as { processedProviderEvents: Map<string, unknown> }
        ).processedProviderEvents.get(key)
        if (!mark) this.violations.push(`confirm of ${key} without its mark`)
        if (count === 1) this.markAtConfirm.set(key, mark)
      }
      return this.schedule(`confirm ${nonce}`, () => s110JsonResponse(200, { ok: true }))
    }
    throw new Error(`unexpected mcp-host request ${url.pathname}`)
  }

  enroll(channel: S110Channel, eventId: S110EnrollmentEventId): void {
    const model = this.model
    const seq = model.enrollments.length
    const unavailable: SlackHandoffResponse = {
      ok: false,
      status: 503,
      error: 'slack_adapter_unavailable',
    }
    // Enrollment checks only that an adapter resolves (CR/main.ts handleSlackEnrollmentHandoff).
    // During a rebuild the channel's adapter is set again once its connect ends.
    const expected: SlackHandoffResponse[] = model.rebuilding
      ? [{ ok: true }, unavailable]
      : model.adapters.get(channel) === 'absent'
        ? [unavailable]
        : [{ ok: true }]
    const enrollment: S110Enrollment = {
      seq,
      channel,
      eventId,
      expected,
      duringRebuild: model.rebuilding,
    }
    model.enrollments.push(enrollment)
    const request: SlackEnrollmentHandoff = {
      kind: 'slack.enrollment',
      nonce: `fixture-nonce-${seq}:${channel}:${eventId ?? 'none'}`,
      providerUserId: S110_SLACK_USER_ID.u1,
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'D0FIXTURE',
      providerChannelType: null,
      providerChannelTitle: null,
      ...(eventId ? { providerEventId: `slack:T0FIXTURE:D0FIXTURE:${eventId}` } : {}),
      responseThreadTs: null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: channel,
      },
    }
    this.answers.push(
      this.reader.handleSlackHandoff(request).then(
        value => {
          enrollment.answer = value
        },
        error => {
          enrollment.answer = { threw: String(error) }
        }
      )
    )
  }

  deliverTeams(sender: S110Sender, eventId: S110EventId): void {
    const model = this.model
    const seq = model.handoffs.length
    const providerEventId = `teams:fixture-teams-tenant:${eventId}`
    const request: TeamsMessageHandoff = {
      kind: 'teams.message',
      content: 'hello bot',
      providerUserId: S110_TEAMS_USER_ID[sender],
      providerWorkspaceId: 'fixture-teams-tenant',
      providerChannelId: S110_TEAMS_CONVERSATION_ID,
      providerConversationId: S110_TEAMS_CONVERSATION_ID,
      providerChannelType: 'personal',
      providerEventId,
      providerMessageId: s110Ts(seq),
      serviceUrl: S110_TEAMS_SERVICE_URL,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: S110_TEAMS_CHANNEL,
      },
    }
    // The keys the reader itself derives for this message.
    const internals = this.reader as unknown as {
      teamsMessageFromHandoff: (handoff: TeamsMessageHandoff) => Message | null
      conversationQueueKey: (msg: Message) => string
      providerEventDedupeKey: (msg: Message) => string | null
    }
    const message = internals.teamsMessageFromHandoff(request)
    if (!message) throw new Error(`Teams fixture ${seq} is not a valid hand-off`)
    const conversationKey = internals.conversationQueueKey(message)
    const markKey = internals.providerEventDedupeKey(message)!
    const depth = model.queued.get(conversationKey)?.length ?? 0
    const total = [...model.queued.values()].reduce((sum, queue) => sum + queue.length, 0)
    let expected: SlackHandoffResponse
    let expectedReason: S110Handoff['expectedReason']
    if (!model.rebuilding && model.teamsAdapter !== 'deliverable') {
      expected = { ok: false, status: 503, error: 'teams_adapter_unavailable' }
      expectedReason = model.teamsAdapter
    } else if (
      depth >= config.perConversationQueueMaxDepth ||
      total >= config.conversationQueueMaxTotal
    ) {
      expected = { ok: false, status: 429, error: 'conversation_queue_saturated' }
      expectedReason = 'saturated'
    } else {
      expected = { ok: true }
      expectedReason = 'accepted'
    }
    const accepted = expectedReason === 'accepted'
    const handoff: S110Handoff = {
      seq,
      medium: 'teams',
      channel: S110_TEAMS_CHANNEL,
      sender,
      eventId,
      label: 'chat',
      providerEventId,
      conversationKey,
      markKey,
      expected,
      expectedReason,
      acceptedDuringRebuild: accepted && model.rebuilding,
      rebuildRestart: accepted && model.rebuilding ? model.restarts.length - 1 : null,
      idleFresh:
        accepted && !model.rebuilding && depth === 0 && !model.acceptedMarkKeys.has(markKey),
    }
    model.handoffs.push(handoff)
    if (accepted) {
      model.queued.set(conversationKey, [...(model.queued.get(conversationKey) ?? []), seq])
      model.acceptedMarkKeys.add(markKey)
    }
    this.answers.push(
      this.reader.handleTeamsHandoff(request).then(
        value => {
          handoff.answer = value
          const authorize = this.authorizeBySeq.get(seq)
          handoff.authorizePendingAtAnswer = authorize === 'pending' || authorize === 'hung'
        },
        error => {
          handoff.answer = { threw: String(error) }
        }
      )
    )
  }

  workflowResult(channel: S110Channel): void {
    const model = this.model
    const seq = model.runs.length
    const unavailable: SlackHandoffResponse = {
      ok: false,
      status: 503,
      error: 'slack_adapter_unavailable',
    }
    // K-run checks only that an adapter resolves (R124, R125).
    const expected: SlackHandoffResponse[] = model.rebuilding
      ? [{ ok: true }, unavailable]
      : model.adapters.get(channel) === 'absent'
        ? [unavailable]
        : [{ ok: true }]
    const run: S110Run = { seq, channel, expected }
    model.runs.push(run)
    const request: SlackMessageHandoff = {
      kind: 'slack.message',
      content: 'Download result',
      providerUserId: S110_SLACK_USER_ID.u1,
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: S110_SLACK_CHANNEL_ID[channel],
      providerEventId: `slack:T0FIXTURE:${S110_SLACK_CHANNEL_ID[channel]}:run-${seq}`,
      providerMessageTs: s110Ts(S110_RUN_SEQ_BASE + seq),
      responseThreadTs: null,
      workflowRunId: `run-${seq}`,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: channel,
      },
      mentionedTargetBot: true,
    }
    this.answers.push(
      this.reader.handleSlackHandoff(request).then(
        value => {
          run.answer = value
        },
        error => {
          run.answer = { threw: String(error) }
        }
      )
    )
  }

  startRestart(outcome: S110RestartOutcome): void {
    this.restartOutcome = outcome
    this.model.restartPending = true
    this.model.restarts.push({ outcome, generation: -1, settled: false })
    const restart = this.model.restarts.at(-1)!
    slackBoundary.authTest =
      outcome === 'connectFails'
        ? () =>
            this.scheduler.schedule(Promise.resolve(), 'auth.test invalid_auth').then(() => {
              throw Object.assign(new Error('An API error occurred: invalid_auth'), {
                data: { ok: false, error: 'invalid_auth' },
              })
            })
        : () =>
            this.scheduler.schedule(Promise.resolve(), 'auth.test ok').then(() => ({
              ok: true,
              user: 'bot',
              user_id: 'U0FIXTUREBOT',
              team_id: 'T0FIXTURE',
            }))
    const settle = (rejected: unknown) => {
      const next: S110AdapterState =
        outcome === 'ok' ? 'deliverable' : outcome === 'connectFails' ? 'notDeliverable' : 'absent'
      for (const channel of S110_CHANNELS) this.model.adapters.set(channel, next)
      this.model.teamsAdapter = outcome === 'resolverThrows' ? 'absent' : 'deliverable'
      if ((outcome === 'resolverThrows') !== (rejected !== null)) {
        this.violations.push(
          `restart ${outcome} ${rejected === null ? 'resolved' : `rejected: ${String(rejected)}`}`
        )
      }
      this.model.rebuilding = false
      this.model.restartPending = false
      restart.settled = true
      slackBoundary.authTest = null
    }
    void this.reader.restart().then(
      () => settle(null),
      error => settle(error)
    )
  }

  deliver(channel: S110Channel, sender: S110Sender, eventId: S110EventId, label: S110Label): void {
    const model = this.model
    const seq = model.handoffs.length
    const conversationKey = s110ConversationKey(channel, sender)
    const markKey = s110MarkKey(channel, eventId)
    const adapterState = model.adapters.get(channel)!
    const depth = model.queued.get(conversationKey)?.length ?? 0
    const total = [...model.queued.values()].reduce((sum, queue) => sum + queue.length, 0)
    let expected: SlackHandoffResponse
    let expectedReason: S110Handoff['expectedReason']
    if (model.acceptedMarkKeys.has(markKey)) {
      // X1, D1: the accept mark is checked first, in every adapter state and
      // during a rebuild; the repeat takes no queue slot.
      expected = { ok: true }
      expectedReason = 'acceptMarked'
    } else if (!model.rebuilding && adapterState !== 'deliverable') {
      expected = { ok: false, status: 503, error: 'slack_adapter_unavailable' }
      expectedReason = adapterState
    } else if (
      depth >= config.perConversationQueueMaxDepth ||
      total >= config.conversationQueueMaxTotal
    ) {
      expected = { ok: false, status: 429, error: 'conversation_queue_saturated' }
      expectedReason = 'saturated'
    } else {
      expected = { ok: true }
      expectedReason = 'accepted'
    }
    const accepted = expectedReason === 'accepted'
    const handoff: S110Handoff = {
      seq,
      medium: 'slack',
      channel,
      sender,
      eventId,
      label,
      providerEventId: `slack:T0FIXTURE:${S110_SLACK_CHANNEL_ID[channel]}:${eventId}`,
      conversationKey,
      markKey,
      expected,
      expectedReason,
      acceptedDuringRebuild: accepted && model.rebuilding,
      rebuildRestart: accepted && model.rebuilding ? model.restarts.length - 1 : null,
      idleFresh:
        accepted && !model.rebuilding && depth === 0 && !model.acceptedMarkKeys.has(markKey),
      refusedWhileUndeliverable:
        expectedReason === 'acceptMarked' && !model.rebuilding && adapterState !== 'deliverable',
    }
    model.handoffs.push(handoff)
    if (accepted) {
      model.queued.set(conversationKey, [...(model.queued.get(conversationKey) ?? []), seq])
      model.acceptedMarkKeys.add(markKey)
    }
    const request: SlackMessageHandoff = {
      kind: 'slack.message',
      content: label === 'toolClick' ? `tool:a:${s110ClickToken(seq)}` : 'hello bot',
      providerUserId: S110_SLACK_USER_ID[sender],
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: S110_SLACK_CHANNEL_ID[channel],
      providerEventId: `slack:T0FIXTURE:${S110_SLACK_CHANNEL_ID[channel]}:${eventId}`,
      providerMessageTs: s110Ts(seq),
      // A click answers in the thread of its own card.
      responseThreadTs: label === 'toolClick' ? `thread-${seq}` : null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: channel,
      },
      mentionedTargetBot: true,
    }
    if (label === 'toolClick') this.storeClickApproval(request, seq)
    this.answers.push(
      this.reader.handleSlackHandoff(request).then(
        value => {
          handoff.answer = value
          // L-201 witness: on an idle key the answer arrives while the job's
          // authorize is still unanswered (pending, or hung by AuthorizeHang).
          const authorize = this.authorizeBySeq.get(seq)
          handoff.authorizePendingAtAnswer = authorize === 'pending' || authorize === 'hung'
        },
        error => {
          handoff.answer = { threw: String(error) }
        }
      )
    )
  }

  /**
   * The pending approval a tool prompt leaves behind, as the reader stores it,
   * under a slot of its own so the clicks of one sender do not replace each
   * other. The click finds it by its action token, sender and channel.
   */
  private storeClickApproval(request: SlackMessageHandoff, seq: number): void {
    const internals = this.reader as unknown as {
      pendingApprovals: Map<string, Record<string, unknown>>
      slackMessageFromHandoff: (handoff: SlackMessageHandoff) => Message | null
    }
    const original = internals.slackMessageFromHandoff(request)
    if (!original) throw new Error(`click fixture ${seq} is not a valid Slack hand-off`)
    internals.pendingApprovals.set(`s110-click-${seq}`, {
      taskId: `task-${seq}`,
      requestId: `req-${seq}`,
      userId: original.sender,
      channelType: 'slack',
      channelId: original.channelId,
      originalMessage: original,
      createdAt: new Date(),
      actionToken: s110ClickToken(seq),
    })
  }
}

/** Lets every microtask chain finish, so each command starts at a quiet point. */
async function s110Quiesce(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

/**
 * Rest: every scheduled promise released except the hung authorizes, no
 * restart pending, and every queue drained except the hung keys'.
 */
async function s110Rest(real: S110Real): Promise<void> {
  for (let i = 0; i < S110_REST_ITERATIONS; i += 1) {
    await s110Quiesce()
    if (real.scheduler.count() > 0) {
      await real.scheduler.waitOne()
      continue
    }
    const busyKeys = [...real.internals.conversationQueues.keys()].filter(
      key => !real.model.hungKeys.has(key)
    )
    if (!real.model.restartPending && busyKeys.length === 0) {
      await Promise.all(real.answers)
      return
    }
  }
  throw new Error(
    `S110 rest not reached: restartPending=${real.model.restartPending} queues=${[
      ...real.internals.conversationQueues.keys(),
    ].join(',')} scheduled=${real.scheduler.count()}`
  )
}

function s110ViolationsAtRest(model: S110Model, real: S110Real): string[] {
  const violations = [...real.violations]
  for (const handoff of model.handoffs) {
    const { seq } = handoff
    if (JSON.stringify(handoff.answer) !== JSON.stringify(handoff.expected)) {
      violations.push(
        `hand-off ${seq} (${handoff.expectedReason}): answered ${JSON.stringify(handoff.answer)}, expected ${JSON.stringify(handoff.expected)}`
      )
    }
    const answer = handoff.answer as { status?: number; error?: string } | undefined
    // S-201: no answer is `transient` or `provider_event_in_flight`.
    if (answer?.error === 'transient' || answer?.error === 'provider_event_in_flight') {
      violations.push(`S-201: hand-off ${seq} answered ${answer.error}`)
    }
    if (answer?.status === 503) {
      // S-202 and L-203: a 503 leaves no job and creates no task.
      if (real.jobsStarted.includes(seq)) violations.push(`S-202: 503 hand-off ${seq} ran a job`)
      if (real.createSeqs.includes(seq)) {
        violations.push(`L-203: 503 hand-off ${seq} created a task`)
      }
      if (real.approveSeqs.includes(seq)) {
        violations.push(`L-203: 503 click ${seq} reached the approve route`)
      }
      // S-203: no 503 while the rebuild flag was set or for a deliverable adapter.
      if (handoff.acceptedDuringRebuild || handoff.expectedReason === 'accepted') {
        violations.push(`S-203: hand-off ${seq} answered 503 during a rebuild or when deliverable`)
      }
    }
    // X1: a repeat refused by the accept mark takes no queue slot, so it runs
    // no job, creates no task and reaches no approve route.
    if (handoff.expectedReason === 'acceptMarked') {
      if (real.jobsStarted.includes(seq)) violations.push(`X1: refused repeat ${seq} ran a job`)
      if (real.createSeqs.includes(seq)) violations.push(`X1: refused repeat ${seq} created a task`)
      if (real.approveSeqs.includes(seq)) {
        violations.push(`X1: refused click ${seq} reached the approve route`)
      }
    }
    // L-201, observed during the run: an idle key's answer arrives while its
    // authorize is pending.
    if (handoff.idleFresh && handoff.authorizePendingAtAnswer !== true) {
      violations.push(`L-201: hand-off ${seq} on an idle key answered without a pending authorize`)
    }
    // A click whose authorize answered decides its approval exactly once; a
    // chat message never reaches the approve route and a click creates no task.
    const approves = real.approveSeqs.filter(value => value === seq).length
    if (handoff.label === 'chat' && approves > 0) {
      violations.push(`chat hand-off ${seq} reached the approve route`)
    }
    if (handoff.label === 'toolClick') {
      const want = real.authorizeBySeq.get(seq) === 'answered' ? 1 : 0
      if (approves !== want)
        violations.push(`click ${seq}: ${approves} approve calls, expected ${want}`)
      if (real.createSeqs.includes(seq)) violations.push(`click ${seq} created a task`)
    }
    // R217: every key that is not hung completed all its jobs.
    if (
      handoff.expectedReason === 'accepted' &&
      !model.hungKeys.has(handoff.conversationKey) &&
      !real.jobsEnded.includes(seq)
    ) {
      violations.push(`R217: job ${seq} of a free key never ended`)
    }
    // L-202: a Slack job accepted during a rebuild whose restart ended `ok`
    // replies through the rebuilt adapter (Teams replies are checked below).
    if (
      handoff.medium === 'slack' &&
      handoff.rebuildRestart !== null &&
      real.createSeqs.includes(seq)
    ) {
      const restart = model.restarts[handoff.rebuildRestart]!
      const replies = slackBoundary.posts.filter(post => post.text === `reply ${seq}`)
      if (
        restart.outcome === 'ok' &&
        (replies.length !== 1 || replies[0]!.generation !== restart.generation)
      ) {
        violations.push(
          `L-202: job ${seq} replied ${JSON.stringify(replies)}, expected one post from generation ${restart.generation}`
        )
      }
    }
    if (handoff.rebuildRestart !== null && real.approveSeqs.includes(seq)) {
      const restart = model.restarts[handoff.rebuildRestart]!
      const replies = slackBoundary.posts.filter(post => post.threadTs === `thread-${seq}`)
      if (
        restart.outcome === 'ok' &&
        (replies.length !== 1 || replies[0]!.generation !== restart.generation)
      ) {
        violations.push(
          `L-202: click ${seq} replied ${JSON.stringify(replies)}, expected one post from generation ${restart.generation}`
        )
      }
    }
  }
  // R217: the hung keys still hold their jobs.
  for (const key of model.hungKeys) {
    if (!real.internals.conversationQueues.get(key)?.running) {
      violations.push(`R217: hung key ${key} no longer holds its job`)
    }
  }
  // r3 S-7: no queue holds a job and no event is in flight, except the hung keys'.
  for (const key of real.internals.conversationQueues.keys()) {
    if (!model.hungKeys.has(key)) violations.push(`r3 S-7: queue ${key} still holds a job at rest`)
  }
  const hungMarkKeys = new Set(
    [...real.authorizeBySeq.entries()]
      .filter(([, state]) => state === 'hung')
      .map(([seq]) => model.handoffs[seq]!.markKey)
  )
  for (const key of real.internals.inFlightProviderEvents) {
    if (!hungMarkKeys.has(key)) violations.push(`r3 S-7: ${key} still in flight at rest`)
  }
  // One authorize per mark key with an accepted hand-off on a free key, or
  // whose authorize hung; none for a mark key only refused, or only queued
  // behind a hung job (R217).
  const hungSeqByKey = new Map<string, number>()
  for (const [seq, state] of real.authorizeBySeq) {
    if (state === 'hung') hungSeqByKey.set(model.handoffs[seq]!.conversationKey, seq)
  }
  const authorizedMarkKeys = new Set<string>()
  for (const handoff of model.handoffs) {
    if (handoff.expectedReason !== 'accepted') continue
    const hungSeq = hungSeqByKey.get(handoff.conversationKey)
    if (hungSeq === undefined || handoff.seq <= hungSeq) authorizedMarkKeys.add(handoff.markKey)
    // R217: on a hung key, the jobs before the hung one ended and the jobs
    // queued behind it never started.
    if (hungSeq !== undefined && handoff.seq < hungSeq && !real.jobsEnded.includes(handoff.seq)) {
      violations.push(`R217: job ${handoff.seq} before the hung job ${hungSeq} never ended`)
    }
    if (hungSeq !== undefined && handoff.seq > hungSeq && real.jobsStarted.includes(handoff.seq)) {
      violations.push(`R217: job ${handoff.seq} behind the hung job ${hungSeq} started`)
    }
  }
  const markKeys = new Set([
    ...model.handoffs.map(handoff => handoff.markKey),
    ...real.authorizeCallsByMarkKey.keys(),
  ])
  for (const markKey of markKeys) {
    const want = authorizedMarkKeys.has(markKey) ? 1 : 0
    const got = real.authorizeCallsByMarkKey.get(markKey) ?? 0
    if (got !== want) violations.push(`authorize calls of ${markKey}: ${got}, expected ${want}`)
  }
  // A Teams job that created a task replies once through the Teams adapter,
  // unless it waited for a rebuild that left no adapter; a Slack job never does.
  for (const handoff of model.handoffs) {
    if (!real.createSeqs.includes(handoff.seq)) continue
    const teamsReplies = real.teamsActivityTexts.filter(
      text => text === `reply ${handoff.seq}`
    ).length
    const rebuildLeftNoAdapter =
      handoff.rebuildRestart !== null &&
      model.restarts[handoff.rebuildRestart]!.outcome === 'resolverThrows'
    const want = handoff.medium === 'teams' && !rebuildLeftNoAdapter ? 1 : 0
    if (teamsReplies !== want) {
      violations.push(
        `job ${handoff.seq} (${handoff.medium}): ${teamsReplies} Teams replies, expected ${want}`
      )
    }
  }
  // Enrollment: K-101 and S-102 (one confirm per channel and event), L-103
  // (a refused hand-off leaves no mark), S-104 second clause (X102 never
  // replaces an entry), and one confirm per accepted event-less hand-off.
  const marks = (real.reader as unknown as { processedProviderEvents: Map<string, unknown> })
    .processedProviderEvents
  for (const enrollment of model.enrollments) {
    if (
      !enrollment.expected.some(want => JSON.stringify(want) === JSON.stringify(enrollment.answer))
    ) {
      violations.push(
        `enrollment ${enrollment.seq}: answered ${JSON.stringify(enrollment.answer)}, expected one of ${JSON.stringify(enrollment.expected)}`
      )
    }
  }
  for (const channel of S110_CHANNELS) {
    for (const eventId of ['e1', 'e2'] as const) {
      const key = s110EnrollmentKey(channel, eventId)
      const ofKey = model.enrollments.filter(e => e.channel === channel && e.eventId === eventId)
      const accepted = ofKey.filter(e => (e.answer as { ok?: boolean } | undefined)?.ok === true)
      const confirms = real.confirmsByKey.get(key) ?? 0
      if (confirms > 1) violations.push(`K-101: ${confirms} confirm calls of ${key}`)
      if (accepted.length > 0 && confirms !== 1) {
        violations.push(
          `S-102: ${key} accepted ${accepted.length} times, confirmed ${confirms} times`
        )
      }
      if (accepted.length === 0 && (confirms > 0 || marks.has(key))) {
        violations.push(`L-103: ${key} only refused, yet confirmed ${confirms} times or marked`)
      }
      if (confirms === 1 && marks.get(key) !== real.markAtConfirm.get(key)) {
        violations.push(`S-104: the mark of ${key} was replaced after its confirm`)
      }
    }
  }
  const acceptedUnkeyed = model.enrollments.filter(
    e => e.eventId === null && (e.answer as { ok?: boolean } | undefined)?.ok === true
  ).length
  if (real.unkeyedConfirmNonces.length !== acceptedUnkeyed) {
    violations.push(
      `event-less enrollments: ${acceptedUnkeyed} accepted, ${real.unkeyedConfirmNonces.length} confirmed`
    )
  }
  // K-run (R124, R125): an accepted hand-off downloads its result once, a
  // refused one downloads nothing; neither is enqueued (checked in handleMessages).
  for (const run of model.runs) {
    if (!run.expected.some(want => JSON.stringify(want) === JSON.stringify(run.answer))) {
      violations.push(
        `run ${run.seq}: answered ${JSON.stringify(run.answer)}, expected one of ${JSON.stringify(run.expected)}`
      )
    }
    const downloads = real.downloadSeqs.filter(value => value === run.seq).length
    const want = (run.answer as { ok?: boolean } | undefined)?.ok === true ? 1 : 0
    if (downloads !== want) {
      violations.push(`run ${run.seq}: ${downloads} downloads, expected ${want}`)
    }
  }
  // K-201: queue entries within the per-key and total bounds.
  let total = 0
  for (const [key, state] of real.internals.conversationQueues) {
    const depth = state.queue.length + (state.running ? 1 : 0)
    total += depth
    if (depth > config.perConversationQueueMaxDepth) violations.push(`K-201: ${key} holds ${depth}`)
  }
  if (total > config.conversationQueueMaxTotal) violations.push(`K-201: queues hold ${total}`)
  return violations
}

class S110DeliverCommand implements fc.AsyncCommand<S110Model, S110Real> {
  constructor(
    private readonly channel: S110Channel,
    private readonly sender: S110Sender,
    private readonly eventId: S110EventId,
    private readonly label: S110Label
  ) {}

  check(): boolean {
    return true
  }

  async run(_model: S110Model, real: S110Real): Promise<void> {
    real.commandsRun.deliver += 1
    real.deliver(this.channel, this.sender, this.eventId, this.label)
    await s110Quiesce()
  }

  toString(): string {
    return `SlackMessageHandoff(${this.channel},${this.sender},${this.eventId},${this.label})`
  }
}

class S110EnrollmentCommand implements fc.AsyncCommand<S110Model, S110Real> {
  constructor(
    private readonly channel: S110Channel,
    private readonly eventId: S110EnrollmentEventId
  ) {}

  check(): boolean {
    return true
  }

  async run(_model: S110Model, real: S110Real): Promise<void> {
    real.commandsRun.enrollment += 1
    real.enroll(this.channel, this.eventId)
    await s110Quiesce()
  }

  toString(): string {
    return `EnrollmentHandoff(${this.channel},${this.eventId ?? 'none'})`
  }
}

class S110TeamsCommand implements fc.AsyncCommand<S110Model, S110Real> {
  constructor(
    private readonly sender: S110Sender,
    private readonly eventId: S110EventId
  ) {}

  check(): boolean {
    return true
  }

  async run(_model: S110Model, real: S110Real): Promise<void> {
    real.commandsRun.teams += 1
    real.deliverTeams(this.sender, this.eventId)
    await s110Quiesce()
  }

  toString(): string {
    return `TeamsMessageHandoff(${this.sender},${this.eventId})`
  }
}

class S110WorkflowResultCommand implements fc.AsyncCommand<S110Model, S110Real> {
  constructor(private readonly channel: S110Channel) {}

  check(): boolean {
    return true
  }

  async run(_model: S110Model, real: S110Real): Promise<void> {
    real.commandsRun.workflowResult += 1
    real.workflowResult(this.channel)
    await s110Quiesce()
  }

  toString(): string {
    return `WorkflowResultHandoff(${this.channel})`
  }
}

class S110RestartCommand implements fc.AsyncCommand<S110Model, S110Real> {
  constructor(private readonly outcome: S110RestartOutcome) {}

  // One restart at a time (the poll loop), and none while a key is hung or a
  // hang is armed: restart()'s 10 s drain bound is a real timer.
  check(model: Readonly<S110Model>): boolean {
    return !model.restartPending && model.hungKeys.size === 0 && model.armedHangs.size === 0
  }

  async run(_model: S110Model, real: S110Real): Promise<void> {
    real.commandsRun.restart += 1
    real.startRestart(this.outcome)
    await s110Quiesce()
  }

  toString(): string {
    return `Restart(${this.outcome})`
  }
}

class S110ResolveOneCommand implements fc.AsyncCommand<S110Model, S110Real> {
  check(): boolean {
    return true
  }

  async run(_model: S110Model, real: S110Real): Promise<void> {
    real.commandsRun.resolveOne += 1
    if (real.scheduler.count() > 0) await real.scheduler.waitOne()
    await s110Quiesce()
  }

  toString(): string {
    return 'ResolveOne'
  }
}

class S110AuthorizeHangCommand implements fc.AsyncCommand<S110Model, S110Real> {
  constructor(private readonly sender: S110Sender) {}

  check(model: Readonly<S110Model>): boolean {
    return !model.restartPending
  }

  async run(model: S110Model, real: S110Real): Promise<void> {
    real.commandsRun.authorizeHang += 1
    model.armedHangs.add(this.sender)
  }

  toString(): string {
    return `AuthorizeHang(${this.sender})`
  }
}

describe('channel-reader accept-on-enqueue model (S110)', () => {
  it('keeps one job per key, refuses only undeliverable hand-offs and waits for the rebuild, under any answer order', async () => {
    const savedDevMode = config.devMode
    config.devMode = false
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let runs = 0
    const commandCounts = {
      deliver: 0,
      restart: 0,
      resolveOne: 0,
      authorizeHang: 0,
      enrollment: 0,
      workflowResult: 0,
      teams: 0,
    }
    const coverage = {
      runsWithHandoffDuringRebuild: 0,
      notDeliverable503: 0,
      absentAdapter503: 0,
      // Slack repeats channel-reader refused by its accept mark, counted from
      // its own duplicate lines (liveness witness of X1; Addendum 3), and those
      // sent while the adapter could not deliver (D1).
      repeatsRefusedByAcceptMark: 0,
      repeatsRefusedByAcceptMarkWhileUndeliverable: 0,
      runsWithConcurrentJobsOfDifferentKeys: 0,
      hungKeys: 0,
      idleKeyAnswersWithPendingAuthorize: 0,
      restartsOk: 0,
      restartsConnectFails: 0,
      restartsResolverThrows: 0,
      enrollmentEventsDeliveredTwice: 0,
      enrollmentConfirms: 0,
      clicksApproved: 0,
      clicks503: 0,
      clicksApprovedDuringRebuild: 0,
      runsDelivered: 0,
      runs503: 0,
      // Liveness of the conditional checks at rest: L-103, the L-202 reply
      // half, and the Teams reply after a rebuild.
      enrollmentKeysOnlyRefused: 0,
      slackRepliesCheckedAfterOkRebuild: 0,
      teamsRepliesCheckedAfterRebuild: 0,
      teamsAccepted: 0,
      teamsAbsent503: 0,
      teamsReplies: 0,
      teamsAcceptedDuringRebuild: 0,
    }
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands(
            [
              fc
                .tuple(
                  fc.constantFrom(...S110_CHANNELS),
                  fc.constantFrom(...S110_SENDERS),
                  fc.constantFrom(...S110_EVENT_IDS),
                  fc.constantFrom(...S110_LABELS)
                )
                .map(
                  args => new S110DeliverCommand(...args) as fc.AsyncCommand<S110Model, S110Real>
                ),
              fc
                .constantFrom(...S110_RESTART_OUTCOMES)
                .map(
                  outcome => new S110RestartCommand(outcome) as fc.AsyncCommand<S110Model, S110Real>
                ),
              // ResolveOne and the hand-off are drawn more often than a restart
              // or a hang, so a restart settles and is followed by hand-offs.
              fc.constant(new S110ResolveOneCommand()),
              fc.constant(new S110ResolveOneCommand()),
              fc.constant(new S110ResolveOneCommand()),
              fc
                .tuple(
                  fc.constantFrom(...S110_CHANNELS),
                  fc.constantFrom(...S110_SENDERS),
                  fc.constantFrom(...S110_EVENT_IDS),
                  fc.constantFrom(...S110_LABELS)
                )
                .map(
                  args => new S110DeliverCommand(...args) as fc.AsyncCommand<S110Model, S110Real>
                ),
              fc
                .constantFrom(...S110_SENDERS)
                .map(
                  sender =>
                    new S110AuthorizeHangCommand(sender) as fc.AsyncCommand<S110Model, S110Real>
                ),
              fc
                .tuple(
                  fc.constantFrom(...S110_CHANNELS),
                  fc.constantFrom(...S110_ENROLLMENT_EVENT_IDS)
                )
                .map(
                  args => new S110EnrollmentCommand(...args) as fc.AsyncCommand<S110Model, S110Real>
                ),
              fc
                .constantFrom(...S110_CHANNELS)
                .map(
                  channel =>
                    new S110WorkflowResultCommand(channel) as fc.AsyncCommand<S110Model, S110Real>
                ),
              fc
                .tuple(fc.constantFrom(...S110_SENDERS), fc.constantFrom(...S110_EVENT_IDS))
                .map(args => new S110TeamsCommand(...args) as fc.AsyncCommand<S110Model, S110Real>),
            ],
            // Longer sequences, so a restart settles and hand-offs follow it.
            { maxCommands: S110_MAX_COMMANDS, size: 'large' }
          ),
          async (s, commands) => {
            slackBoundary.generation = 0
            slackBoundary.authTest = null
            slackBoundary.posts.length = 0
            // The enrollment block reads the conversation metadata (scheduled)
            // between its accept and its mark.
            slackBoundary.conversationsInfoGate = () =>
              s.schedule(Promise.resolve(), 'conversations.info')
            const model = s110EmptyModel()
            const real = new S110Real(s, model)
            const warnsBefore = warn.mock.calls.length
            try {
              await real.initialize()
              await fc.asyncModelRun(() => ({ model, real }), commands)
              await s110Rest(real)
              expect(s110ViolationsAtRest(model, real)).toEqual([])
            } finally {
              vi.unstubAllGlobals()
            }
            runs += 1
            for (const [name, value] of Object.entries(real.commandsRun)) {
              commandCounts[name as keyof typeof commandCounts] += value
            }
            if (model.handoffs.some(h => h.acceptedDuringRebuild)) {
              coverage.runsWithHandoffDuringRebuild += 1
            }
            coverage.notDeliverable503 += model.handoffs.filter(
              h => h.expectedReason === 'notDeliverable'
            ).length
            coverage.absentAdapter503 += model.handoffs.filter(
              h => h.expectedReason === 'absent'
            ).length
            const acceptDuplicateLines = warn.mock.calls
              .slice(warnsBefore)
              .filter(call =>
                String(call[0]).startsWith('[Main] Duplicate provider message ignored: accepted:')
              ).length
            const refusedRepeats = model.handoffs.filter(h => h.expectedReason === 'acceptMarked')
            // Every repeat the model refuses is one refusal logged by channel-reader.
            expect(acceptDuplicateLines).toBe(refusedRepeats.length)
            coverage.repeatsRefusedByAcceptMark += acceptDuplicateLines
            coverage.repeatsRefusedByAcceptMarkWhileUndeliverable += refusedRepeats.filter(
              h => h.refusedWhileUndeliverable
            ).length
            if (real.maxConcurrentKeys >= 2) coverage.runsWithConcurrentJobsOfDifferentKeys += 1
            coverage.hungKeys += model.hungKeys.size
            coverage.idleKeyAnswersWithPendingAuthorize += model.handoffs.filter(
              h => h.idleFresh && h.authorizePendingAtAnswer
            ).length
            coverage.restartsOk += model.restarts.filter(r => r.outcome === 'ok').length
            coverage.restartsConnectFails += model.restarts.filter(
              r => r.outcome === 'connectFails'
            ).length
            coverage.enrollmentEventsDeliveredTwice += S110_CHANNELS.flatMap(channel =>
              (['e1', 'e2'] as const).filter(
                eventId =>
                  model.enrollments.filter(
                    e =>
                      e.channel === channel &&
                      e.eventId === eventId &&
                      (e.answer as { ok?: boolean } | undefined)?.ok === true
                  ).length >= 2
              )
            ).length
            coverage.enrollmentConfirms +=
              [...real.confirmsByKey.values()].reduce((sum, value) => sum + value, 0) +
              real.unkeyedConfirmNonces.length
            const teams = model.handoffs.filter(h => h.medium === 'teams')
            coverage.teamsAccepted += teams.filter(h => h.expectedReason === 'accepted').length
            coverage.teamsAbsent503 += teams.filter(h => h.expectedReason === 'absent').length
            coverage.teamsReplies += real.teamsActivityTexts.filter(t =>
              t.startsWith('reply ')
            ).length
            coverage.teamsAcceptedDuringRebuild += teams.filter(h => h.acceptedDuringRebuild).length
            coverage.enrollmentKeysOnlyRefused += S110_CHANNELS.flatMap(channel =>
              (['e1', 'e2'] as const).filter(eventId => {
                const ofKey = model.enrollments.filter(
                  e => e.channel === channel && e.eventId === eventId
                )
                return (
                  ofKey.length > 0 &&
                  ofKey.every(e => (e.answer as { ok?: boolean } | undefined)?.ok !== true)
                )
              })
            ).length
            coverage.slackRepliesCheckedAfterOkRebuild += model.handoffs.filter(
              h =>
                h.medium === 'slack' &&
                h.rebuildRestart !== null &&
                model.restarts[h.rebuildRestart]!.outcome === 'ok' &&
                (real.createSeqs.includes(h.seq) || real.approveSeqs.includes(h.seq))
            ).length
            coverage.teamsRepliesCheckedAfterRebuild += model.handoffs.filter(
              h =>
                h.medium === 'teams' &&
                h.rebuildRestart !== null &&
                model.restarts[h.rebuildRestart]!.outcome !== 'resolverThrows' &&
                real.createSeqs.includes(h.seq)
            ).length
            coverage.runsDelivered += real.downloadSeqs.length
            coverage.runs503 += model.runs.filter(
              r => (r.answer as { status?: number } | undefined)?.status === 503
            ).length
            coverage.clicksApproved += real.approveSeqs.length
            coverage.clicks503 += model.handoffs.filter(
              h => h.label === 'toolClick' && h.expected.ok === false && h.expected.status === 503
            ).length
            coverage.clicksApprovedDuringRebuild += model.handoffs.filter(
              h =>
                h.label === 'toolClick' &&
                h.acceptedDuringRebuild &&
                real.approveSeqs.includes(h.seq)
            ).length
            coverage.restartsResolverThrows += model.restarts.filter(
              r => r.outcome === 'resolverThrows'
            ).length
          }
        ),
        { numRuns: S110_NUM_RUNS, seed: S110_SEED }
      )
    } finally {
      config.devMode = savedDevMode
      slackBoundary.authTest = null
      slackBoundary.conversationsInfoGate = null
      log.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    }
    // Reproducibility and volume: the seed, the run count and the witnesses.
    process.stdout.write(
      `S110 seed=${S110_SEED} numRuns=${S110_NUM_RUNS} runs=${runs} commands=${JSON.stringify(commandCounts)} coverage=${JSON.stringify(coverage)}\n`
    )
    expect(runs).toBe(S110_NUM_RUNS)
    for (const [name, value] of Object.entries(commandCounts)) {
      expect(value, `command ${name}`).toBeGreaterThan(0)
    }
    for (const [name, value] of Object.entries(coverage)) {
      expect(value, `coverage ${name}`).toBeGreaterThan(0)
    }
  }, 180_000)
})
