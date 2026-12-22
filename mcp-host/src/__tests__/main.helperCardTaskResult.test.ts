/**
 * A client that only polls the task result of an `rpc` turn (an API client
 * through rpc-proxy, with no progress stream open) finds a helper sub-agent's
 * open card there: `waiting_approval` with the card's request id, built at
 * read time and never stored. A client that sends its message synchronously
 * (without `async=true`) gets the turn's first card, a helper's or the
 * agent's own, in the message's reply.
 *
 * The turn runs through main's own routes: the message route, the task-result
 * route and the approve and deny routes, over the stage 2 harness agent (real
 * state machine, executor, spawn tool, helper loops and helper-approval
 * broker; only the model and the MCP manager are fixtures). No test here
 * subscribes to the parent's progress reporter or opens its stream.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type * as http from 'node:http'
import {
  type SubAgentHarness,
  createSubAgentHarness,
  spawnCall,
} from '../agent/__tests__/helpers/subAgentHarness'
import type { SuspendedCardPayload } from '../agent/helperApprovalBroker'
import { config } from '../config'
import { LlmErrorCode } from '../core/errors'
import type { AgentEvent, ToolCall } from '../core/types'
import { logger } from '../logger'
import { mainRpcTestSeams } from '../main'
import { projectHelperCardTaskResultApproval } from '../messageHandler'
import { getDisplayName } from '../progress/intentExtraction'
import { ResultStore } from '../resultStore'
import type { RPCServer } from '../server'
import { resolveCanonicalSessionKey } from '../session/types'
import { withRpcProxyEdgeTestAuthentication } from './rpcProxyEdgeTestHeaders'

const OWNER = 'helper-card-poll-owner'
const OTHER_USER = 'helper-card-poll-other'
const HELPER_NAME = `Helper jira: ${getDisplayName('jira__create')}`
/** The synchronous message timeout these tests set, well above a card's arrival. */
const SYNC_TIMEOUT_MS = 2_000

interface Pod {
  baseUrl: string
  hostRef: string
  rpcServer: RPCServer
}

const saved = {
  serverPort: config.serverPort,
  enableApproval: config.enableApproval,
}
let harness: SubAgentHarness | undefined
let pod: Pod | undefined

beforeEach(() => {
  config.serverPort = 0
  config.enableApproval = true
})

afterEach(async () => {
  if (pod) await pod.rpcServer.stop()
  pod = undefined
  await harness?.dispose()
  harness = undefined
  mainRpcTestSeams.setAgent(null)
  mainRpcTestSeams.setMessageQueue(null)
  mainRpcTestSeams.setTaskLifecycle(null)
  mainRpcTestSeams.setSyncMessageTimeoutMs(undefined)
  config.serverPort = saved.serverPort
  config.enableApproval = saved.enableApproval
  vi.restoreAllMocks()
})

/** What rpc-proxy forwards for a signed-in user, with its edge assertion. */
function rpcProxyHeaders(hostRef: string, userId = OWNER): Record<string, string> {
  return withRpcProxyEdgeTestAuthentication({
    'content-type': 'application/json',
    'x-clerum-edge-caller': 'rpc-proxy',
    'x-clerum-edge-host-ref': hostRef,
    'x-clerum-edge-user-id': userId,
  })
}

/** A channel-reader caller that names the owner's rpc channel. */
function readerNamingRpc(hostRef: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-clerum-edge-caller': 'channel-reader',
    'x-clerum-edge-host-ref': hostRef,
    'x-clerum-edge-channel-type': 'rpc',
    'x-clerum-edge-channel-id': hostRef,
    'x-clerum-edge-sender': OWNER,
  }
}

/**
 * A Desktop-style turn with helper cards on. By default the chat runs in auto
 * and the parent spawns one helper whose connector call needs a card. With
 * `firstCard: 'parent'` the chat runs in manual and the parent makes the call
 * itself, so the turn's first card is the agent's own. The call's argument is
 * `argument`.
 */
async function startPod(
  argument: string,
  firstCard: 'helper' | 'parent' = 'helper'
): Promise<{ h: SubAgentHarness; p: Pod }> {
  const call: ToolCall = { id: 'card-jira', name: 'jira__create', arguments: { query: argument } }
  const mode = firstCard === 'helper' ? 'auto' : 'manual'
  harness = createSubAgentHarness({
    channelType: 'rpc',
    mode,
    ...(firstCard === 'parent' ? { ceiling: 'manual' as const } : {}),
    store: 'sqlite',
    subAgents: { enabled: true, helperTimeoutMs: 300_000, helperApprovalCards: true },
    mcpTools: [{ name: 'jira__create', server: 'jira' }],
    script:
      firstCard === 'helper'
        ? {
            parent: [
              spawnCall([{ task: 'HK-card file the issue', label: 'jira' }]),
              'parent after',
            ],
            helpers: { 'HK-card': [[call], 'card answer'] },
          }
        : { parent: [[call], 'parent after'], helpers: {} },
  })
  const h = harness
  mainRpcTestSeams.setAgent(h.agent)
  mainRpcTestSeams.setMessageQueue(h.queue)
  mainRpcTestSeams.setTaskLifecycle(h.lifecycle)
  const rpcServer = await mainRpcTestSeams.startRPCServer()
  const address = (rpcServer as unknown as { server: http.Server }).server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port')
  pod = { baseUrl: `http://127.0.0.1:${address.port}`, hostRef: config.hostName, rpcServer }
  // The owner's chat runs in the harness's mode, as the harness's own chats do.
  const sessionKey = resolveCanonicalSessionKey({
    sender: OWNER,
    channelType: 'rpc',
    channelId: pod.hostRef,
  })
  const conversation = await h.agent.getConversationManager().getOrCreate(sessionKey, {
    userId: OWNER,
    channelType: 'rpc',
    approvalMode: mode,
  })
  conversation.last_effective_approval_mode = mode
  return { h, p: pod }
}

function messageBody(p: Pod): string {
  return JSON.stringify({
    content: 'please look into it',
    channelType: 'rpc',
    channelId: p.hostRef,
    sender: OWNER,
    hostRef: p.hostRef,
    timestamp: new Date().toISOString(),
    messageId: `helper-card-poll-${randomUUID()}`,
  })
}

/**
 * Sends the turn through main's message route, as rpc-proxy forwards an async
 * message, then runs it as the session processor would. Nothing subscribes
 * to the turn's progress.
 */
async function sendTurn(
  h: SubAgentHarness,
  p: Pod
): Promise<{ taskId: string; settled: Promise<unknown> }> {
  const res = await fetch(`${p.baseUrl}/v1/runtime/messages?async=true`, {
    method: 'POST',
    headers: rpcProxyHeaders(p.hostRef),
    body: messageBody(p),
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { success: boolean; taskId?: string }
  expect(body.success).toBe(true)
  const taskId = body.taskId!
  const task = h.queue.dequeue()
  expect(task?.id).toBe(taskId)
  const settled = h.agent.executeTask(task!)
  // Every test awaits `settled`, which still rejects on a failure; this only
  // silences the unhandled report while the turn waits on its card.
  settled.catch(() => undefined)
  return { taskId, settled }
}

/**
 * Sends the turn through main's message route synchronously (no `async=true`),
 * as a client that waits for the reply does. The route answers only when the
 * message handler resolves, so the turn is run, as the session processor would
 * run it, while the request waits. With `run: false` the turn is taken off the
 * queue and never run.
 */
async function sendSyncTurn(
  h: SubAgentHarness,
  p: Pod,
  opts: { run?: boolean } = {}
): Promise<{
  taskId: string
  reply: Promise<{ status: number; body: Record<string, unknown> }>
  settled: Promise<unknown>
}> {
  const reply = fetch(`${p.baseUrl}/v1/runtime/messages`, {
    method: 'POST',
    headers: rpcProxyHeaders(p.hostRef),
    body: messageBody(p),
  }).then(async res => ({
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  }))
  const task = await vi.waitFor(
    () => {
      const queued = h.queue.dequeue()
      expect(queued).toBeTruthy()
      return queued!
    },
    { timeout: 3_000, interval: 5 }
  )
  if (opts.run === false) return { taskId: task.id, reply, settled: Promise.resolve() }
  const settled = h.agent.executeTask(task)
  // Every caller awaits `settled`, which still rejects on a failure.
  settled.catch(() => undefined)
  return { taskId: task.id, reply, settled }
}

async function readResult(
  p: Pod,
  taskId: string,
  headers: Record<string, string>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${p.baseUrl}/v1/runtime/tasks/${taskId}/result`, { headers })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/**
 * Polls the owner's task result until `check` passes, and returns that answer.
 * It gives up before the test's own timeout, so a poll that never passes
 * reports its last answer.
 */
function pollUntil(
  p: Pod,
  taskId: string,
  check: (body: Record<string, unknown>) => void
): Promise<{ status: number; body: Record<string, unknown> }> {
  return vi.waitFor(
    async () => {
      const answer = await readResult(p, taskId, rpcProxyHeaders(p.hostRef))
      expect(answer.status).toBe(200)
      check(answer.body)
      return answer
    },
    { timeout: 3_000, interval: 10 }
  )
}

const isWaiting = (body: Record<string, unknown>) =>
  expect(body).toMatchObject({
    status: 'waiting_approval',
    approval: { requestId: expect.any(String) },
  })

async function decide(
  p: Pod,
  action: 'approve' | 'deny',
  requestId: string
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${p.baseUrl}/v1/runtime/approvals/${action}`, {
    method: 'POST',
    headers: rpcProxyHeaders(p.hostRef),
    body: JSON.stringify({ requestId }),
  })
  return { status: res.status, body: (await res.json()) as unknown }
}

function pendingApprovalRows(h: SubAgentHarness): unknown[] {
  return h.storeHandle!.worker.db.prepare('SELECT request_id FROM pending_approvals').all()
}

const AGENT_EVENTS = ['tool:approval_needed', 'tool:approval_granted', 'tool:approval_denied']
const QUEUE_EVENTS = ['task:completed', 'task:failed', 'task:cancelled']

/**
 * The listeners a synchronous message adds and must remove: on the agent
 * emitter and the queue, counted against the counts at this call, and on the
 * core event bus, which has no listener count, so the card handlers it was
 * given and the ones taken back are recorded from this call on.
 */
function trackListeners(h: SubAgentHarness) {
  const counts = () => ({
    agent: AGENT_EVENTS.map(type => h.agent.listenerCount(type)),
    queue: QUEUE_EVENTS.map(type => h.queue.listenerCount(type)),
  })
  const baseline = counts()
  const bus = h.agent.getCoreEvents()
  const on = vi.spyOn(bus, 'on')
  const off = vi.spyOn(bus, 'off')
  const cardHandlers = (spy: typeof on) =>
    spy.mock.calls.filter(([type]) => type === 'tool:approval_needed').map(([, handler]) => handler)
  return {
    baseline,
    counts,
    /** Core-bus card handlers added since this call. */
    busAdded: () => cardHandlers(on),
    /** Core-bus card handlers added since this call and still attached. */
    busLeft: () => {
      const removed = cardHandlers(off)
      return cardHandlers(on).filter(handler => !removed.includes(handler))
    },
  }
}

describe('task-result poll: a helper card for a client with no stream', () => {
  it('a poll-only client reads the open card as waiting_approval, approves it by its request id, and polls to completed; nothing is stored for the card', async () => {
    const argument = `raw-helper-argument-${randomUUID()}`
    const { h, p } = await startPod(argument)
    const resultWrites = vi.spyOn(ResultStore.prototype, 'set')
    const { taskId, settled } = await sendTurn(h, p)

    const waiting = await pollUntil(p, taskId, isWaiting)
    const open = h.agent.getHelperApprovalBroker().openCard(taskId)
    expect(open).toBeDefined()
    expect(waiting.body).toEqual({
      success: true,
      status: 'waiting_approval',
      approval: {
        taskId,
        requestId: open!.requestId,
        userId: OWNER,
        notification: `Approval needed: ${HELPER_NAME}.`,
        reason: 'approval_required',
        alwaysApproveAllowed: false,
        displayName: HELPER_NAME,
      },
      model: 'unknown',
    })
    // The helper's raw arguments never reach the poll.
    expect(JSON.stringify(waiting.body)).not.toContain(argument)
    // A second read answers the same: the card is projected on each read.
    expect((await readResult(p, taskId, rpcProxyHeaders(p.hostRef))).body).toEqual(waiting.body)

    // Nothing was stored for the card: no task-result entry, no
    // pending_approvals row, no pending approval on the parent's chat.
    expect(resultWrites.mock.calls.filter(([id]) => id === taskId)).toEqual([])
    expect(pendingApprovalRows(h)).toEqual([])
    const sessionKey = resolveCanonicalSessionKey({
      sender: OWNER,
      channelType: 'rpc',
      channelId: p.hostRef,
    })
    expect(h.agent.getConversationManager().getSessionByKey(sessionKey)?.pending_approval).toBe(
      undefined
    )
    expect(h.toolSpy('jira__create').count).toBe(0)

    const requestId = (waiting.body.approval as { requestId: string }).requestId
    expect(await decide(p, 'approve', requestId)).toEqual({
      status: 200,
      body: { success: true },
    })
    // Decided: the card is gone from the very next read.
    const next = await readResult(p, taskId, rpcProxyHeaders(p.hostRef))
    expect(next.body.status).not.toBe('waiting_approval')
    expect(JSON.stringify(next.body)).not.toContain(requestId)

    const done = await pollUntil(p, taskId, body => expect(body.status).toBe('completed'))
    expect(done.body).toMatchObject({
      success: true,
      status: 'completed',
      response: 'parent after',
    })
    await settled
    // The call ran once, in the helper, after the allow.
    expect(h.toolSpy('jira__create').count).toBe(1)
    expect(h.toolSpy('jira__create').calls[0]!.args).toEqual({ query: argument })
    expect(h.spawnResult().results[0]).toMatchObject({
      label: 'jira',
      status: 'completed',
      answer: 'card answer',
    })
    // The only result entry stored for the task is the final one.
    const stored = resultWrites.mock.calls.filter(([id]) => id === taskId)
    expect(stored.map(([, entry]) => (entry as { status: string }).status)).toEqual(['completed'])
  })

  it('a caller that may not read the task gets its refusal while the card is open, not the card', async () => {
    const { h, p } = await startPod('file it')
    const warn = vi.spyOn(logger, 'warn')
    const { taskId, settled } = await sendTurn(h, p)
    const waiting = await pollUntil(p, taskId, isWaiting)
    const requestId = (waiting.body.approval as { requestId: string }).requestId

    // A reader caller that names the owner's rpc channel.
    const reader = await readResult(p, taskId, readerNamingRpc(p.hostRef))
    expect(reader).toEqual({ status: 404, body: { error: 'Task not found' } })
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'runtime_reader_channel_refused', taskId }),
      'Host runtime event'
    )
    // Another signed-in user through rpc-proxy.
    const other = await readResult(p, taskId, rpcProxyHeaders(p.hostRef, OTHER_USER))
    expect(other).toEqual({ status: 404, body: { error: 'Task not found' } })
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'runtime_task_ownership_mismatch', taskId }),
      'Host runtime event'
    )
    // The owner still reads the card on the same route.
    const owner = await readResult(p, taskId, rpcProxyHeaders(p.hostRef))
    expect(owner.body).toMatchObject({ status: 'waiting_approval', approval: { requestId } })

    expect(await decide(p, 'deny', requestId)).toEqual({ status: 200, body: { success: true } })
    await pollUntil(p, taskId, body => expect(body.status).toBe('completed'))
    await settled
  })

  it.each(['deny', 'expire'] as const)(
    'after a %s the poll no longer returns the card and the turn completes',
    async outcome => {
      const { h, p } = await startPod('file it')
      const { taskId, settled } = await sendTurn(h, p)
      const waiting = await pollUntil(p, taskId, isWaiting)
      const requestId = (waiting.body.approval as { requestId: string }).requestId

      if (outcome === 'deny') {
        expect(await decide(p, 'deny', requestId)).toEqual({
          status: 200,
          body: { success: true },
        })
      } else {
        // The card's own expiry timer calls this.
        h.agent.getHelperApprovalBroker().expire(requestId)
      }

      const next = await readResult(p, taskId, rpcProxyHeaders(p.hostRef))
      expect(next.status).toBe(200)
      expect(next.body.status).not.toBe('waiting_approval')
      expect(JSON.stringify(next.body)).not.toContain(requestId)
      const done = await pollUntil(p, taskId, body => expect(body.status).toBe('completed'))
      expect(done.body).toMatchObject({ success: true, response: 'parent after' })
      await settled
      expect(h.toolSpy('jira__create').count).toBe(0)
      expect(h.spawnResult().results[0]!.denied).toHaveLength(1)
      expect(pendingApprovalRows(h)).toEqual([])
    }
  )
})

describe("synchronous message: the turn's first card is in the reply", () => {
  it('a helper card that is the first card returns at once, as the poll shows it; the client approves it by its request id and polls to completed; nothing is stored for the card', async () => {
    const argument = `raw-helper-argument-${randomUUID()}`
    const { h, p } = await startPod(argument)
    mainRpcTestSeams.setSyncMessageTimeoutMs(SYNC_TIMEOUT_MS)
    const listeners = trackListeners(h)
    const resultWrites = vi.spyOn(ResultStore.prototype, 'set')
    const sent = Date.now()
    const { taskId, reply, settled } = await sendSyncTurn(h, p)

    const answer = await reply
    const open = h.agent.getHelperApprovalBroker().openCard(taskId)
    expect(open).toBeDefined()
    expect(answer).toEqual({
      status: 200,
      body: {
        success: true,
        status: 'waiting_approval',
        approval: {
          taskId,
          requestId: open!.requestId,
          userId: OWNER,
          notification: `Approval needed: ${HELPER_NAME}.`,
          reason: 'approval_required',
          alwaysApproveAllowed: false,
          displayName: HELPER_NAME,
        },
        model: 'unknown',
      },
    })
    expect(Date.now() - sent).toBeLessThan(SYNC_TIMEOUT_MS)
    // The helper's raw arguments never reach the reply.
    expect(JSON.stringify(answer.body)).not.toContain(argument)
    // The reply is the poll's projection of the same card.
    expect((await readResult(p, taskId, rpcProxyHeaders(p.hostRef))).body).toEqual(answer.body)

    // Nothing was stored for the card: no task-result entry, no
    // pending_approvals row, no pending approval on the parent's chat.
    expect(resultWrites.mock.calls.filter(([id]) => id === taskId)).toEqual([])
    expect(pendingApprovalRows(h)).toEqual([])
    const sessionKey = resolveCanonicalSessionKey({
      sender: OWNER,
      channelType: 'rpc',
      channelId: p.hostRef,
    })
    expect(h.agent.getConversationManager().getSessionByKey(sessionKey)?.pending_approval).toBe(
      undefined
    )
    expect(h.toolSpy('jira__create').count).toBe(0)

    const requestId = (answer.body.approval as { requestId: string }).requestId
    expect(await decide(p, 'approve', requestId)).toEqual({
      status: 200,
      body: { success: true },
    })
    const done = await pollUntil(p, taskId, body => expect(body.status).toBe('completed'))
    expect(done.body).toMatchObject({
      success: true,
      status: 'completed',
      response: 'parent after',
    })
    await settled
    // The call ran once, in the helper, after the allow.
    expect(h.toolSpy('jira__create').count).toBe(1)
    expect(h.toolSpy('jira__create').calls[0]!.args).toEqual({ query: argument })
    expect(h.spawnResult().results[0]).toMatchObject({
      label: 'jira',
      status: 'completed',
      answer: 'card answer',
    })
    // The only result entry stored for the task is the final one.
    const stored = resultWrites.mock.calls.filter(([id]) => id === taskId)
    expect(stored.map(([, entry]) => (entry as { status: string }).status)).toEqual(['completed'])

    // The message listened for a helper card, and every listener it added is
    // gone once the turn completed.
    expect(listeners.busAdded()).toHaveLength(1)
    await vi.waitFor(() => {
      expect(listeners.busLeft()).toEqual([])
      expect(listeners.counts()).toEqual(listeners.baseline)
    })
  })

  it("the agent's own card that is the first card returns as before, and every listener the message added is gone once the turn completes", async () => {
    const argument = `raw-parent-argument-${randomUUID()}`
    const { h, p } = await startPod(argument, 'parent')
    mainRpcTestSeams.setSyncMessageTimeoutMs(SYNC_TIMEOUT_MS)
    // What the agent announced for its own card, as the sync reply copies it.
    const announced: Array<Record<string, unknown>> = []
    h.agent.on('tool:approval_needed', (event: AgentEvent) => announced.push(event.data))
    const listeners = trackListeners(h)
    const { taskId, reply, settled } = await sendSyncTurn(h, p)

    const answer = await reply
    await settled
    expect(announced).toHaveLength(1)
    expect(h.agent.getPendingApprovals().map(pending => pending.requestId)).toEqual([
      announced[0]!.requestId,
    ])
    expect(answer).toEqual({
      status: 200,
      body: {
        success: true,
        status: 'waiting_approval',
        approval: {
          taskId,
          requestId: announced[0]!.requestId,
          userId: OWNER,
          notification: announced[0]!.notification,
        },
        model: 'unknown',
      },
    })
    // No helper card is open, and the card fields a helper card adds are absent.
    expect(h.agent.getHelperApprovalBroker().openCard(taskId)).toBeUndefined()
    expect(answer.body.approval).not.toHaveProperty('displayName')

    const requestId = announced[0]!.requestId as string
    expect(await decide(p, 'approve', requestId)).toEqual({
      status: 200,
      body: { success: true },
    })
    const done = await pollUntil(p, taskId, body => expect(body.status).toBe('completed'))
    expect(done.body).toMatchObject({ success: true, response: 'parent after' })
    expect(h.toolSpy('jira__create').count).toBe(1)

    expect(listeners.busAdded()).toHaveLength(1)
    await vi.waitFor(() => {
      expect(listeners.busLeft()).toEqual([])
      expect(listeners.counts()).toEqual(listeners.baseline)
    })
  })

  it('a message that times out answers as before and removes every listener it added', async () => {
    const { h, p } = await startPod('file it')
    mainRpcTestSeams.setSyncMessageTimeoutMs(200)
    const listeners = trackListeners(h)
    // The turn is taken off the queue and never run, so no card ever comes.
    const { reply } = await sendSyncTurn(h, p, { run: false })

    expect(await reply).toEqual({
      status: 200,
      body: {
        success: false,
        error: {
          code: LlmErrorCode.ApiCallFailed,
          message: 'Task processing timeout',
          retryable: true,
          provider: 'unknown',
        },
      },
    })
    expect(listeners.busAdded()).toHaveLength(1)
    expect(listeners.busLeft()).toEqual([])
    expect(listeners.counts()).toEqual(listeners.baseline)
  })
})

describe('projectHelperCardTaskResultApproval', () => {
  it('redacts the display name and input preview again on read, and carries no shell card or connector', () => {
    // A value the redactor learned after the card was published.
    const card: SuspendedCardPayload = {
      requestId: 'req-shell',
      displayName: 'Helper ops-ROTATED: Shell',
      reason: 'approval_required',
      alwaysApproveAllowed: false,
      inputPreview: { text: 'npm run deploy ROTATED', truncated: false },
    }
    const redact = (text: string) => text.replaceAll('ROTATED', '[REDACTED]')

    expect(projectHelperCardTaskResultApproval('task-1', card, OWNER, redact)).toEqual({
      taskId: 'task-1',
      requestId: 'req-shell',
      userId: OWNER,
      notification: 'Approval needed: Helper ops-[REDACTED]: Shell.',
      reason: 'approval_required',
      alwaysApproveAllowed: false,
      displayName: 'Helper ops-[REDACTED]: Shell',
      inputPreview: { text: 'npm run deploy [REDACTED]', truncated: true },
    })
  })
})
