import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { config } from '../config'
import type { ResolvedCredentials } from '../credentials'
import type { SlackHandoffResponse, SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type {
  ChannelAdapter,
  ChannelAttachmentDownloadResult,
  CommunicationChannelCRD,
  DownloadAttachmentOptions,
  Message,
  ProviderAttachmentDescriptorV1,
  ProviderIdentity,
} from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

// The run of every created task ends at once (see the helper).
vi.mock('../progressClient', async () => ({
  createProgressStream: (await import('../testSupport/endedProgressStream'))
    .createEndedProgressStream,
}))

/**
 * M-CR · the channel-reader accept mark model (PR #1764, X1-X3).
 *
 * A real ChannelReader with an rpcClient fake and a Slack adapter stub whose
 * answers fc.scheduler() releases in any order (authorizations, mcp-host
 * forwards, result downloads, attachment ingests, file downloads and Slack
 * posts), so jobs, twins and repeats interleave. Hand-offs are text messages,
 * approval commands, `tool:a:` approval clicks, attachment messages, workflow
 * result clicks and invalid bodies. Each hand-off arrives after a macrotask,
 * as an HTTP request does: every job is then parked on a scheduled answer or
 * on the rebuild. Rebuilds run through the real restart(), its teardown held
 * open between a start and a finish command; the rebuilt adapter is the same
 * stub, able to deliver.
 *
 * The reference model predicts every answer: a hand-off is accepted iff its
 * body is valid, its Key (target, provider event id) has no live mark, its
 * adapter can deliver (or, for a message, a rebuild is under way) and its
 * conversation queue has room. It keeps the invariants of the retired dedupe
 * and mention model: the mention notice, the approval handlers, one
 * authorization per accepted message and one forward per authorized
 * non-command.
 */

const MENTION_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'
const DUPLICATE_PREFIX = '[Main] Duplicate provider message ignored: accepted:'
const MARK_TTL_MS = 10 * 60 * 1000
const MINUTE_MS = 60 * 1000
const QUEUE_DEPTH = 1
const SEED = 1764201
const NUM_RUNS = 200
const CLICK_TOKEN = 'clickfixturetok1'

const TARGETS = ['slack-a', 'slack-b'] as const
/** A small Key pool, so repeats, twins and re-acceptance after a sweep are common. */
const EVENT_IDS = ['e1', 'e2'] as const
/** One sender per pool event id, so two conversations can wait at once. */
const SENDER_OF: Record<(typeof EVENT_IDS)[number], string> = {
  e1: 'U0FIXTUREUSER',
  e2: 'U0FIXTUREUSER2',
}
const HOST_ANSWERS = ['ok', 'retryable'] as const
const ADAPTER_STATES = ['deliverable', 'notDeliverable', 'absent'] as const
const ADVANCE_MINUTES = [3, 6, 11] as const

/**
 * Fixed, labelled contents. The reference model classifies a delivery by its
 * label, never by calling the production recognisers.
 * - `resultClick` is a workflow result button: a hand-off with a `workflowRunId`.
 * - `toolClick` is an approval button: a `tool:a:` action value, routed to the
 *   approval handler without the mention gate.
 * - `attachment` is a `slack.attachment-message.v1` hand-off with one file.
 * - `invalid` has an empty provider user id: a 400 before any mark check.
 */
const CONTENTS = {
  chat: { text: 'hello bot', isCommand: false },
  toolCommand: { text: '/approve', isCommand: true },
  workflowCommand: { text: '/deny my-workflow', isCommand: true },
  notACommand: { text: '/deny always', isCommand: false },
  resultClick: { text: 'Download result', isCommand: false },
  toolClick: { text: `tool:a:${CLICK_TOKEN}`, isCommand: true },
  attachment: { text: 'analyze this', isCommand: false },
  invalid: { text: 'hello bot', isCommand: false },
} as const
type ContentLabel = keyof typeof CONTENTS

type Target = (typeof TARGETS)[number]
type EventId = (typeof EVENT_IDS)[number]
type HostAnswer = (typeof HOST_ANSWERS)[number]
type AdapterState = (typeof ADAPTER_STATES)[number]

type Outcome = 'accepted' | 'markRefused' | 'invalid' | 'unavailable' | 'saturated'

type Delivery = {
  seq: number
  target: Target
  eventId: string
  sender: string
  label: ContentLabel
  mentioned: boolean
  authorized: boolean
  hostAnswer: HostAnswer
  adapterState: AdapterState
  duringRebuild: boolean
  fill: boolean
  outcome: Outcome
}

type Model = {
  deliveries: Delivery[]
  /** Live accept marks: Key -> the time it was accepted. */
  live: Map<string, number>
  now: number
  /** The adapter outside a rebuild; a rebuild ends with a deliverable adapter. */
  adapterState: AdapterState
  rebuilding: boolean
  rebuilds: number
  /** Keys accepted during the rebuild under way (R35). */
  acceptedThisRebuild: Set<string>
  rebuildMarkRefusals: number
  /** Conversation (sender) -> seqs of accepted messages whose job has not ended. */
  queued: Map<string, number[]>
  swept: number
  reacceptedAfterSweep: number
  everSwept: Set<string>
  /** Mark refusals that came while the accepted copy's job was not yet authorized (R11). */
  refusedWhileJobPending: number
  fillCommands: number
  fillSaturated: number
  /** Invalid bodies sent while their Key had a live mark: still a 400 (X1 after the body check). */
  invalidWithLiveMark: number
}

const INVALID: SlackHandoffResponse = {
  ok: false,
  status: 400,
  error: 'invalid_slack_message_handoff',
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

/** The result of a task that ended, read from mcp-host's task result route. */
const completedResponse: MessageResponse = { success: true, status: 'completed', response: 'ok' }
/** What `RPCClient.sendMessage` returns when the request fails: it never throws. */
const retryableResponse: MessageResponse = {
  success: false,
  error: {
    code: 'LLM_API_CALL_FAILED',
    message: 'fetch failed',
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

/**
 * The two target channels after `edit` edits of their specs. They share one bot
 * token, so both are bound to one adapter, stored under the first one's key.
 */
function slackChannels(edit: number): CommunicationChannelCRD[] {
  return TARGETS.map(name =>
    adapterTestChannel('slack', name, {
      spec: { slackSettings: { workspaceId: 'T0FIXTURE', botHandle: `fixture-bot-${edit}` } },
    })
  )
}
const SLACK_ADAPTER_KEY = channelAdapterKey('slack', slackChannels(0)[0]!)

const isMessageBranch = (label: ContentLabel): boolean =>
  label !== 'resultClick' && label !== 'invalid'

/** Let every job, forward and reply run until it waits on the scheduler or a gate. */
function macrotask(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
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
  attachmentDownloads = 0
  /** Index of the first console.warn call of this run. */
  private readonly warnStart = vi.mocked(console.warn).mock.calls.length
  /** The authorization answer of each accepted Key, set when it is accepted. */
  readonly authorizedFor = new Map<string, boolean>()
  readonly hostAnswerFor = new Map<number, HostAnswer>()
  /** The delivery of each final answer written over its status message. */
  readonly finalAnswerSeqs: number[] = []
  readonly adapter: ChannelAdapter & { deliverable: boolean }
  readonly adapters: Map<string, ChannelAdapter>
  readonly reader: ChannelReader
  /** The restart() under way, and the gate that holds its teardown open. */
  restarting: Promise<void> | null = null
  private openRebuild: (() => void) | null = null

  constructor(
    readonly scheduler: fc.Scheduler,
    private readonly model: Model
  ) {
    const released = <T>(label: string, produce: () => T): Promise<T> =>
      scheduler.schedule(Promise.resolve(), label).then(produce)
    const rpc: NonNullable<ChannelReaderOptions['rpcClient']> = {
      healthCheck: vi.fn(async () => true),
      sendMessage: vi.fn((message: Message) => {
        const seq = seqFromTs(message.messageId)
        this.forwardedSeqs.push(seq)
        const answer = this.hostAnswerFor.get(seq)
        return released(`forward ${seq} ${answer}`, () => {
          if (answer === 'retryable') return retryableResponse
          // mcp-host's answer to an async create (mcp-host/src/messageHandler.ts).
          return { success: true, taskId: `task-${seq}`, status: 'pending' as const }
        })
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
      downloadWorkflowResultByRun: vi.fn((message: Message) => {
        const seq = seqFromTs(message.messageId)
        this.downloadSeqs.push(seq)
        return released(`result download ${seq}`, () => ({
          success: true,
          response: 'workflow result fixture',
        }))
      }),
      ingestChannelAttachment: vi.fn(meta =>
        released(`attachment ingest ${meta.messageId}`, () => ({
          ok: true as const,
          attachmentId: `att-${meta.providerAttachmentId}`,
          fileReference: { name: meta.filename ?? 'file.bin' },
          expiresAt: '2026-12-01T00:00:00.000Z',
        }))
      ),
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
      lookUpNames: noSlackNames,
      fetchMessages: vi.fn(async () => []),
      // The Slack context read (PR11) of a mention finds an empty conversation.
      readHistory: vi.fn(async () => []),
      readThread: vi.fn(async () => undefined),
      sendMessage: vi.fn((_channelId: string, content: string, replyTo?: string) => {
        this.sent.push({ threadTs: replyTo, content })
        const id = `sent-${this.sent.length}`
        return released(`slack post ${id}`, () => id)
      }),
      editMessage: vi.fn(
        async (
          _channelId: string,
          _messageId: string,
          content: string,
          options?: { runId?: string }
        ) => {
          // The task id of a forward is `task-<seq>`.
          if (content === completedResponse.response) {
            this.finalAnswerSeqs.push(Number(options?.runId?.replace('task-', '')))
          }
        }
      ),
      downloadAttachment: vi.fn(
        (
          descriptor: ProviderAttachmentDescriptorV1,
          _options?: DownloadAttachmentOptions
        ): Promise<ChannelAttachmentDownloadResult> => {
          this.attachmentDownloads += 1
          return released(`attachment download ${descriptor.providerAttachmentId}`, () => ({
            ok: true as const,
            bytes: Buffer.from('attachment fixture bytes'),
            filename: descriptor.filename,
            declaredMediaType: descriptor.declaredMediaType,
          }))
        }
      ),
    }
    this.adapter = adapter
    this.adapters = new Map<string, ChannelAdapter>([[SLACK_ADAPTER_KEY, adapter]])
    this.reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: this.adapters,
      channels: slackChannels(0),
    })
    const internals = this.reader as unknown as {
      watcher: { getChannels: () => CommunicationChannelCRD[] }
      channels: CommunicationChannelCRD[]
      shutdownAdapters: () => Promise<void>
      initializeAdapters: (resolved: Map<string, ResolvedCredentials>) => Promise<void>
      handleMessages: (messages: Message[]) => Promise<void>
      handleApprovalCommand: (msg: Message, ...rest: unknown[]) => Promise<void>
      workflowApprovalCoordinator: {
        handleDecisionCommand: (msg: Message, ...rest: unknown[]) => Promise<void>
      }
    }
    // restart() rebuilds the adapters only for a set that differs from the
    // running one, so each read of the watcher returns an edited set.
    let edits = 0
    internals.watcher = { getChannels: () => slackChannels(++edits) }
    const shutdown = internals.shutdownAdapters.bind(this.reader)
    internals.shutdownAdapters = async () => {
      // restart() drained the queues and set its rebuild promise: the real
      // teardown clears the adapters, then the gate holds the rebuild open
      // until the finish command.
      this.model.rebuilding = true
      await shutdown()
      await new Promise<void>(resolve => {
        this.openRebuild = resolve
      })
    }
    const initialize = internals.initializeAdapters.bind(this.reader)
    internals.initializeAdapters = async () => {
      // The rebuilt adapter: the same stub, able to deliver, bound to the
      // channels of the new set by the real initializeAdapters.
      adapter.deliverable = true
      this.adapters.set(SLACK_ADAPTER_KEY, adapter)
      await initialize(channelCredentials(internals.channels, { sharedToken: true }))
    }
    const handleMessages = internals.handleMessages.bind(this.reader)
    internals.handleMessages = async messages => {
      const seq = seqFromTs(messages[0]!.messageId)
      try {
        await handleMessages(messages)
      } finally {
        // The job's queue slot is free from here on.
        const delivery = this.model.deliveries[seq]
        const queue = delivery ? this.model.queued.get(delivery.sender) : undefined
        const index = queue ? queue.indexOf(seq) : -1
        if (queue && index >= 0) queue.splice(index, 1)
        if (queue && queue.length === 0) this.model.queued.delete(delivery!.sender)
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

  /** Binds the two channels to the adapter stub, as start() does. */
  async start(): Promise<void> {
    await this.reader.initializeAdapters(new Map())
  }

  async startRebuild(): Promise<void> {
    this.restarting = this.reader.restart()
    // restart() first drains the queues, whose jobs wait on the scheduler.
    while (!this.openRebuild) {
      if (this.scheduler.count() > 0) await this.scheduler.waitAll()
      else await macrotask()
    }
  }

  async finishRebuild(): Promise<void> {
    const open = this.openRebuild!
    this.openRebuild = null
    open()
    await this.restarting
    this.restarting = null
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

type DeliverySpec = {
  target: Target
  eventId: string
  sender: string
  label: ContentLabel
  mentioned: boolean
  authorized: boolean
  hostAnswer: HostAnswer
  fill: boolean
}

function buildHandoff(spec: DeliverySpec, seq: number): SlackMessageHandoff {
  const base = {
    content: CONTENTS[spec.label].text,
    providerUserId: spec.label === 'invalid' ? '' : spec.sender,
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: `slack:T0FIXTURE:C0FIXTURE:${spec.eventId}`,
    providerMessageTs: messageTs(seq),
    responseThreadTs: messageTs(seq),
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: spec.target,
    },
    mentionedTargetBot: spec.mentioned,
  }
  if (spec.label === 'attachment') {
    return {
      ...base,
      kind: 'slack.attachment-message.v1',
      attachments: [
        {
          providerAttachmentId: 'F0FIXTURE',
          filename: 'report.pdf',
          declaredMediaType: 'application/pdf',
          reportedSizeBytes: 24,
          downloadRef: {
            provider: 'slack',
            fileId: 'F0FIXTURE',
            urlPrivateDownload:
              'https://files.slack.com/files-pri/T0FIXTURE-F0FIXTURE/download/report.pdf',
          },
        },
      ],
    } as SlackMessageHandoff
  }
  return {
    ...base,
    kind: 'slack.message',
    ...(spec.label === 'resultClick'
      ? { workflowRunId: 'run-fixture-1', slackEventKind: 'block_actions' as const }
      : {}),
    ...(spec.label === 'toolClick' ? { slackEventKind: 'block_actions' as const } : {}),
  }
}

/** The reference answer of a hand-off, from the model state alone. */
function predict(model: Model, spec: DeliverySpec): Outcome {
  if (spec.label === 'invalid') return 'invalid'
  // D1: the mark check comes before any adapter check.
  if (model.live.has(markKey(spec.target, spec.eventId))) return 'markRefused'
  // A rebuild's teardown has cleared the adapters.
  const adapterState = model.rebuilding ? 'absent' : model.adapterState
  if (spec.label === 'resultClick') return adapterState === 'absent' ? 'unavailable' : 'accepted'
  // A message may be queued during a rebuild: its job waits for the rebuild.
  if (!model.rebuilding && adapterState !== 'deliverable') return 'unavailable'
  const depth = model.queued.get(spec.sender)?.length ?? 0
  let total = 0
  for (const seqs of model.queued.values()) total += seqs.length
  if (depth >= config.perConversationQueueMaxDepth || total >= config.conversationQueueMaxTotal) {
    return 'saturated'
  }
  return 'accepted'
}

const ANSWER_OF: Record<Outcome, SlackHandoffResponse> = {
  accepted: { ok: true },
  markRefused: { ok: true },
  invalid: INVALID,
  unavailable: UNAVAILABLE,
  saturated: SATURATED,
}

async function deliver(model: Model, real: Real, spec: DeliverySpec): Promise<Outcome> {
  const key = markKey(spec.target, spec.eventId)
  const seq = model.deliveries.length
  // Every job, forward and download runs until it waits on the scheduler or
  // the rebuild gate, so the queue the model tracks is the queue at rest.
  await macrotask()
  const outcome = predict(model, spec)
  real.hostAnswerFor.set(seq, spec.hostAnswer)
  // The queue worker may ask for the authorization before the hand-off
  // returns, so the answer is set first. A Key with no live mark has no job
  // pending (sweeps run only after a settle), so this never changes the
  // answer of a job already queued.
  if (outcome === 'accepted' && isMessageBranch(spec.label)) {
    real.authorizedFor.set(key, spec.authorized)
    const queue = model.queued.get(spec.sender) ?? []
    queue.push(seq)
    model.queued.set(spec.sender, queue)
  }
  if (outcome === 'invalid' && model.live.has(key)) model.invalidWithLiveMark += 1
  if (outcome === 'markRefused') {
    const acceptedMessages = model.deliveries.filter(
      d =>
        d.outcome === 'accepted' && isMessageBranch(d.label) && markKey(d.target, d.eventId) === key
    ).length
    const answered = real.authorizationsAnswered.filter(k => k === key).length
    if (answered < acceptedMessages) model.refusedWhileJobPending += 1
    if (model.rebuilding && model.acceptedThisRebuild.has(key)) model.rebuildMarkRefusals += 1
  }
  model.deliveries.push({
    seq,
    ...spec,
    adapterState: model.adapterState,
    duringRebuild: model.rebuilding,
    outcome,
  })
  const answer = await real.reader.handleSlackHandoff(buildHandoff(spec, seq))
  expect(answer, `delivery ${seq} ${JSON.stringify(spec)}`).toEqual(ANSWER_OF[outcome])
  if (outcome === 'accepted') {
    if (model.everSwept.has(key)) model.reacceptedAfterSweep += 1
    model.live.set(key, model.now)
    if (model.rebuilding) model.acceptedThisRebuild.add(key)
  }
  // S-a, L2: the real marks equal the reference marks after every hand-off.
  expect(real.acceptMarks(), `marks after delivery ${seq}`).toEqual([...model.live.keys()].sort())
  return outcome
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
  // still waits on its authorization (R11), or during a rebuild (R35).
  check(): boolean {
    return true
  }

  async run(model: Model, real: Real): Promise<void> {
    await deliver(model, real, {
      target: this.target,
      eventId: this.eventId,
      sender: SENDER_OF[this.eventId],
      label: this.label,
      mentioned: this.mentioned,
      authorized: this.authorized,
      hostAnswer: this.hostAnswer,
      fill: false,
    })
  }

  toString(): string {
    return `Deliver(${this.target},${this.eventId},${this.label},${this.mentioned ? 'mentioned' : 'bare'},${this.authorized ? 'authorized' : 'unauthorized'},${this.hostAnswer})`
  }
}

/**
 * Fresh posts of one conversation until its queue refuses one: each has a new
 * Key, so only the queue (or the adapter) can refuse it.
 */
class FillQueueCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly eventId: EventId) {}

  check(): boolean {
    return true
  }

  async run(model: Model, real: Real): Promise<void> {
    model.fillCommands += 1
    const sender = SENDER_OF[this.eventId]
    for (let attempt = 0; attempt <= QUEUE_DEPTH; attempt += 1) {
      const outcome = await deliver(model, real, {
        target: 'slack-a',
        eventId: `fill${model.deliveries.length}`,
        sender,
        label: 'chat',
        mentioned: false,
        authorized: true,
        hostAnswer: 'ok',
        fill: true,
      })
      if (outcome === 'saturated') {
        model.fillSaturated += 1
        return
      }
      if (outcome !== 'accepted') return
    }
    // QUEUE_DEPTH + 1 fresh posts were accepted: the queue never refused one.
    expect.fail(`FillQueue(${sender}): ${QUEUE_DEPTH + 1} posts accepted at depth ${QUEUE_DEPTH}`)
  }

  toString(): string {
    return `FillQueue(${SENDER_OF[this.eventId]})`
  }
}

class StartRebuildCommand implements fc.AsyncCommand<Model, Real> {
  check(model: Readonly<Model>): boolean {
    return !model.rebuilding
  }

  async run(model: Model, real: Real): Promise<void> {
    await real.startRebuild()
    await macrotask()
    expect(model.rebuilding).toBe(true)
    model.rebuilds += 1
    model.acceptedThisRebuild.clear()
  }

  toString(): string {
    return 'StartRebuild'
  }
}

async function finishRebuild(model: Model, real: Real): Promise<void> {
  await real.finishRebuild()
  model.rebuilding = false
  model.adapterState = 'deliverable'
  model.acceptedThisRebuild.clear()
}

class FinishRebuildCommand implements fc.AsyncCommand<Model, Real> {
  check(model: Readonly<Model>): boolean {
    return model.rebuilding
  }

  async run(model: Model, real: Real): Promise<void> {
    await finishRebuild(model, real)
  }

  toString(): string {
    return 'FinishRebuild'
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

/** Release every scheduled answer until the queues and the detached result clicks are done. */
async function settle(real: Real): Promise<void> {
  for (;;) {
    let drained = false
    const drain = real.reader.flushConversationQueues().then(() => {
      drained = true
    })
    while (!drained) {
      if (real.scheduler.count() > 0) await real.scheduler.waitAll()
      else await macrotask()
    }
    await drain
    await macrotask()
    if (real.scheduler.count() === 0) return
    await real.scheduler.waitAll()
  }
}

class AdapterCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly state: AdapterState) {}

  check(model: Readonly<Model>): boolean {
    return !model.rebuilding && model.adapterState !== this.state
  }

  async run(model: Model, real: Real): Promise<void> {
    // Change the adapter only between jobs, so an accepted job always meets
    // the adapter it was accepted with.
    await settle(real)
    real.adapter.deliverable = this.state === 'deliverable'
    if (this.state === 'absent') real.adapters.delete(SLACK_ADAPTER_KEY)
    else real.adapters.set(SLACK_ADAPTER_KEY, real.adapter)
    model.adapterState = this.state
  }

  toString(): string {
    return `Adapter(${this.state})`
  }
}

class AdvanceAndSweepCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly minutes: number) {}

  check(model: Readonly<Model>): boolean {
    return !model.rebuilding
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

/** The invariants, evaluated with no answer pending and no rebuild open. */
function violationsAtRest(model: Model, real: Real): string[] {
  const violations: string[] = []

  // S-a, S-b, L2: the real marks are the reference marks.
  const marks = real.acceptMarks()
  const expectedMarks = [...model.live.keys()].sort()
  if (JSON.stringify(marks) !== JSON.stringify(expectedMarks)) {
    violations.push(`marks ${JSON.stringify(marks)} != ${JSON.stringify(expectedMarks)}`)
  }
  if (model.queued.size > 0) {
    violations.push(`jobs never ended: ${JSON.stringify([...model.queued])}`)
  }

  // L1, C-a: one authorization (one queue slot) per accepted message, none
  // for a copy refused by a mark, a 400, a 503 or a 429.
  const expectedAuthorized = model.deliveries
    .filter(d => d.outcome === 'accepted' && isMessageBranch(d.label))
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

  const noticeSeqs = real.sent
    .filter(reply => reply.content === MENTION_NOTICE)
    .map(reply => seqFromTs(reply.threadTs))
  let expectedNotices = 0
  let expectedAttachmentDownloads = 0
  for (const d of model.deliveries) {
    const accepted = d.outcome === 'accepted'
    const acted = accepted && isMessageBranch(d.label) && d.authorized
    const isCommand = CONTENTS[d.label].isCommand
    // A text approval command needs the mention; an approval button does not.
    const gated = d.label === 'toolCommand' || d.label === 'workflowCommand'
    const wantNotice = acted && gated && !d.mentioned ? 1 : 0
    const wantHandler = acted && isCommand && (d.mentioned || !gated) ? 1 : 0
    // L1 for result clicks: one download per accepted click.
    const wantDownload = accepted && d.label === 'resultClick' ? 1 : 0
    if (acted && d.label === 'attachment') expectedAttachmentDownloads += 1
    expectedNotices += wantNotice
    const got = {
      notice: count(noticeSeqs, d.seq),
      handler: count(real.handlerSeqs, d.seq),
      download: count(real.downloadSeqs, d.seq),
      forward: count(real.forwardedSeqs, d.seq),
      finalAnswer: count(real.finalAnswerSeqs, d.seq),
    }
    // One forward per authorized non-command.
    const wantForward = acted && !isCommand ? 1 : 0
    // One final answer per forward the Host took.
    const wantFinalAnswer = wantForward === 1 && d.hostAnswer !== 'retryable' ? 1 : 0
    if (
      got.notice !== wantNotice ||
      got.handler !== wantHandler ||
      got.download !== wantDownload ||
      got.forward !== wantForward ||
      got.finalAnswer !== wantFinalAnswer
    ) {
      violations.push(
        `delivery ${d.seq} ${JSON.stringify(d)}: got ${JSON.stringify(got)}, want notice ${wantNotice} handler ${wantHandler} download ${wantDownload} forward ${wantForward} final answer ${wantFinalAnswer}`
      )
    }
  }
  if (noticeSeqs.length !== expectedNotices) {
    violations.push(`notices ${noticeSeqs.length} != ${expectedNotices}`)
  }
  // One file download per authorized attachment message, none for a refused copy.
  if (real.attachmentDownloads !== expectedAttachmentDownloads) {
    violations.push(
      `attachment downloads ${real.attachmentDownloads} != ${expectedAttachmentDownloads}`
    )
  }
  for (const seq of real.handlerSeqs) {
    const d = model.deliveries[seq]
    if (!d?.mentioned && d?.label !== 'toolClick')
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
  check(model: Readonly<Model>): boolean {
    return !model.rebuilding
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
  it('accepts each Key once per mark life under any order of jobs, answers, adapters, rebuilds and sweeps', async () => {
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
      invalid400: 0,
      invalid400WithLiveMark: 0,
      unavailable503: 0,
      saturated429: 0,
      acceptedClicks: 0,
      acceptedToolClicks: 0,
      toolClickHandlerEntries: 0,
      acceptedAttachments: 0,
      attachmentDownloads: 0,
      rebuilds: 0,
      acceptedDuringRebuild: 0,
      acceptedDuringRebuildWithUndeliverableAdapter: 0,
      clicksRefusedDuringRebuild: 0,
      rebuildMarkRefusalsOfSameRebuild: 0,
      fillCommands: 0,
      fillSaturated429: 0,
      marksSwept: 0,
      reacceptedAfterSweep: 0,
      eventIdsAcceptedOnBothTargets: 0,
      notices: 0,
      handlerEntries: 0,
      forwards: 0,
      finalAnswers: 0,
      retryableForwards: 0,
      unauthorizedAccepted: 0,
    }
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands(
            [
              // Listed four times so hand-offs outnumber the other commands.
              deliverCommand,
              deliverCommand,
              deliverCommand,
              deliverCommand,
              fc
                .constantFrom(...EVENT_IDS)
                .map(id => new FillQueueCommand(id) as fc.AsyncCommand<Model, Real>),
              fc
                .constantFrom(...ADAPTER_STATES)
                .map(state => new AdapterCommand(state) as fc.AsyncCommand<Model, Real>),
              fc
                .constantFrom(...ADVANCE_MINUTES)
                .map(m => new AdvanceAndSweepCommand(m) as fc.AsyncCommand<Model, Real>),
              fc.constant(new StartRebuildCommand()),
              fc.constant(new FinishRebuildCommand()),
              fc.constant(new SettleCommand()),
              fc.constant(new ResolveOneCommand()),
            ],
            { maxCommands: 60, size: '+1' }
          ),
          async (s, commands) => {
            const start = new Date('2026-12-01T10:00:00.000Z').getTime()
            vi.setSystemTime(start)
            const model: Model = {
              deliveries: [],
              live: new Map(),
              now: start,
              adapterState: 'deliverable',
              rebuilding: false,
              rebuilds: 0,
              acceptedThisRebuild: new Set(),
              rebuildMarkRefusals: 0,
              queued: new Map(),
              swept: 0,
              reacceptedAfterSweep: 0,
              everSwept: new Set(),
              refusedWhileJobPending: 0,
              fillCommands: 0,
              fillSaturated: 0,
              invalidWithLiveMark: 0,
            }
            const real = new Real(s, model)
            await real.start()
            await fc.asyncModelRun(() => ({ model, real }), commands)
            if (model.rebuilding) await finishRebuild(model, real)
            await settle(real)
            expect(violationsAtRest(model, real)).toEqual([])
            runs += 1
            const accepted = model.deliveries.filter(d => d.outcome === 'accepted')
            const refused = model.deliveries.filter(d => d.outcome === 'markRefused')
            if (real.maxPendingAuthorizations >= 2) coverage.runsWithConcurrentAuthorizations += 1
            coverage.markRefusals += refused.length
            coverage.markRefusalsWhileAdapterCannotDeliver += refused.filter(
              d => d.adapterState !== 'deliverable' || d.duringRebuild
            ).length
            coverage.clickMarkRefusals += refused.filter(d => d.label === 'resultClick').length
            const invalid = model.deliveries.filter(d => d.outcome === 'invalid')
            coverage.invalid400 += invalid.length
            coverage.invalid400WithLiveMark += model.invalidWithLiveMark
            coverage.unavailable503 += model.deliveries.filter(
              d => d.outcome === 'unavailable'
            ).length
            coverage.saturated429 += model.deliveries.filter(d => d.outcome === 'saturated').length
            coverage.acceptedClicks += accepted.filter(d => d.label === 'resultClick').length
            coverage.acceptedToolClicks += accepted.filter(d => d.label === 'toolClick').length
            coverage.toolClickHandlerEntries += real.handlerSeqs.filter(
              seq => model.deliveries[seq]?.label === 'toolClick'
            ).length
            coverage.acceptedAttachments += accepted.filter(d => d.label === 'attachment').length
            coverage.attachmentDownloads += real.attachmentDownloads
            coverage.rebuilds += model.rebuilds
            coverage.acceptedDuringRebuild += accepted.filter(d => d.duringRebuild).length
            coverage.acceptedDuringRebuildWithUndeliverableAdapter += accepted.filter(
              d => d.duringRebuild && d.adapterState !== 'deliverable'
            ).length
            coverage.clicksRefusedDuringRebuild += model.deliveries.filter(
              d => d.duringRebuild && d.label === 'resultClick' && d.outcome === 'unavailable'
            ).length
            coverage.rebuildMarkRefusalsOfSameRebuild += model.rebuildMarkRefusals
            coverage.fillCommands += model.fillCommands
            coverage.fillSaturated429 += model.fillSaturated
            coverage.marksSwept += model.swept
            coverage.reacceptedAfterSweep += model.reacceptedAfterSweep
            coverage.eventIdsAcceptedOnBothTargets += EVENT_IDS.filter(id =>
              TARGETS.every(target => accepted.some(d => d.target === target && d.eventId === id))
            ).length
            coverage.notices += real.sent.filter(reply => reply.content === MENTION_NOTICE).length
            coverage.handlerEntries += real.handlerSeqs.length
            coverage.forwards += real.forwardedSeqs.length
            coverage.finalAnswers += real.finalAnswerSeqs.length
            const forwardedAccepted = accepted.filter(
              d => d.authorized && !CONTENTS[d.label].isCommand && isMessageBranch(d.label)
            )
            coverage.retryableForwards += forwardedAccepted.filter(
              d => d.hostAnswer === 'retryable'
            ).length
            coverage.unauthorizedAccepted += accepted.filter(
              d => !d.authorized && isMessageBranch(d.label)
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
  }, 120_000)
})
