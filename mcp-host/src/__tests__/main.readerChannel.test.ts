/**
 * Task reads and approval decisions through the RPC server main wires. A
 * reader caller (any caller other than rpc-proxy) reads only tasks of its own
 * channel and decides only for its own channel, so it must name a non-empty
 * channel type other than rpc. A Desktop task has channel type rpc and is read
 * by its owner through rpc-proxy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as http from 'node:http'
import type { AgentStateMachine } from '../agent/stateMachine'
import { config } from '../config'
import { shellCardDescriptor } from '../core/approval/shellCard'
import { NoopSafety } from '../core/safety/__tests__/noopSafety'
import { FinishReason } from '../core/types'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { logger } from '../logger'
import { mainRpcTestSeams } from '../main'
import { SseProgressReporter, progressReporterRegistry } from '../progress/sseProgressReporter'
import { MessageQueue } from '../queue/messageQueue'
import type { RPCServer } from '../server'
import {
  READER_ROUTES,
  type ReaderCaller,
  type ReaderRouteKind,
} from '../server/__tests__/readerRoutes'
import { READER_CHANNEL_REQUIRED_ERROR } from '../server/readerChannel'
import { SessionProcessor } from '../session'
import { withRpcProxyEdgeTestAuthentication } from './rpcProxyEdgeTestHeaders'

const OWNER = 'reader-channel-owner'
const READER_CHAT = 'reader-chat-1'
const READER_SENDER = 'reader-sender-1'

type ReaderSource = { channelType?: string; channelId: string; sender: string }

interface Pod {
  baseUrl: string
  hostRef: string
  queue: MessageQueue
  lifecycle: TaskLifecycle
  agent: AgentStateMachine
  sessionProcessor: SessionProcessor
  rpcServer: RPCServer
}

const origServerPort = config.serverPort
const origEnableApproval = config.enableApproval
let pod: Pod | null = null
const manualReporters: SseProgressReporter[] = []

beforeEach(() => {
  config.serverPort = 0
  config.enableApproval = false
})

afterEach(async () => {
  for (const reporter of manualReporters.splice(0)) {
    progressReporterRegistry.delete(reporter.taskId)
    reporter.dispose()
  }
  if (pod) {
    await pod.rpcServer.stop()
    await pod.agent.stop()
    pod = null
  }
  mainRpcTestSeams.setAgent(null)
  mainRpcTestSeams.setMessageQueue(null)
  mainRpcTestSeams.setTaskLifecycle(null)
  config.serverPort = origServerPort
  config.enableApproval = origEnableApproval
  vi.restoreAllMocks()
})

/** main's own agent and RPC server, with a model that answers at once. */
async function startPod(): Promise<Pod> {
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const agent = mainRpcTestSeams.createAgent(queue, lifecycle)
  agent.setLLMProvider(
    {
      completeSingleTurn: vi.fn(),
      completeSingleTurnWithTools: vi.fn(async () => ({
        content: 'reader channel reply',
        tool_calls: null,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.Stop,
      })),
      getProviderType: () => 'openai' as const,
    } as never,
    'gpt-4o'
  )
  agent.setMcpManager({
    configuredConnectors: () => [],
    getAllTools: () => [],
    callTool: vi.fn(),
  } as never)
  const sessionProcessor = new SessionProcessor({
    maxConcurrent: 4,
    lifecycle,
    executor: task => agent.executeTask(task),
  })
  agent.setSessionProcessor(sessionProcessor)

  mainRpcTestSeams.setAgent(agent)
  mainRpcTestSeams.setMessageQueue(queue)
  mainRpcTestSeams.setTaskLifecycle(lifecycle)
  const rpcServer = await mainRpcTestSeams.startRPCServer()
  const address = (rpcServer as unknown as { server: http.Server }).server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port')
  pod = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    hostRef: config.hostName,
    queue,
    lifecycle,
    agent,
    sessionProcessor,
    rpcServer,
  }
  return pod
}

/** What rpc-proxy forwards for the Desktop owner, with its edge assertion. */
function ownerHeaders(hostRef: string): Record<string, string> {
  return withRpcProxyEdgeTestAuthentication({
    'content-type': 'application/json',
    'x-clerum-edge-caller': 'rpc-proxy',
    'x-clerum-edge-host-ref': hostRef,
    'x-clerum-edge-user-id': OWNER,
  })
}

function readerHeaders(
  caller: ReaderCaller,
  hostRef: string,
  source: ReaderSource
): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-clerum-edge-caller': caller,
    'x-clerum-edge-host-ref': hostRef,
    ...(source.channelType !== undefined
      ? { 'x-clerum-edge-channel-type': source.channelType }
      : {}),
    'x-clerum-edge-channel-id': source.channelId,
    'x-clerum-edge-sender': source.sender,
  }
}

async function submitAsync(
  p: Pod,
  headers: Record<string, string>,
  source: ReaderSource,
  messageId: string
): Promise<string> {
  const res = await fetch(`${p.baseUrl}/v1/runtime/messages?async=true`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      content: 'Summarise the day',
      ...source,
      hostRef: p.hostRef,
      timestamp: new Date().toISOString(),
      messageId,
    }),
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { success: boolean; taskId?: string }
  expect(body.success).toBe(true)
  expect(typeof body.taskId).toBe('string')
  return body.taskId!
}

/** The Desktop turn rpc-proxy forwards: channel type rpc, channel id = Host ref. */
async function submitRpcTask(p: Pod, messageId: string): Promise<string> {
  const taskId = await submitAsync(
    p,
    ownerHeaders(p.hostRef),
    { channelType: 'rpc', channelId: p.hostRef, sender: OWNER },
    messageId
  )
  // A reporter registered at once, so the stream answers without waiting.
  const reporter = new SseProgressReporter(taskId, p.lifecycle, NoopSafety)
  progressReporterRegistry.set(taskId, reporter)
  manualReporters.push(reporter)
  return taskId
}

/** Runs an admitted task to completion, so main stores its async result. */
async function runToCompletion(p: Pod, taskId: string): Promise<void> {
  const task = p.queue.getTask(taskId)
  expect(task).toBeDefined()
  p.sessionProcessor.enqueue(`reader-channel-session:${taskId}`, task!)
  await vi.waitFor(() => expect(p.lifecycle.getStatus(taskId)).toBe('completed'))
}

async function readResult(
  p: Pod,
  taskId: string,
  headers: Record<string, string>
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${p.baseUrl}/v1/runtime/tasks/${taskId}/result`, { headers })
  return { status: res.status, body: await res.json() }
}

/** Reads the progress stream until it opens or refuses, then hangs up. */
async function readStream(
  p: Pod,
  taskId: string,
  headers: Record<string, string>
): Promise<{ event: string; data: unknown }> {
  const controller = new AbortController()
  const res = await fetch(`${p.baseUrl}/v1/runtime/tasks/${taskId}/progress/stream`, {
    headers,
    signal: controller.signal,
  })
  expect(res.status).toBe(200)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) throw new Error(`stream ended before open or error: ${buffer}`)
      buffer += decoder.decode(value, { stream: true })
      const match = /event: (open|error)\ndata: (.*)\n\n/.exec(buffer)
      if (match) return { event: match[1]!, data: JSON.parse(match[2]!) as unknown }
    }
  } finally {
    controller.abort()
  }
}

describe('main task reads: reader callers name a non-rpc channel', () => {
  it('the rpc-proxy owner reads the result and the progress stream of an rpc-owned task', async () => {
    const p = await startPod()
    const taskId = await submitRpcTask(p, 'msg-owner-read')

    const result = await readResult(p, taskId, ownerHeaders(p.hostRef))
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ success: true, status: 'pending' })

    const stream = await readStream(p, taskId, ownerHeaders(p.hostRef))
    expect(stream.event).toBe('open')
  })

  it.each<ReaderCaller>(['channel-reader', 'workflow-approval-request-reader'])(
    '%s naming rpc, the Host ref and the owner cannot read that task',
    async caller => {
      const p = await startPod()
      const warn = vi.spyOn(logger, 'warn')
      const taskId = await submitRpcTask(p, `msg-rpc-read-${caller}`)
      const asOwnerChannel = readerHeaders(caller, p.hostRef, {
        channelType: 'rpc',
        channelId: p.hostRef,
        sender: OWNER,
      })

      const result = await readResult(p, taskId, asOwnerChannel)
      expect(result.status).toBe(404)
      expect(result.body).toEqual({ error: 'Task not found' })

      const stream = await readStream(p, taskId, asOwnerChannel)
      expect(stream).toEqual({ event: 'error', data: { message: 'task_not_found_or_expired' } })

      // The refusal ran for this caller on both routes.
      for (const route of ['task_result', 'task_progress_stream']) {
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'runtime_reader_channel_refused',
            route,
            taskId,
            caller,
            callerChannelType: 'rpc',
          }),
          'Host runtime event'
        )
      }
      // Witness: the task is readable, by its owner through rpc-proxy.
      const owner = await readResult(p, taskId, ownerHeaders(p.hostRef))
      expect(owner.status).toBe(200)
      expect(owner.body).toEqual({ success: true, status: 'pending' })
    }
  )

  it.each<ReaderCaller>(['channel-reader', 'workflow-approval-request-reader'])(
    '%s naming no channel cannot read a task submitted with no channel type',
    async caller => {
      const p = await startPod()
      const warn = vi.spyOn(logger, 'warn')
      const noChannel: ReaderSource = { channelId: READER_CHAT, sender: READER_SENDER }
      const slack: ReaderSource = { channelType: 'slack', ...noChannel }
      const unnamedTask = await submitAsync(
        p,
        readerHeaders(caller, p.hostRef, noChannel),
        noChannel,
        `msg-no-channel-${caller}`
      )
      const slackTask = await submitAsync(
        p,
        readerHeaders(caller, p.hostRef, slack),
        slack,
        `msg-slack-${caller}`
      )
      expect(p.lifecycle.get(unnamedTask)?.submittedChannelType).toBeNull()
      await runToCompletion(p, unnamedTask)
      await runToCompletion(p, slackTask)

      const result = await readResult(p, unnamedTask, readerHeaders(caller, p.hostRef, noChannel))
      expect(result.status).toBe(404)
      expect(result.body).toEqual({ error: 'Task not found' })

      const stream = await readStream(p, unnamedTask, readerHeaders(caller, p.hostRef, noChannel))
      expect(stream).toEqual({ event: 'error', data: { message: 'task_not_found_or_expired' } })

      for (const route of ['task_result', 'task_progress_stream']) {
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'runtime_reader_channel_refused',
            route,
            taskId: unnamedTask,
            caller,
            callerChannelType: null,
          }),
          'Host runtime event'
        )
      }
      // Witness: the same caller, naming its slack channel, reads its slack
      // task through the same routes.
      const named = await readResult(p, slackTask, readerHeaders(caller, p.hostRef, slack))
      expect(named.status).toBe(200)
      expect(named.body).toMatchObject({
        success: true,
        status: 'completed',
        response: 'reader channel reply',
      })
      const namedStream = await readStream(p, slackTask, readerHeaders(caller, p.hostRef, slack))
      expect(namedStream.event).toBe('open')
    }
  )
})

/** A route's answer: its JSON body, or the first `open` or `error` event of a stream. */
type RouteAnswer =
  | { status: number; body: unknown }
  | { status: number; event: string; data: unknown }

/**
 * Sends one route of the census table as `caller` naming `source`. A POST body
 * names the same channel and sender as the edge headers.
 */
async function sendRoute(
  p: Pod,
  key: string,
  caller: ReaderCaller,
  source: ReaderSource,
  taskId: string
): Promise<RouteAnswer> {
  const [method, template] = key.split(' ') as [string, string]
  const path = template
    .replace(':taskId', encodeURIComponent(taskId))
    .replace(':id', 'delivery-1')
    .replace(':action', 'ack')
  if (path.includes(':')) throw new Error(`No request for ${key}: unknown path parameter`)
  const controller = new AbortController()
  const res = await fetch(`${p.baseUrl}${path}`, {
    method,
    headers: readerHeaders(caller, p.hostRef, source),
    signal: controller.signal,
    ...(method === 'GET'
      ? {}
      : {
          body: JSON.stringify({
            userId: source.sender,
            requestId: 'req-reader-route',
            taskId,
            ...source,
          }),
        }),
  })
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    return { status: res.status, body: (await res.json()) as unknown }
  }
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) throw new Error(`${key}: stream ended before open or error: ${buffer}`)
      buffer += decoder.decode(value, { stream: true })
      const match = /event: (open|error)\ndata: (.*)\n\n/.exec(buffer)
      if (match) {
        return { status: res.status, event: match[1]!, data: JSON.parse(match[2]!) as unknown }
      }
    }
  } finally {
    controller.abort()
  }
}

const REFUSED_EVENT = 'runtime_reader_channel_refused'

/** The kind a route shows by its answer to a reader caller that names rpc. */
function observedKind(answer: RouteAnswer, refusalLogged: boolean): ReaderRouteKind {
  if (
    answer.status === 403 &&
    'body' in answer &&
    JSON.stringify(answer.body) === JSON.stringify({ error: READER_CHANNEL_REQUIRED_ERROR })
  ) {
    return 'decides'
  }
  return refusalLogged ? 'reads-task' : 'other'
}

type ChannelKind = Exclude<ReaderRouteKind, 'other'>

/** What a reader caller that names rpc or no channel gets, by route kind. */
const REFUSAL: Record<ChannelKind, RouteAnswer[]> = {
  decides: [{ status: 403, body: { error: READER_CHANNEL_REQUIRED_ERROR } }],
  // A refused read is not told the task exists.
  'reads-task': [
    { status: 404, body: { error: 'Task not found' } },
    { status: 200, event: 'error', data: { message: 'task_not_found_or_expired' } },
  ],
}

/** What a reader caller that names its own channel gets, by route kind. */
const ADMITTED: Record<ChannelKind, unknown[]> = {
  // The approval handler's answer: no approval with this id is pending.
  decides: [{ status: 200, body: expect.objectContaining({ success: false }) }],
  'reads-task': [
    {
      status: 200,
      body: expect.objectContaining({ success: true, status: 'completed' }),
    },
    { status: 200, event: 'open', data: expect.anything() },
  ],
}

const isReaderCaller = (caller: string): caller is ReaderCaller => caller !== 'rpc-proxy'

const CHANNEL_ROUTES = Object.entries(READER_ROUTES).flatMap(([key, route]) =>
  route.kind === 'other' ? [] : [{ key, kind: route.kind, callers: route.callers }]
)
const READER_CASES = CHANNEL_ROUTES.flatMap(({ key, kind, callers }) =>
  callers.filter(isReaderCaller).map(caller => ({ key, kind, caller }))
)
const REFUSED_CASES = READER_CASES.flatMap(c =>
  (['rpc', 'no channel'] as const).map(named => ({ ...c, named }))
)

describe('reader routes of the census table (readerRoutes.ts)', () => {
  it('each route answers a reader caller naming rpc as its kind says', async () => {
    const p = await startPod()
    const warn = vi.spyOn(logger, 'warn')
    // The owner's Desktop task, which the reader names: without the refusal a
    // task route would serve it.
    const taskId = await submitRpcTask(p, 'msg-route-kinds')
    const asOwnerChannel: ReaderSource = { channelType: 'rpc', channelId: p.hostRef, sender: OWNER }

    const observed: Record<string, ReaderRouteKind> = {}
    for (const [key, route] of Object.entries(READER_ROUTES)) {
      const caller = route.callers.find(isReaderCaller)
      if (!caller) throw new Error(`${key} admits no reader caller`)
      warn.mockClear()
      const answer = await sendRoute(p, key, caller, asOwnerChannel, taskId)
      const refusalLogged = warn.mock.calls.some(
        ([fields]) => (fields as { event?: unknown }).event === REFUSED_EVENT
      )
      observed[key] = observedKind(answer, refusalLogged)
    }

    expect(observed).toEqual(
      Object.fromEntries(Object.entries(READER_ROUTES).map(([key, route]) => [key, route.kind]))
    )
    // Witness: the census tags both kinds, so the cases below run.
    expect(new Set(CHANNEL_ROUTES.map(route => route.kind))).toEqual(
      new Set(['decides', 'reads-task'])
    )
  })

  it.each(REFUSED_CASES)(
    '$key: $caller naming $named is refused',
    async ({ key, kind, caller, named }) => {
      const p = await startPod()
      const warn = vi.spyOn(logger, 'warn')
      // A task this caller would otherwise read: the owner's Desktop task it
      // names, or its own task submitted with no channel type.
      let source: ReaderSource
      let taskId: string
      if (named === 'rpc') {
        source = { channelType: 'rpc', channelId: p.hostRef, sender: OWNER }
        taskId = await submitRpcTask(p, `msg-refused-${caller}`)
      } else {
        source = { channelId: READER_CHAT, sender: READER_SENDER }
        taskId = await submitAsync(
          p,
          readerHeaders(caller, p.hostRef, source),
          source,
          `msg-refused-${caller}`
        )
        await runToCompletion(p, taskId)
      }

      const answer = await sendRoute(p, key, caller, source, taskId)

      expect(REFUSAL[kind]).toContainEqual(answer)
      if (kind === 'reads-task') {
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: REFUSED_EVENT,
            taskId,
            caller,
            callerChannelType: source.channelType ?? null,
          }),
          'Host runtime event'
        )
      }
    }
  )

  it.each(READER_CASES)(
    '$key: $caller naming its own channel gets through',
    async ({ key, kind, caller }) => {
      const p = await startPod()
      const warn = vi.spyOn(logger, 'warn')
      const slack: ReaderSource = {
        channelType: 'slack',
        channelId: READER_CHAT,
        sender: READER_SENDER,
      }
      const taskId = await submitAsync(
        p,
        readerHeaders(caller, p.hostRef, slack),
        slack,
        `msg-admitted-${caller}`
      )
      await runToCompletion(p, taskId)

      const answer = await sendRoute(p, key, caller, slack, taskId)

      expect(ADMITTED[kind]).toContainEqual(answer)
      expect(warn).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: REFUSED_EVENT }),
        expect.anything()
      )
    }
  )
})

describe('main session reads: a helper card that is open on reload', () => {
  const AGENT_NAME = 'agent-x'
  const CHAT = 'helper-reload-chat'
  const PARENT = 'task-helper-reload-parent'

  it('GET sessions and messages return the card of an auto shell call, without shellCard', async () => {
    const p = await startPod()
    const sessionKey = `${OWNER}:rpc:${AGENT_NAME}:${CHAT}`
    const conv = await p.agent.getConversationManager().getOrCreate(sessionKey)
    await p.agent.getConversationManager().startTurn(conv, 'run the build', PARENT)
    // The parent turn is running its spawn call, as in the broker's own tests.
    ;(p.agent as unknown as { activeExecutors: Map<string, unknown> }).activeExecutors.set(PARENT, {
      executorState: 'processing',
      pendingApproval: undefined,
      sessionKey,
      sourceTask: {
        id: PARENT,
        source: 'channel',
        sourceMessage: {
          content: 'run the build',
          sender: OWNER,
          channelType: 'rpc',
          channelId: p.hostRef,
          messageId: 'msg-helper-reload',
          timestamp: new Date().toISOString(),
          hostRef: p.hostRef,
        },
        priority: 'normal',
        status: 'pending',
        conversationHistory: [],
        createdAt: new Date(),
      },
      resumeAfterApproval: vi.fn(async () => {}),
      deny: vi.fn(async () => {}),
      abort: vi.fn(),
      waitForCompletion: vi.fn(async () => {}),
    })
    const reporter = new SseProgressReporter(PARENT, p.lifecycle, NoopSafety)
    progressReporterRegistry.set(PARENT, reporter)
    manualReporters.push(reporter)

    const parameters = { command: 'npm run build' }
    const outcome = p.agent.getHelperApprovalBroker().request({
      parentTaskId: PARENT,
      helperKey: '1-ops',
      label: 'ops',
      approval: {
        request_id: 'req-helper-reload',
        tool_name: 'shell_exec',
        tool_kind: 'internal_tool',
        parameters,
        description: 'Tool "shell_exec" requires approval before execution',
        tool_call_id: 'call-helper-reload',
        context_snapshot: [],
        authorization_scope: 'exact_invocation',
        shellCard: shellCardDescriptor(parameters, { truncated: false, redacted: false }),
      },
      recheck: () => ({ kind: 'card' as const }),
      onQueued: () => {},
      onVisible: () => {},
      onSettled: () => {},
      signal: new AbortController().signal,
    })
    const stored = p.agent.openHelperCardForSession(sessionKey)
    expect(stored?.requestId).toBe('req-helper-reload')

    const list = await fetch(`${p.baseUrl}/v1/runtime/sessions`, {
      headers: ownerHeaders(p.hostRef),
    })
    expect(list.status).toBe(200)
    const listed = (await list.json()) as {
      items: Array<{ chatId: string; state: string; pendingApproval?: unknown }>
    }
    const item = listed.items.find(entry => entry.chatId === CHAT)
    expect(item?.state).toBe('awaiting_approval')
    expect(item?.pendingApproval).toEqual(stored)

    const messages = await fetch(
      `${p.baseUrl}/v1/runtime/sessions/${AGENT_NAME}/${CHAT}/messages`,
      { headers: ownerHeaders(p.hostRef) }
    )
    expect(messages.status).toBe(200)
    const page = (await messages.json()) as { state: string; pendingApproval?: unknown }
    expect(page.state).toBe('awaiting_approval')
    expect(page.pendingApproval).toEqual(stored)
    expect(page.pendingApproval).toMatchObject({
      alwaysApproveAllowed: false,
      inputPreview: { text: 'npm run build' },
    })
    expect(page.pendingApproval).not.toHaveProperty('shellCard')

    // Settle the card so the pod stops cleanly.
    await p.agent.handleDenial(OWNER, 'req-helper-reload', 'rpc', p.hostRef)
    expect((await outcome).kind).toBe('deny')
  })
})
