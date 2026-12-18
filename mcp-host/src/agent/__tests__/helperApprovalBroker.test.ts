/**
 * The helper-approval broker on a real AgentStateMachine: a per-parent-turn
 * FIFO queue with one visible card, decided through the ordinary approve and
 * deny handlers and their binding checks, with its own 10-minute expiry, and
 * withdrawn by a cancel, `stop()`, a parent abort or the spawn deadline.
 *
 * The parent is a stub executor in `processing`, as a parent is while its
 * spawn call runs. The Host's approval timeout is 1 minute, so a card that
 * used it instead of its own 10 minutes would expire early.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToolError, ToolErrorCode } from '../../core/errors'
import type { Tool } from '../../core/interfaces'
import { executeWithTimeout } from '../../core/orchestration/toolExecutionTimeout'
import type { PendingApproval } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { logger } from '../../logger'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { createHelperClock } from '../../subAgents/helperClock'
import { HELPER_CARD_EXPIRY_MS } from '../../subAgents/limits'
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

function stubParent(message: Record<string, unknown> = {}) {
  const sourceTask = {
    id: PARENT,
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
    sessionKey: `${OWNER}:rpc:agent:chat-1`,
    sourceTask,
    resumeAfterApproval: vi.fn(async () => {}),
    deny: vi.fn(async () => {}),
    abort: vi.fn(),
    waitForCompletion: vi.fn(async () => {}),
  }
}

function harness(message: Record<string, unknown> = {}, withParent = true) {
  const lifecycle = new TaskLifecycle()
  const queue = new MessageQueue()
  queue.setLifecycle(lifecycle)
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    approvalTimeout: APPROVAL_TIMEOUT_MS,
  })
  const internals = agent as unknown as Internals
  const parent = stubParent(message)
  if (withParent) internals.activeExecutors.set(PARENT, parent)
  const traces = vi.spyOn(agent as unknown as { enqueueTaskTrace: () => void }, 'enqueueTaskTrace')
  const agentEmit = vi.spyOn(agent, 'emit')
  const coreEmit = vi.spyOn(agent.getCoreEvents(), 'emit')
  return {
    agent,
    lifecycle,
    parent,
    broker: agent.getHelperApprovalBroker(),
    map: () => internals.approvalMap,
    traces,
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

function approval(requestId: string, toolName = 'jira_create_issue'): PendingApproval {
  return {
    request_id: requestId,
    tool_name: toolName,
    parameters: { summary: 'Quarterly report' },
    description: 'Create a Jira issue',
    tool_call_id: `call-${requestId}`,
    context_snapshot: [],
  }
}

interface AskOptions {
  signal?: AbortSignal
  recheck?: () => HelperRecheck
  onSettled?: (outcome: HelperCardOutcome) => void | Promise<void>
  order?: string[]
  broker?: HelperApprovalBroker
}

function ask(h: Harness, name: string, options: AskOptions = {}) {
  const order = options.order
  const req: HelperCardRequest = {
    parentTaskId: PARENT,
    helperKey: `1-${name}`,
    label: name,
    approval: approval(`req-${name}`),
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
  vi.useRealTimers()
  vi.restoreAllMocks()
})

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
    // The parent task is not completed, and nothing is recorded on it.
    expect((h.agent as unknown as Internals).activeExecutors.get(PARENT)).toBe(h.parent)
    expect(h.parent.deny).not.toHaveBeenCalled()
    expect(h.traces).not.toHaveBeenCalled()
    expect(h.approvalEvents()).toEqual([])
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
    expect(h.traces).not.toHaveBeenCalled()
    expect(h.approvalEvents()).toEqual([])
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
