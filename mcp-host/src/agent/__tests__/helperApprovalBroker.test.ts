/**
 * The helper-approval broker on a real AgentStateMachine: a per-parent-turn
 * FIFO queue with one visible card, decided through the ordinary approve and
 * deny handlers and their binding checks, with its own 10-minute expiry, and
 * withdrawn by a cancel, `stop()`, a parent abort or the spawn deadline. A
 * visible card is shown on the parent's real progress reporter, announced on
 * the core events, traced, captured into prompt history, and moves the
 * parent's session out of the running set.
 *
 * The parent is a stub executor in `processing`, as a parent is while its
 * spawn call runs. The Host's approval timeout is 1 minute, so a card that
 * used it instead of its own 10 minutes would expire early.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { shellCardDescriptor } from '../../core/approval/shellCard'
import {
  pendingApprovalDisplayNameOverride,
  pendingApprovalWireFields,
  setPendingApprovalDisplayNameOverride,
} from '../../core/conversation/pendingApprovalView'
import { ToolError, ToolErrorCode } from '../../core/errors'
import type { Tool } from '../../core/interfaces'
import { executeWithTimeout } from '../../core/orchestration/toolExecutionTimeout'
import { BasicSafety } from '../../core/safety/safety'
import type { PendingApproval } from '../../core/types'
import { wireActivityEvents } from '../../eventWiring'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { logger } from '../../logger'
import { IncomingMessageHandler, type PendingTaskEntry } from '../../messageHandler'
import { getDisplayName } from '../../progress/intentExtraction'
import { SseProgressReporter, progressReporterRegistry } from '../../progress/sseProgressReporter'
import type { ProgressEvent, SuspendedEvent } from '../../progress/types'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { ResultStore } from '../../resultStore'
import { pendingApprovalsForStatus } from '../../server/statusProjection'
import { SessionProcessor } from '../../session/sessionProcessor'
import { createHelperClock } from '../../subAgents/helperClock'
import { HELPER_CARD_EXPIRY_MS } from '../../subAgents/limits'
import type { GovernedRunEvent } from '../../usage/usageReporter'
import {
  type HelperApprovalBroker,
  type HelperCardOutcome,
  type HelperCardRequest,
  type HelperRecheck,
  withdrawalCause,
} from '../helperApprovalBroker'
import { AgentStateMachine } from '../stateMachine'

const APPROVAL_TIMEOUT_MS = 60_000
const PARENT = 'task-parent'
const OWNER = 'owner-1'
// rpc-proxy names the Host ref as the channel id of a Desktop decision.
const HOST_REF = 'host-ref-fixture'
const RPC = { channelType: 'rpc', channelId: HOST_REF }
const SESSION_KEY = `${OWNER}:rpc:agent:chat-1`
// A ConfigStore secret, as the executor's reporter redacts it.
const SECRET = { name: 'DEPLOY_TOKEN', value: 'fake-deploy-secret-fixture-91c4' }

/**
 * Copied from control-api, the source of truth:
 * control-api/src/services/tracing/workflowRunBindingResolver.ts:12, 15-16
 * (`UUID_PATTERN`, `TASK_EVENT_SOURCE`) and 181-193 (`directApprovalStatus`).
 * An approval trace whose source id does not match, or whose `:approval:`
 * segment is not its approval request id, is not an approval for control-api.
 */
const CONTROL_API_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CONTROL_API_TASK_EVENT_SOURCE =
  /^task:([^:]{1,128}):(start|end|llm:[^:]+|tool:[^:]+|approval:[^:]+:[^:]+)$/
function controlApiDirectApprovalStatus(
  event: Pick<GovernedRunEvent, 'eventType' | 'approvalRequestId' | 'sourceEventId' | 'payload'>
): 'requested' | 'approved' | 'denied' | null {
  if (event.eventType !== 'approval') return null
  if (!event.approvalRequestId || !CONTROL_API_UUID_PATTERN.test(event.approvalRequestId))
    return null
  const source = /:approval:([^:]+):(requested|approved|denied)$/.exec(event.sourceEventId)
  if (source?.[1]?.toLowerCase() !== event.approvalRequestId.toLowerCase()) return null
  const sourceStatus = source[2]
  const payloadStatus = (event.payload as { status?: unknown } | undefined)?.status
  return sourceStatus && payloadStatus === sourceStatus
    ? (sourceStatus as 'requested' | 'approved' | 'denied')
    : null
}

type MapEntry = {
  kind?: 'helper'
  taskId: string
  timerId?: ReturnType<typeof setTimeout>
  expiresAt?: number
}

type Internals = {
  activeExecutors: Map<string, unknown>
  approvalMap: Map<string, MapEntry>
}

function stubParent(message: Record<string, unknown> = {}, id = PARENT) {
  const sourceTask = {
    id,
    source: 'channel',
    sourceMessage: {
      content: 'research these companies',
      sender: OWNER,
      channelType: 'rpc',
      channelId: HOST_REF,
      messageId: 'msg-1',
      timestamp: new Date().toISOString(),
      hostRef: HOST_REF,
      ...message,
    },
    priority: 'normal',
    status: 'pending',
    conversationHistory: [],
    createdAt: new Date(),
  } as unknown as Task
  return {
    executorState: 'processing' as const,
    pendingApproval: undefined,
    sessionKey: SESSION_KEY,
    sourceTask,
    resumeAfterApproval: vi.fn(async () => {}),
    deny: vi.fn(async () => {}),
    abort: vi.fn(),
    waitForCompletion: vi.fn(async () => {}),
  }
}

/** Reporters registered by a test; the registry is a module singleton. */
const registeredReporters: string[] = []

function harness(message: Record<string, unknown> = {}, withParent = true, parentId = PARENT) {
  const lifecycle = new TaskLifecycle()
  const queue = new MessageQueue()
  queue.setLifecycle(lifecycle)
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    approvalTimeout: APPROVAL_TIMEOUT_MS,
  })
  const internals = agent as unknown as Internals
  const parent = stubParent(message, parentId)
  if (withParent) internals.activeExecutors.set(parentId, parent)
  // The parent's reporter, as the executor builds it (taskExecutor.ts
  // ensureProgressReporter): the lifecycle's terminal event and BasicSafety.
  const safety = new BasicSafety(() => [SECRET])
  const reporter = new SseProgressReporter(parentId, lifecycle, safety)
  progressReporterRegistry.set(parentId, reporter)
  registeredReporters.push(parentId)
  const events: ProgressEvent[] = []
  reporter.subscribe(event => events.push(event))
  const traces = vi.spyOn(agent as unknown as { enqueueTaskTrace: () => void }, 'enqueueTaskTrace')
  const agentEmit = vi.spyOn(agent, 'emit')
  const coreEmit = vi.spyOn(agent.getCoreEvents(), 'emit')
  return {
    agent,
    lifecycle,
    queue,
    parent,
    parentId,
    safety,
    reporter,
    /** Every event the parent's reporter published, in order. */
    events,
    broker: agent.getHelperApprovalBroker(),
    map: () => internals.approvalMap,
    traces,
    /** The source event id of every governed trace the state machine enqueued. */
    traceIds: () => traces.mock.calls.map(call => String((call as unknown[])[2])),
    agentEmit,
    coreEmit,
    /** Every approval event on the agent emitter and on the core events. */
    approvalEvents: () =>
      [
        ...agentEmit.mock.calls.map(call => String(call[0])),
        ...coreEmit.mock.calls.map(call => String(call[0].type)),
      ].filter(type => type.startsWith('tool:approval') || type.startsWith('approval')),
    baseline: vi.getTimerCount(),
  }
}

type Harness = ReturnType<typeof harness>

/** A connector call in `manual`: an ordinary card, which may store a grant. */
function approval(requestId: string, toolName = 'jira__create_issue'): PendingApproval {
  return {
    request_id: requestId,
    tool_name: toolName,
    tool_kind: 'mcp_server_tool',
    tool_source_ref: 'jira',
    parameters: { summary: 'Quarterly report' },
    description: 'Create a Jira issue',
    tool_call_id: `call-${requestId}`,
    context_snapshot: [],
    authorization_scope: 'turn_tools',
  }
}

/**
 * A shell call in `auto` that the classifier escalated: an exact card with the
 * shell grant buttons, built as the gate builds it (toolCallPolicy.ts
 * `shellCardDescriptor`).
 */
function shellApproval(requestId: string, command: string): PendingApproval {
  const parameters = { command }
  return {
    request_id: requestId,
    tool_name: 'shell_exec',
    tool_kind: 'internal_tool',
    parameters,
    description: 'Tool "shell_exec" requires approval before execution',
    tool_call_id: `call-${requestId}`,
    context_snapshot: [],
    authorization_scope: 'exact_invocation',
    shellCard: shellCardDescriptor(parameters, { truncated: false, redacted: false }),
  }
}

/**
 * The parent's own card for the same call on a Desktop (rpc) turn, published
 * as the executor publishes it (taskExecutor.ts, the `suspended` case of the
 * approval result, with the rpc display-name override) on a reporter with the
 * same redaction.
 */
function parentCard(h: Harness, pending: PendingApproval): SuspendedEvent {
  const reporter = new SseProgressReporter(h.parentId, undefined, h.safety)
  const wire = pendingApprovalWireFields(pending)
  const displayName =
    pendingApprovalDisplayNameOverride(pending) ?? getDisplayName(pending.tool_name)
  const published = reporter.emitSuspended(displayName, pending.request_id, {
    reason: pending.reason ?? 'approval_required',
    mcpServerName: pending.mcpServerName,
    alwaysApproveAllowed: wire.alwaysApproveAllowed,
    shellCard: wire.shellCard,
    toolName: pending.tool_name,
    parameters: pending.parameters,
  })
  if (!published) throw new Error('the parent card was not published')
  return published
}

interface AskOptions {
  signal?: AbortSignal
  recheck?: () => HelperRecheck
  onSettled?: (outcome: HelperCardOutcome) => void | Promise<void>
  order?: string[]
  broker?: HelperApprovalBroker
  approval?: PendingApproval
}

function ask(h: Harness, name: string, options: AskOptions = {}) {
  const order = options.order
  const req: HelperCardRequest = {
    parentTaskId: h.parentId,
    helperKey: `1-${name}`,
    label: name,
    approval: options.approval ?? approval(`req-${name}`),
    recheck: vi.fn(() => {
      order?.push(`${name}.recheck`)
      return options.recheck ? options.recheck() : { kind: 'card' as const }
    }),
    onQueued: vi.fn(() => {
      order?.push(`${name}.queued`)
    }),
    onVisible: vi.fn(() => {
      order?.push(`${name}.visible`)
    }),
    onSettled: vi.fn((outcome: HelperCardOutcome) => {
      order?.push(`${name}.settled`)
      return options.onSettled?.(outcome)
    }),
    signal: options.signal ?? new AbortController().signal,
  }
  const outcome = (options.broker ?? h.broker).request(req)
  return { req, requestId: req.approval.request_id, outcome }
}

type Card = ReturnType<typeof ask>

function allow(
  h: Harness,
  requestId: string,
  userId = OWNER,
  channel: { channelType?: string; channelId?: string } = RPC,
  alwaysApprove = false,
  shellAction?: 'once' | 'command' | 'shell'
) {
  return h.agent.handleApproval(
    userId,
    requestId,
    alwaysApprove,
    channel.channelType,
    channel.channelId,
    shellAction
  )
}

function deny(
  h: Harness,
  requestId: string,
  userId = OWNER,
  channel: { channelType?: string; channelId?: string } = RPC
) {
  return h.agent.handleDenial(userId, requestId, channel.channelType, channel.channelId)
}

function notPending(requestId: string) {
  return {
    success: false,
    error: `No pending approval for request ${requestId}`,
    code: 'approval_not_pending',
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  for (const taskId of registeredReporters.splice(0)) progressReporterRegistry.delete(taskId)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** The `suspended` events the parent's reporter published, as their data. */
function suspendedEvents(h: Harness): SuspendedEvent[] {
  return h.events.flatMap(event => (event.type === 'suspended' ? [event.data] : []))
}

/** The types of the events the parent's reporter published from `from` on. */
function eventTypesFrom(h: Harness, from: number): string[] {
  return h.events
    .slice(from)
    .map(event => (event.type === 'suspended' ? `suspended:${event.data.displayName}` : event.type))
}

describe('deciding a helper card', () => {
  it("the owner's allow settles allow once, and a second allow is not pending", async () => {
    const h = harness()
    const a = ask(h, 'a')
    expect(h.map().get(a.requestId)).toMatchObject({ kind: 'helper', taskId: PARENT })

    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(await a.outcome).toEqual({ kind: 'allow', userId: OWNER })
    expect(await allow(h, a.requestId)).toEqual(notPending(a.requestId))

    expect(a.req.onSettled).toHaveBeenCalledTimes(1)
    expect(h.map().size).toBe(0)
    expect(vi.getTimerCount()).toBe(h.baseline)
    // The parent keeps processing: it is neither resumed nor denied.
    expect(h.parent.resumeAfterApproval).not.toHaveBeenCalled()
    expect(h.parent.deny).not.toHaveBeenCalled()
    expect((h.agent as unknown as Internals).activeExecutors.get(PARENT)).toBe(h.parent)
  })

  it("the owner's deny settles deny, and the parent is not denied", async () => {
    const h = harness()
    const a = ask(h, 'a')
    expect(await deny(h, a.requestId)).toEqual({ success: true })
    expect(await a.outcome).toEqual({ kind: 'deny', userId: OWNER })
    expect(await deny(h, a.requestId)).toEqual(notPending(a.requestId))
    expect(h.parent.deny).not.toHaveBeenCalled()
    expect(h.parent.resumeAfterApproval).not.toHaveBeenCalled()
    expect(h.map().size).toBe(0)
    expect(vi.getTimerCount()).toBe(h.baseline)
  })

  it.each([
    ['alwaysApprove', true, undefined],
    ['a command grant', false, 'command' as const],
    ['a whole-shell grant with alwaysApprove', true, 'shell' as const],
  ])('an allow that carries %s still settles plain allow', async (_name, always, shell) => {
    const h = harness()
    const a = ask(h, 'a')
    expect(await allow(h, a.requestId, OWNER, RPC, always, shell)).toEqual({ success: true })
    expect(await a.outcome).toEqual({ kind: 'allow', userId: OWNER })
    expect(h.parent.resumeAfterApproval).not.toHaveBeenCalled()
  })
})

describe('the binding of a helper card', () => {
  it("another user's decision is rejected and the card stays open; the owner's allow then settles", async () => {
    const h = harness()
    const a = ask(h, 'a')
    const entry = h.map().get(a.requestId)!
    const timerId = entry.timerId
    expect(timerId).toBeDefined()

    const mismatch = {
      success: false,
      error: 'Approval decision does not match the originating user',
    }
    expect(await allow(h, a.requestId, 'someone-else')).toEqual(mismatch)
    expect(await deny(h, a.requestId, 'someone-else')).toEqual(mismatch)

    expect(h.map().get(a.requestId)).toBe(entry)
    expect(entry.timerId).toBe(timerId)
    expect(vi.getTimerCount()).toBe(h.baseline + 1)
    expect(a.req.onSettled).not.toHaveBeenCalled()

    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(await a.outcome).toEqual({ kind: 'allow', userId: OWNER })
  })

  it.each([
    [
      'a Slack channel',
      { channelType: 'slack', channelId: 'C-slack' },
      'Approval decision does not match the originating channel type',
    ],
    [
      'no channel',
      { channelType: undefined, channelId: undefined },
      'Approval decision does not match the originating channel type',
    ],
    [
      'rpc with no channel id',
      { channelType: 'rpc', channelId: undefined },
      'Approval decision does not match the originating channel',
    ],
  ])(
    'a decision that names %s is rejected and the card stays open',
    async (_name, channel, error) => {
      const h = harness()
      const a = ask(h, 'a')
      const entry = h.map().get(a.requestId)!

      expect(await allow(h, a.requestId, OWNER, channel)).toEqual({ success: false, error })
      expect(await deny(h, a.requestId, OWNER, channel)).toEqual({ success: false, error })

      expect(h.map().get(a.requestId)).toBe(entry)
      expect(vi.getTimerCount()).toBe(h.baseline + 1)
      expect(a.req.onSettled).not.toHaveBeenCalled()
      expect(await allow(h, a.requestId)).toEqual({ success: true })
    }
  )

  it.each([
    ['a Slack turn', { channelType: 'slack', channelId: 'C-slack' }, true],
    ['an rpc turn with no channel id', { channelId: undefined }, true],
    ['an rpc turn with no sender', { sender: undefined }, true],
    ['a turn with no channel type', { channelType: undefined }, true],
    ['a parent that is not active', {}, false],
  ])('%s settles withdrawn/binding with no entry', (_name, message, withParent) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const h = harness(message, withParent)
    const a = ask(h, 'a')

    // Settled before request returned.
    expect(a.req.onSettled).toHaveBeenCalledWith({ kind: 'withdrawn', cause: 'binding' })
    expect(a.req.recheck).not.toHaveBeenCalled()
    expect(a.req.onQueued).not.toHaveBeenCalled()
    expect(a.req.onVisible).not.toHaveBeenCalled()
    expect(h.map().size).toBe(0)
    expect(vi.getTimerCount()).toBe(h.baseline)
    expect(h.broker.parentTaskIds()).toEqual([])
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'helper_card_binding_missing', task_id: PARENT }),
      expect.any(String)
    )
    return expect(a.outcome).resolves.toEqual({ kind: 'withdrawn', cause: 'binding' })
  })
})

describe('helper card expiry (test 32)', () => {
  it('a card expires 10 minutes after it is shown, not after the approval timeout', async () => {
    const h = harness()
    const a = ask(h, 'a')

    vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS)
    vi.advanceTimersByTime(HELPER_CARD_EXPIRY_MS - APPROVAL_TIMEOUT_MS - 1)
    expect(h.map().get(a.requestId)).toMatchObject({ kind: 'helper' })
    expect(a.req.onSettled).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(await a.outcome).toEqual({ kind: 'expired' })
    expect(h.map().size).toBe(0)
    expect(vi.getTimerCount()).toBe(h.baseline)

    expect(await allow(h, a.requestId)).toEqual(notPending(a.requestId))
    expect(await deny(h, a.requestId)).toEqual(notPending(a.requestId))
    expect(a.req.onSettled).toHaveBeenCalledTimes(1)
    // The parent task is not completed, and nothing is recorded on it: the
    // only trace and the only approval event are the ones the card's showing
    // wrote, with no decision trace and no granted or denied event.
    expect((h.agent as unknown as Internals).activeExecutors.get(PARENT)).toBe(h.parent)
    expect(h.parent.deny).not.toHaveBeenCalled()
    expect(h.traceIds()).toEqual([`task:${PARENT}:approval:${a.requestId}:requested`])
    expect(h.approvalEvents()).toEqual(['tool:approval_needed'])
    // `llm_in_progress` follows the expiry and clears the Desktop card.
    expect(eventTypesFrom(h, 0)).toEqual(['suspended:Helper a: Jira', 'llm_in_progress'])
  })

  it("with two cards and the person away, the owner's allow on card 2 at 19:59 settles allow", async () => {
    const h = harness()
    const a = ask(h, 'a')
    const b = ask(h, 'b')

    vi.advanceTimersByTime(HELPER_CARD_EXPIRY_MS)
    expect(await a.outcome).toEqual({ kind: 'expired' })
    expect(b.req.onVisible).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(HELPER_CARD_EXPIRY_MS - 1_000)
    expect(await allow(h, b.requestId)).toEqual({ success: true })
    expect(await b.outcome).toEqual({ kind: 'allow', userId: OWNER })
  })

  it('with two cards and the person away, card 2 expires at 20:00', async () => {
    const h = harness()
    const a = ask(h, 'a')
    const b = ask(h, 'b')

    vi.advanceTimersByTime(2 * HELPER_CARD_EXPIRY_MS - 1)
    expect(await a.outcome).toEqual({ kind: 'expired' })
    expect(b.req.onSettled).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(await b.outcome).toEqual({ kind: 'expired' })
    expect(vi.getTimerCount()).toBe(h.baseline)
  })
})

describe('an allow at the exact moment of expiry (Review Focus 1)', () => {
  it('is not pending, the outcome is expired, nothing runs, and the cleared timer never fires', async () => {
    const h = harness()
    const run = vi.fn()
    const visibleAt = Date.now()
    const a = ask(h, 'a')
    void a.outcome.then(outcome => {
      if (outcome.kind === 'allow') run()
    })

    vi.setSystemTime(visibleAt + HELPER_CARD_EXPIRY_MS)
    expect(await allow(h, a.requestId)).toEqual({
      success: false,
      error: 'Approval request has expired',
      code: 'approval_not_pending',
    })
    expect(await a.outcome).toEqual({ kind: 'expired' })
    expect(run).not.toHaveBeenCalled()
    // The card's timer was cleared by the settle, not by firing.
    expect(vi.getTimerCount()).toBe(h.baseline)

    vi.runOnlyPendingTimers()
    expect(a.req.onSettled).toHaveBeenCalledTimes(1)
    expect(run).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(h.baseline)
  })

  it('advances the queue once: the next card is shown once, with only its own timer', async () => {
    const h = harness()
    const visibleAt = Date.now()
    const a = ask(h, 'a')
    const b = ask(h, 'b')

    vi.setSystemTime(visibleAt + HELPER_CARD_EXPIRY_MS)
    expect(await allow(h, a.requestId)).toMatchObject({ code: 'approval_not_pending' })
    expect(await a.outcome).toEqual({ kind: 'expired' })
    expect(b.req.recheck).toHaveBeenCalledTimes(1)
    expect(b.req.onVisible).toHaveBeenCalledTimes(1)
    expect([...h.map().keys()]).toEqual([b.requestId])
    expect(vi.getTimerCount()).toBe(h.baseline + 1)
  })
})

describe('deny effects before the queue advances', () => {
  it("on a deny, onSettled runs before the next card's re-check, which sees the denial", async () => {
    const h = harness()
    const order: string[] = []
    const denials = new Set<string>()
    const a = ask(h, 'a', {
      order,
      onSettled: outcome => {
        if (outcome.kind === 'deny') denials.add('jira_create_issue')
      },
    })
    const b = ask(h, 'b', {
      order,
      recheck: () =>
        denials.has('jira_create_issue')
          ? { kind: 'deny', text: 'The person already refused this call in this run.' }
          : { kind: 'card' },
    })

    expect(await deny(h, a.requestId)).toEqual({ success: true })
    expect(order).toEqual([
      'a.recheck',
      'a.visible',
      'b.queued',
      'a.settled',
      'b.recheck',
      'b.settled',
    ])
    expect(await b.outcome).toEqual({
      kind: 'recheck',
      result: 'deny',
      text: 'The person already refused this call in this run.',
    })
    expect(b.req.onVisible).not.toHaveBeenCalled()
    expect(h.map().size).toBe(0)
  })

  it('a deny whose save rejects returns denial_not_saved, as an ordinary deny does', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined)
    const h = harness()
    const a = ask(h, 'a', {
      onSettled: outcome =>
        outcome.kind === 'deny' ? Promise.reject(new Error('write failed')) : undefined,
    })

    expect(await deny(h, a.requestId)).toEqual({
      success: false,
      code: 'denial_not_saved',
      error: 'The tool call was cancelled, but the denial could not be saved.',
    })
    expect(await a.outcome).toEqual({ kind: 'deny', userId: OWNER })
    expect(h.map().size).toBe(0)
    expect(h.parent.deny).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'helper_card_save_failed', request_id: a.requestId }),
      expect.any(String)
    )
  })
})

describe('every removal settles (test 33)', () => {
  function openAndQueued(h: Harness, signal?: AbortSignal): [Card, Card] {
    const a = ask(h, 'a', { signal })
    const b = ask(h, 'b', { signal })
    // Witness: one card open, one queued with no entry and no timer.
    expect([...h.map().keys()]).toEqual([a.requestId])
    expect(b.req.onQueued).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(h.baseline + 1)
    return [a, b]
  }

  async function expectWithdrawn(
    h: Harness,
    [a, b]: [Card, Card],
    cause: 'cancel' | 'deadline',
    baseline = h.baseline
  ) {
    expect(await a.outcome).toEqual({ kind: 'withdrawn', cause })
    expect(await b.outcome).toEqual({ kind: 'withdrawn', cause })
    expect(a.req.onSettled).toHaveBeenCalledTimes(1)
    expect(b.req.onSettled).toHaveBeenCalledTimes(1)
    // The queued card was never shown and never re-checked.
    expect(b.req.recheck).not.toHaveBeenCalled()
    expect(b.req.onVisible).not.toHaveBeenCalled()
    expect(h.map().size).toBe(0)
    expect(vi.getTimerCount()).toBe(baseline)
    // Only the open card's showing wrote a trace and an approval event: no
    // decision trace, no granted or denied event, nothing for the queued card.
    expect(h.traceIds()).toEqual([`task:${PARENT}:approval:${a.requestId}:requested`])
    expect(h.approvalEvents()).toEqual(['tool:approval_needed'])
    // The queued card was never emitted. On the deadline the parent continues,
    // so `llm_in_progress` clears the card; a cancel's terminal event does.
    expect(suspendedEvents(h).map(event => event.requestId)).toEqual([a.requestId, a.requestId])
    expect(h.events.filter(event => event.type === 'llm_in_progress')).toHaveLength(
      cause === 'deadline' ? 1 : 0
    )
    expect(h.broker.parentTaskIds()).toEqual([])
    expect(await allow(h, a.requestId)).toEqual(notPending(a.requestId))
    expect(await allow(h, b.requestId)).toEqual(notPending(b.requestId))
  }

  it("aborting the requests' signal settles both withdrawn", async () => {
    const h = harness()
    const controller = new AbortController()
    const cards = openAndQueued(h, controller.signal)
    controller.abort()
    await expectWithdrawn(h, cards, 'cancel')
  })

  it("a queued card's own abort leaves the visible card open", async () => {
    const h = harness()
    const a = ask(h, 'a')
    const controller = new AbortController()
    const b = ask(h, 'b', { signal: controller.signal })
    controller.abort()
    expect(await b.outcome).toEqual({ kind: 'withdrawn', cause: 'cancel' })
    expect(h.map().get(a.requestId)).toMatchObject({ kind: 'helper' })
    expect(h.broker.waitingCount(PARENT)).toBe(0)
    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(b.req.onVisible).not.toHaveBeenCalled()
  })

  it('a cancel of the parent task withdraws both, before the parent is aborted', async () => {
    const h = harness()
    h.lifecycle.register(h.parent.sourceTask)
    h.lifecycle.transition(PARENT, 'processing', 'dispatched')
    const cards = openAndQueued(h)
    const settledBeforeAbort: number[] = []
    h.parent.abort.mockImplementation(() => {
      settledBeforeAbort.push(vi.mocked(cards[0].req.onSettled).mock.calls.length)
    })

    h.lifecycle.transition(PARENT, 'cancelled', 'user_requested')
    expect(h.parent.abort).toHaveBeenCalledTimes(1)
    expect(settledBeforeAbort).toEqual([1])
    await expectWithdrawn(h, cards, 'cancel')
  })

  it('stop() withdraws both through the shutdown drain', async () => {
    const h = harness()
    h.lifecycle.register(h.parent.sourceTask)
    h.lifecycle.transition(PARENT, 'processing', 'dispatched')
    const cards = openAndQueued(h)

    await h.agent.stop()
    // stop() leaves its 10-second grace race timer behind; a leaked card timer
    // (10 minutes) would still be counted after it.
    vi.advanceTimersByTime(10_000)
    await expectWithdrawn(h, cards, 'cancel')
  })

  it('stop() withdraws a turn that the drain does not reach', async () => {
    const h = harness()
    // No lifecycle record: the drain cancels nothing.
    const cards = openAndQueued(h)
    await h.agent.stop()
    vi.advanceTimersByTime(10_000)
    await expectWithdrawn(h, cards, 'cancel')
  })

  it.each(['cancel', 'deadline'] as const)('withdrawTurn(%s) withdraws both', async cause => {
    const h = harness()
    const cards = openAndQueued(h)
    h.broker.withdrawTurn(PARENT, cause)
    await expectWithdrawn(h, cards, cause)
  })

  describe('the cause of a signal withdrawal', () => {
    function spawnTool(h: Harness, cards: Card[]): Tool {
      return {
        name: () => 'spawn_agent',
        description: () => '',
        parametersSchema: () => ({}),
        requiresApproval: () => false,
        requiresSanitization: () => false,
        execute: async (_params, context) => {
          // Each helper's signal joins the spawn's signal with its own clock,
          // as the spawn tool builds it.
          const helperSignal = () =>
            AbortSignal.any([context!.signal!, new AbortController().signal])
          cards.push(ask(h, 'a', { signal: helperSignal() }))
          cards.push(ask(h, 'b', { signal: helperSignal() }))
          await Promise.all(cards.map(card => card.outcome))
          return { content: '', is_error: false, duration_ms: 0 }
        },
      }
    }

    it("is deadline for the spawn's execution timeout", async () => {
      const h = harness()
      const cards: Card[] = []
      const spawn = executeWithTimeout(spawnTool(h, cards), {}, { onOutput: () => {} }, 60_000)
      const settled = spawn.catch((err: unknown) => err)
      expect(vi.getTimerCount()).toBe(h.baseline + 2)

      vi.advanceTimersByTime(60_000)
      const reason = await settled
      expect(reason).toBeInstanceOf(ToolError)
      expect((reason as ToolError).code).toBe(ToolErrorCode.Timeout)
      expect(cards[0].req.signal.reason).toBe(reason)
      await expectWithdrawn(h, [cards[0], cards[1]], 'deadline')
    })

    it('is cancel for a parent abort', async () => {
      const h = harness()
      const cards: Card[] = []
      const parentAbort = new AbortController()
      const spawn = executeWithTimeout(
        spawnTool(h, cards),
        {},
        { onOutput: () => {} },
        60_000,
        parentAbort.signal
      )
      const settled = spawn.catch((err: unknown) => err)

      parentAbort.abort()
      expect(await settled).toBe(parentAbort.signal.reason)
      await expectWithdrawn(h, [cards[0], cards[1]], 'cancel')
    })

    it("is cancel for a helper clock's timeout and for another tool error", () => {
      const clock = createHelperClock(100)
      vi.advanceTimersByTime(100)
      expect(clock.signal.reason).toBeInstanceOf(DOMException)
      expect(withdrawalCause(clock.signal.reason)).toBe('cancel')
      expect(
        withdrawalCause(new ToolError('failed', 'spawn_agent', ToolErrorCode.ExecutionFailed))
      ).toBe('cancel')
      expect(withdrawalCause(undefined)).toBe('cancel')
    })
  })
})

describe('the helper card queue', () => {
  it('cards reach the person one at a time, in the order the helpers asked', async () => {
    const h = harness()
    const order: string[] = []
    const cards = ['h3', 'h1', 'h4', 'h2'].map(name => ask(h, name, { order }))

    for (const card of cards) {
      expect([...h.map().keys()]).toEqual([card.requestId])
      expect(await allow(h, card.requestId)).toEqual({ success: true })
      expect(await card.outcome).toEqual({ kind: 'allow', userId: OWNER })
    }
    expect(order.filter(step => step.endsWith('.visible'))).toEqual([
      'h3.visible',
      'h1.visible',
      'h4.visible',
      'h2.visible',
    ])
    expect(h.map().size).toBe(0)
    expect(vi.getTimerCount()).toBe(h.baseline)
  })

  it('a card that arrives during a re-check queues behind it', async () => {
    const h = harness()
    const order: string[] = []
    let c: Card | undefined
    const a = ask(h, 'a', { order })
    const b = ask(h, 'b', {
      order,
      recheck: () => {
        c = ask(h, 'c', { order })
        return { kind: 'card' }
      },
    })

    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(order).toEqual([
      'a.recheck',
      'a.visible',
      'b.queued',
      'a.settled',
      'b.recheck',
      'c.queued',
      'b.visible',
    ])
    expect([...h.map().keys()]).toEqual([b.requestId])
    expect(h.broker.waitingCount(PARENT)).toBe(1)

    expect(await allow(h, b.requestId)).toEqual({ success: true })
    expect(c!.req.onVisible).toHaveBeenCalledTimes(1)
    expect([...h.map().keys()]).toEqual([c!.requestId])
  })

  it('a card requested from onSettled queues behind the cards already waiting', async () => {
    const h = harness()
    const order: string[] = []
    let c: Card | undefined
    const a = ask(h, 'a', {
      order,
      onSettled: outcome => {
        if (outcome.kind === 'deny') c = ask(h, 'c', { order })
      },
    })
    const b = ask(h, 'b', { order })

    expect(await deny(h, a.requestId)).toEqual({ success: true })
    expect(order).toEqual([
      'a.recheck',
      'a.visible',
      'b.queued',
      'a.settled',
      'c.queued',
      'b.recheck',
      'b.visible',
    ])
    expect([...h.map().keys()]).toEqual([b.requestId])

    expect(await allow(h, b.requestId)).toEqual({ success: true })
    expect(c!.req.onVisible).toHaveBeenCalledTimes(1)
    expect([...h.map().keys()]).toEqual([c!.requestId])
  })

  it.each([
    ['run', { kind: 'run' } as const, { kind: 'recheck', result: 'run' }],
    [
      'deny',
      { kind: 'deny', text: 'This call is no longer allowed.' } as const,
      { kind: 'recheck', result: 'deny', text: 'This call is no longer allowed.' },
    ],
  ])('a re-check of %s settles without a card', async (_name, check, expected) => {
    const h = harness()
    // At an empty front: settled before request returned.
    const a = ask(h, 'a', { recheck: () => check })
    expect(a.req.onSettled).toHaveBeenCalledWith(expected)
    expect(a.req.onVisible).not.toHaveBeenCalled()
    expect(a.req.onQueued).not.toHaveBeenCalled()
    expect(await a.outcome).toEqual(expected)

    // At the front after a wait: the queue moves on to the next card.
    const b = ask(h, 'b')
    const c = ask(h, 'c', { recheck: () => check })
    const d = ask(h, 'd')
    expect(await allow(h, b.requestId)).toEqual({ success: true })
    expect(await c.outcome).toEqual(expected)
    expect(c.req.onQueued).toHaveBeenCalledTimes(1)
    expect(c.req.onVisible).not.toHaveBeenCalled()
    expect([...h.map().keys()]).toEqual([d.requestId])
    expect(vi.getTimerCount()).toBe(h.baseline + 1)
  })

  it('a re-check that throws shows the card and logs a warning', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const h = harness()
    const a = ask(h, 'a', {
      recheck: () => {
        throw new Error('decision lookup failed')
      },
    })
    expect(a.req.onVisible).toHaveBeenCalledTimes(1)
    expect(h.map().get(a.requestId)).toMatchObject({ kind: 'helper', taskId: PARENT })
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'helper_card_recheck_failed', request_id: a.requestId }),
      expect.any(String)
    )
    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(await a.outcome).toEqual({ kind: 'allow', userId: OWNER })
  })

  it('onQueued fires only for a card that waits behind another', async () => {
    const h = harness()
    const a = ask(h, 'a')
    const b = ask(h, 'b')
    // Before request returned.
    expect(a.req.onVisible).toHaveBeenCalledTimes(1)
    expect(a.req.onQueued).not.toHaveBeenCalled()
    expect(b.req.onQueued).toHaveBeenCalledTimes(1)
    expect(b.req.onVisible).not.toHaveBeenCalled()
    expect(h.broker.waitingCount(PARENT)).toBe(1)

    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(b.req.onVisible).toHaveBeenCalledTimes(1)
    expect(b.req.onQueued).toHaveBeenCalledTimes(1)
    expect(h.broker.waitingCount(PARENT)).toBe(0)
  })

  it("a decision that carries a queued card's request id is not pending", async () => {
    const h = harness()
    const a = ask(h, 'a')
    const b = ask(h, 'b')

    expect(await allow(h, b.requestId)).toEqual(notPending(b.requestId))
    expect(await deny(h, b.requestId)).toEqual(notPending(b.requestId))
    expect(b.req.onSettled).not.toHaveBeenCalled()
    expect([...h.map().keys()]).toEqual([a.requestId])

    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(await allow(h, b.requestId)).toEqual({ success: true })
    expect(await b.outcome).toEqual({ kind: 'allow', userId: OWNER })
  })
})

describe('showing a helper card (test 30)', () => {
  it("a manual connector card carries the parent card's reason and preview, the helper's name, and no Always or shellCard", () => {
    const h = harness()
    const pending = approval(randomUUID())
    ask(h, 'jira', { approval: pending })

    // The parent's own card for the same call offers "Always approve".
    const parent = parentCard(h, pending)
    expect(parent.alwaysApproveAllowed).toBeUndefined()

    const [helper] = suspendedEvents(h)
    expect(helper).toEqual({
      taskId: PARENT,
      requestId: pending.request_id,
      displayName: 'Helper jira: Jira',
      reason: parent.reason,
      alwaysApproveAllowed: false,
    })
    expect(helper.inputPreview).toEqual(parent.inputPreview)
    expect(helper).not.toHaveProperty('shellCard')
  })

  it("an auto shell card: the parent's card has shellCard and the helper's does not", () => {
    const h = harness()
    const pending = shellApproval(randomUUID(), 'npm run build')
    ask(h, 'ops', { approval: pending })

    const parent = parentCard(h, pending)
    expect(parent.shellCard).toEqual({ channelCommandOffered: true, desktopCommandOffered: true })
    expect(parent.inputPreview).toEqual({ text: 'npm run build', truncated: false })

    const [helper] = suspendedEvents(h)
    expect(helper).toEqual({
      taskId: PARENT,
      requestId: pending.request_id,
      displayName: 'Helper ops: Shell',
      reason: parent.reason,
      alwaysApproveAllowed: false,
      inputPreview: parent.inputPreview,
    })
    expect(helper).not.toHaveProperty('shellCard')
    // The payload the session views read has none either.
    expect(h.agent.openHelperCardForSession(SESSION_KEY)).not.toHaveProperty('shellCard')
  })

  it("a verified internal tool's card shows the parent card's name override, Evenfire", () => {
    const h = harness()
    // The batch sets the override on a verified internal tool's approval
    // (toolUseLoopToolBatch.ts); it is a non-enumerable property of this very
    // object, which the helper hands to the broker as it is.
    const pending = approval(randomUUID(), 'clerum__document_read')
    pending.tool_kind = 'internal_tool'
    setPendingApprovalDisplayNameOverride(pending, 'Evenfire')
    const a = ask(h, 'docs', { approval: pending })
    ask(h, 'b')

    const parent = parentCard(h, pending)
    expect(parent.displayName).toBe('Evenfire')
    expect(getDisplayName(pending.tool_name)).toBe('Clerum')
    expect(suspendedEvents(h).map(event => [event.requestId, event.displayName])).toEqual([
      [a.requestId, 'Helper docs: Evenfire'],
      [a.requestId, 'Helper docs: Evenfire (1 more waiting)'],
    ])
    expect(h.agent.openHelperCardForSession(SESSION_KEY)?.displayName).toBe(
      'Helper docs: Evenfire (1 more waiting)'
    )
  })

  it('publishes approval.requested through the activity wiring, with the parent task id', () => {
    const h = harness()
    const publish = vi.fn()
    wireActivityEvents(h.agent, h.queue, publish)
    ask(h, 'jira')

    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'approval.requested',
        meta: { taskId: PARENT, toolName: 'jira__create_issue' },
      })
    )
  })

  it('the five steps run in order, and the session move comes last', () => {
    const h = harness()
    const order: string[] = []
    h.reporter.subscribe(event => {
      if (event.type === 'suspended') order.push('suspended')
    })
    h.agent.getCoreEvents().on('tool:approval_needed', () => order.push('approval_needed'))
    wireTracing(h, {
      enqueue: event => order.push(`trace:${(event.payload as { status: string }).status}`),
      capture: () => order.push('prompt'),
    })
    h.agent.setSessionProcessor({
      moveRunningToSuspended: () => {
        order.push('move')
        return true
      },
    } as unknown as SessionProcessor)

    ask(h, 'a', { order })
    expect(order).toEqual([
      'a.recheck',
      'suspended',
      'approval_needed',
      'trace:requested',
      'prompt',
      'a.visible',
      'move',
    ])
  })
})

/** A governed run reporter and a prompt-history client on a traced parent run. */
function wireTracing(
  h: Harness,
  sinks: {
    enqueue?: (event: GovernedRunEvent) => void
    capture?: (input: unknown, protectedValues: readonly string[]) => void
  } = {}
) {
  const enqueue = vi.fn((event: GovernedRunEvent) => sinks.enqueue?.(event))
  const capture = vi.fn(async (input: unknown, protectedValues: readonly string[] = []) => {
    sinks.capture?.(input, protectedValues)
    return 'captured' as const
  })
  h.agent.setUsageReporter({ enqueue: vi.fn() } as never, {
    host_ref: HOST_REF,
    context_ref: null,
    llm_secret_name: null,
  })
  h.agent.setGovernedRunReporter({ enqueue } as never)
  h.agent.setApprovalPromptHistoryClient({ capture } as never)
  h.agent.setSecretEntriesProvider(() => [SECRET])
  h.parent.sourceTask.traceContext = {
    version: 1,
    runId: '11111111-1111-4111-8111-111111111111',
    sessionId: 'session-traced',
    origin: 'direct_chat',
    correlationRefs: [],
  }
  return { enqueue, capture }
}

describe('the governed trace of a helper card', () => {
  it.each([
    ['allow', 'approved', 'tool:approval_granted'],
    ['deny', 'denied', 'tool:approval_denied'],
  ] as const)(
    'the requested and %s traces pass control-api, carry the request id, and the event names the parent',
    async (decision, status, eventType) => {
      const h = harness()
      const { enqueue, capture } = wireTracing(h)
      const requestId = randomUUID()
      ask(h, 'jira', { approval: approval(requestId) })

      expect(enqueue).toHaveBeenCalledTimes(1)
      const requested = enqueue.mock.calls[0][0]
      expect(requested).toMatchObject({
        eventType: 'approval',
        sourceEventId: `task:${PARENT}:approval:${requestId}:requested`,
        approvalRequestId: requestId,
        hostRef: HOST_REF,
        runId: '11111111-1111-4111-8111-111111111111',
        payload: {
          status: 'requested',
          tool_name: 'jira__create_issue',
          tool_kind: 'mcp_server_tool',
          tool_source_ref: 'jira',
        },
      })
      expect(requested.sourceEventId).toMatch(CONTROL_API_TASK_EVENT_SOURCE)
      expect(controlApiDirectApprovalStatus(requested)).toBe('requested')
      expect(capture).toHaveBeenCalledWith(
        {
          approvalRequestId: requestId,
          runId: '11111111-1111-4111-8111-111111111111',
          hostRef: HOST_REF,
          sessionId: 'session-traced',
          origin: 'direct_chat',
          prompt: 'Create a Jira issue',
        },
        [SECRET.value]
      )

      const decide = decision === 'allow' ? allow : deny
      expect(await decide(h, requestId)).toEqual({ success: true })
      expect(enqueue).toHaveBeenCalledTimes(2)
      const decided = enqueue.mock.calls[1][0]
      expect(decided).toMatchObject({
        sourceEventId: `task:${PARENT}:approval:${requestId}:${status}`,
        approvalRequestId: requestId,
        payload: { status, tool_name: 'jira__create_issue' },
      })
      expect(decided.sourceEventId).toMatch(CONTROL_API_TASK_EVENT_SOURCE)
      expect(controlApiDirectApprovalStatus(decided)).toBe(status)
      // The decision reaches the agent emitter and the core events once each.
      const announced = h.agentEmit.mock.calls.filter(call => call[0] === eventType)
      expect(announced).toHaveLength(1)
      expect((announced[0][1] as { data: unknown }).data).toEqual({ taskId: PARENT, requestId })
      expect(h.coreEmit.mock.calls.filter(call => call[0].type === eventType)).toHaveLength(1)
    }
  )
})

describe('a helper card touches none of the parent card records', () => {
  it('no tool:approval_needed on the agent emitter, no task-result entry, and no parent pending_approval', () => {
    const h0 = harness()
    // The real async message handler stores a task-result entry when the
    // agent emitter announces an approval for its task.
    const results = new ResultStore<PendingTaskEntry>(60_000, entry => entry.storedAt)
    const handler = new IncomingMessageHandler(
      {
        content: 'research these companies',
        sender: OWNER,
        channelType: 'rpc',
        channelId: HOST_REF,
        messageId: 'msg-async',
        timestamp: new Date().toISOString(),
        hostRef: HOST_REF,
      },
      {
        messageQueue: h0.queue,
        agent: h0.agent,
        pendingTaskResults: results,
        getModel: () => 'model-fixture',
        sanitizeAttachments: attachments => attachments,
        taskLifecycle: h0.lifecycle,
      }
    )
    const { taskId } = handler.executeAsync()
    expect(taskId).toBeDefined()
    const internals = h0.agent as unknown as Internals
    internals.activeExecutors.delete(PARENT)
    const parent = stubParent({}, taskId!)
    internals.activeExecutors.set(taskId!, parent)
    const reporter = new SseProgressReporter(taskId!, h0.lifecycle, h0.safety)
    progressReporterRegistry.set(taskId!, reporter)
    registeredReporters.push(taskId!)
    const h = { ...h0, parent, parentId: taskId! }

    const a = ask(h, 'a')
    expect(h.map().get(a.requestId)).toMatchObject({ kind: 'helper', taskId })
    expect(h.agentEmit.mock.calls.map(call => call[0])).not.toContain('tool:approval_needed')
    expect(results.get(taskId!)).toBeUndefined()
    expect(parent.pendingApproval).toBeUndefined()

    // Positive control: the handler's listener is live for an ordinary card.
    h.agent.emit('tool:approval_needed', {
      type: 'tool:approval_needed',
      data: { taskId, requestId: 'req-ordinary', userId: OWNER, notification: 'n' },
      timestamp: new Date(),
    })
    expect(results.get(taskId!)).toMatchObject({ status: 'waiting_approval' })
  })
})

describe('emitting the card again (test 35)', () => {
  it('a second card emits the visible card again with "(1 more waiting)", and a queued card that leaves emits it without', async () => {
    const h = harness()
    const a = ask(h, 'a')
    const b = ask(h, 'b')
    expect(suspendedEvents(h).map(event => [event.requestId, event.displayName])).toEqual([
      [a.requestId, 'Helper a: Jira'],
      [a.requestId, 'Helper a: Jira (1 more waiting)'],
    ])
    expect(h.agent.openHelperCardForSession(SESSION_KEY)?.displayName).toBe(
      'Helper a: Jira (1 more waiting)'
    )
    expect(b.req.onVisible).not.toHaveBeenCalled()

    const controller = new AbortController()
    const c = ask(h, 'c', { signal: controller.signal })
    controller.abort()
    expect(await c.outcome).toEqual({ kind: 'withdrawn', cause: 'cancel' })
    expect(suspendedEvents(h).map(event => event.displayName)).toEqual([
      'Helper a: Jira',
      'Helper a: Jira (1 more waiting)',
      'Helper a: Jira (2 more waiting)',
      'Helper a: Jira (1 more waiting)',
    ])

    // After the decision, the next card appears with no count behind it.
    const from = h.events.length
    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(eventTypesFrom(h, from)).toEqual(['llm_in_progress', 'suspended:Helper b: Jira'])
    expect(suspendedEvents(h).at(-1)?.requestId).toBe(b.requestId)
  })
})

describe('the Desktop reconnects while a helper card is visible (Review Focus 3)', () => {
  it('a subscriber that joins while the card is visible receives it, with the current count', () => {
    const h = harness()
    const a = ask(h, 'a')
    ask(h, 'b')
    const late: ProgressEvent[] = []
    h.reporter.subscribe(event => late.push(event))
    expect(late).toEqual([
      {
        type: 'suspended',
        data: {
          taskId: PARENT,
          requestId: a.requestId,
          displayName: 'Helper a: Jira (1 more waiting)',
          reason: 'approval_required',
          alwaysApproveAllowed: false,
        },
      },
    ])
  })

  it.each([
    ['an allow', allow],
    ['a deny', deny],
  ])(
    'after %s the next event is llm_in_progress, and a new subscriber gets no suspended',
    async (_name, decide) => {
      const h = harness()
      const a = ask(h, 'a')
      const from = h.events.length
      expect(await decide(h, a.requestId)).toEqual({ success: true })
      expect(h.events.slice(from)).toEqual([
        {
          type: 'llm_in_progress',
          data: { taskId: PARENT, iteration: 0, elapsedMs: 0 },
        },
      ])
      const late: ProgressEvent[] = []
      h.reporter.subscribe(event => late.push(event))
      expect(late).toEqual([])
      expect(h.agent.openHelperCardForSession(SESSION_KEY)).toBeUndefined()
    }
  )

  it('a count change that races the decision does not emit the decided card again', async () => {
    const h = harness()
    let c: Card | undefined
    // A sibling asks while the decided card settles: the waiting count changes
    // after the settle started.
    const a = ask(h, 'a', {
      onSettled: () => {
        c = ask(h, 'c')
      },
    })
    const from = h.events.length
    expect(await allow(h, a.requestId)).toEqual({ success: true })

    expect(eventTypesFrom(h, from)).toEqual(['llm_in_progress', 'suspended:Helper c: Jira'])
    expect(
      h.events
        .slice(from)
        .filter(event => event.type === 'suspended' && event.data.requestId === a.requestId)
    ).toEqual([])
    expect(h.agent.openHelperCardForSession(SESSION_KEY)?.requestId).toBe(c!.requestId)
    const late: ProgressEvent[] = []
    h.reporter.subscribe(event => late.push(event))
    expect(late.map(event => (event.data as SuspendedEvent).requestId)).toEqual([c!.requestId])
  })
})

describe('a secret in the carded call (Review Focus 4)', () => {
  it("is redacted in the card's inputPreview exactly as on the parent's card", () => {
    const h = harness()
    const pending = shellApproval(randomUUID(), `deploy --token ${SECRET.value} --env staging`)
    ask(h, 'ops', { approval: pending })

    const parent = parentCard(h, pending)
    expect(parent.inputPreview?.text).not.toContain(SECRET.value)
    expect(parent.inputPreview?.text).toContain('[REDACTED:DEPLOY_TOKEN]')

    const [helper] = suspendedEvents(h)
    expect(helper.inputPreview).toEqual(parent.inputPreview)
    expect(h.agent.openHelperCardForSession(SESSION_KEY)).toEqual({
      requestId: pending.request_id,
      displayName: 'Helper ops: Shell',
      reason: 'approval_required',
      alwaysApproveAllowed: false,
      inputPreview: parent.inputPreview,
    })
    expect(JSON.stringify(h.agent.openHelperCardForSession(SESSION_KEY))).not.toContain(
      SECRET.value
    )
  })
})

describe('/status lists an open helper card (test 38)', () => {
  it('getPendingApprovals lists the visible card, and the status projection shows only since', async () => {
    const h = harness()
    const visibleAt = new Date()
    const pending = shellApproval(randomUUID(), 'npm run build')
    const a = ask(h, 'ops', { approval: pending })
    const b = ask(h, 'b')

    expect(h.agent.getPendingApprovals()).toEqual([
      {
        requestId: a.requestId,
        userId: OWNER,
        toolName: 'shell_exec',
        parameters: { command: 'npm run build' },
        description: pending.description,
        since: visibleAt.toISOString(),
        alwaysApproveAllowed: false,
      },
    ])
    expect(pendingApprovalsForStatus(h.agent)).toEqual([{ since: visibleAt.toISOString() }])

    // Right after the decision, the next queued card.
    vi.advanceTimersByTime(5_000)
    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(h.agent.getPendingApprovals()).toEqual([
      expect.objectContaining({
        requestId: b.requestId,
        since: new Date(visibleAt.getTime() + 5_000).toISOString(),
      }),
    ])
    expect(await allow(h, b.requestId)).toEqual({ success: true })
    expect(h.agent.getPendingApprovals()).toEqual([])
  })
})

describe("the parent's session while a helper card is visible (Decision 16)", () => {
  function chatTask(id: string, channelId: string): Task {
    return stubParent({ channelId }, id).sourceTask
  }

  /** A real session processor running the parent's turn on `SESSION_KEY`. */
  function runningParent(h: Harness, maxConcurrent: number) {
    const started: string[] = []
    const runs = new Map<string, (suspended: boolean) => void>()
    const processor = new SessionProcessor({
      maxConcurrent,
      lifecycle: h.lifecycle,
      executor: task => {
        started.push(task.id)
        return new Promise<boolean>(resolve => runs.set(task.id, resolve))
      },
    })
    h.lifecycle.register(h.parent.sourceTask)
    processor.enqueue(SESSION_KEY, h.parent.sourceTask)
    expect(started).toEqual([PARENT])
    h.agent.setSessionProcessor(processor)
    const move = vi.spyOn(processor, 'moveRunningToSuspended')
    return { processor, started, runs, move }
  }

  it('the move runs once per visible card on a fresh turn, and frees a slot for another chat', async () => {
    const h = harness()
    const s = runningParent(h, 1)
    const other = chatTask('task-chat-b', 'chat-b')
    h.lifecycle.register(other)
    s.processor.enqueue('owner-1:rpc:agent:chat-b', other)
    expect(s.started).toEqual([PARENT])

    // The other chat starts inside the move; by then the card is complete.
    const seenByOther: unknown[] = []
    s.processor.on('task:started', ({ task }: { task: Task }) => {
      if (task.id === other.id) seenByOther.push(h.agent.openHelperCardForSession(SESSION_KEY))
    })
    const a = ask(h, 'a')
    const b = ask(h, 'b')
    expect(s.move).toHaveBeenCalledTimes(1)
    expect(s.move).toHaveBeenCalledWith(SESSION_KEY, PARENT)
    expect(s.move.mock.results[0].value).toBe(true)
    expect(s.started).toEqual([PARENT, other.id])
    expect(seenByOther).toEqual([
      expect.objectContaining({ requestId: a.requestId, displayName: 'Helper a: Jira' }),
    ])

    // The next visible card asks again; the session is already suspended.
    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(s.move).toHaveBeenCalledTimes(2)
    expect(s.move.mock.results[1].value).toBe(false)
    expect(await allow(h, b.requestId)).toEqual({ success: true })
    expect(s.move).toHaveBeenCalledTimes(2)
  })

  it('the move returns false on a turn resumed after an ordinary approval', async () => {
    const h = harness()
    const s = runningParent(h, 3)
    // The parent's own card suspended the session before this resumed run.
    s.runs.get(PARENT)!(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.processor.activeCount).toBe(0)

    ask(h, 'a')
    expect(s.move).toHaveBeenCalledTimes(1)
    expect(s.move.mock.results[0].value).toBe(false)
  })

  it('openHelperCardForSession returns the stored payload, and nothing for another session', () => {
    const h = harness()
    const pending = shellApproval(randomUUID(), 'npm run build')
    ask(h, 'ops', { approval: pending })
    const [published] = suspendedEvents(h)
    const { taskId: _taskId, ...payload } = published
    expect(h.agent.openHelperCardForSession(SESSION_KEY)).toEqual(payload)
    expect(h.agent.openHelperCardForSession('owner-1:rpc:agent:chat-other')).toBeUndefined()
  })

  it('a move that throws is logged, and the card stays visible and decidable', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined)
    const h = harness()
    h.agent.setSessionProcessor({
      moveRunningToSuspended: () => {
        throw new Error('dispatch listener failed')
      },
    } as unknown as SessionProcessor)
    const a = ask(h, 'a')

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'helper_card_signal_failed',
        step: 'session_move',
        request_id: a.requestId,
      }),
      expect.any(String)
    )
    expect(a.req.onVisible).toHaveBeenCalledTimes(1)
    expect(h.map().get(a.requestId)).toMatchObject({ kind: 'helper' })
    expect(h.agent.openHelperCardForSession(SESSION_KEY)?.requestId).toBe(a.requestId)
    expect(await allow(h, a.requestId)).toEqual({ success: true })
    expect(await a.outcome).toEqual({ kind: 'allow', userId: OWNER })
  })
})
