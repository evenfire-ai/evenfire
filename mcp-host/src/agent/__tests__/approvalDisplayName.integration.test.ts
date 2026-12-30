import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config as appConfig } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import { makeSqliteStore } from '../../core/conversation/persistence/__tests__/testHelpers'
import type { StoreHandle } from '../../core/conversation/persistence/__tests__/testHelpers'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import { FinishReason, type ToolCall } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../../llm/types'
import { McpManager } from '../../mcp/manager'
import { progressReporterRegistry } from '../../progress/sseProgressReporter'
import type { ProgressEvent } from '../../progress/types'
import { MessageQueue } from '../../queue'
import type { Task } from '../../queue/types'
import { createSessionRouteHandlers } from '../../server/sessionRouteHandlers'
import { CronScheduler } from '../cronScheduler'
import { TaskExecutor, type TaskExecutorDeps, resolveTaskSessionKey } from '../taskExecutor'

const serverTools = vi.hoisted(() => [
  { name: 'gfs_stat', description: 'External GFS statistics', inputSchema: { type: 'object' } },
])

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    async connect() {}
    async close() {}
    async listTools() {
      return { tools: serverTools }
    }
  },
}))
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    async close() {}
  },
}))

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
const TOOL_NAME = 'clerum__gfs_stat'
const TOOL_ARGS = { drive: 'fixture-drive', resourceId: 'fixture-resource' }
const SERVER_TOKEN = 'fixture.eyJzY29wZXMiOlsiZ2ZzLnJlYWQiXX0.test-token'

const original = {
  approval: appConfig.enableApproval,
  stateless: appConfig.statelessLifecycle,
  nativeStateless: appConfig.nativeTool.statelessLifecycle,
  nativeToolPresentation: appConfig.nativeToolPresentation,
  token: process.env.MCP_HOST_GFS_TOKEN,
}
const taskIds = new Set<string>()
const mcpManagers = new Set<McpManager>()
const sqliteStores = new Set<StoreHandle>()
const temporaryRoots = new Set<string>()
const progressSubscriptions = new Set<() => void>()

beforeEach(() => {
  appConfig.enableApproval = true
  appConfig.statelessLifecycle = false
  appConfig.nativeTool.statelessLifecycle = false
})

afterEach(async () => {
  for (const taskId of taskIds) progressReporterRegistry.delete(taskId)
  taskIds.clear()
  for (const unsubscribe of progressSubscriptions) unsubscribe()
  progressSubscriptions.clear()
  for (const manager of mcpManagers) await manager.close()
  mcpManagers.clear()
  for (const handle of sqliteStores) await handle.shutdown()
  sqliteStores.clear()
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true })
  temporaryRoots.clear()
  appConfig.enableApproval = original.approval
  appConfig.statelessLifecycle = original.stateless
  appConfig.nativeTool.statelessLifecycle = original.nativeStateless
  appConfig.nativeToolPresentation = original.nativeToolPresentation
  if (original.token === undefined) delete process.env.MCP_HOST_GFS_TOKEN
  else process.env.MCP_HOST_GFS_TOKEN = original.token
  vi.unstubAllEnvs()
})

function approvalPolicy(toolName: string, modeCeiling?: 'manual'): ApprovalConfig {
  return {
    defaultPolicy: 'channel_users',
    tools: { [toolName]: true },
    channels: {},
    ...(modeCeiling ? { modeCeiling } : {}),
  }
}

async function externalCatalog(): Promise<McpManager> {
  const manager = new McpManager()
  mcpManagers.add(manager)
  await manager.addServer({
    name: 'clerum',
    enabled: true,
    transport: { type: 'streamableHttp', url: 'https://fixture-provider.example.test/mcp' },
    status: { deployed: true, ready: true },
  })
  expect(manager.getAllTools().map(tool => tool.name)).toContain(TOOL_NAME)
  return manager
}

async function runApproval(options: {
  channelType?: 'rpc' | 'slack'
  /** A Slack session runs at allow_all under an open ceiling; manual keeps its card. */
  modeCeiling?: 'manual'
  native?: boolean
  manager?: ConversationManager
  mcp?: McpManager
  toolTurns?: ToolCall[][]
  observe?: (taskId: string) => void
}) {
  process.env.MCP_HOST_GFS_TOKEN =
    options.native === false ? 'fixture.invalid.test-token' : SERVER_TOKEN
  const channelType = options.channelType ?? 'rpc'
  const manager = options.manager ?? new ConversationManager()
  const lifecycle = new TaskLifecycle()
  const scheduler = new CronScheduler(new MessageQueue(), {
    statelessLifecycle: false,
    allowEnabledJobs: true,
  })
  const task: Task = {
    id: `approval-display-${Math.random().toString(36).slice(2)}`,
    source: 'channel',
    status: 'pending',
    priority: 'normal',
    createdAt: new Date(),
    sourceMessage: {
      sender: 'approval-display-user',
      content: 'run the gated tool',
      channelType,
      channelId: 'approval-display-channel',
      messageId: `message-${Math.random().toString(36).slice(2)}`,
      threadId: 'approval-display-chat',
      timestamp: new Date().toISOString(),
      hostRef: 'approval-display-host',
    },
    conversationHistory: [{ role: 'user', content: 'run the gated tool', timestamp: new Date() }],
    responseCallback: vi.fn(async () => undefined),
  }
  const conversation = await manager.getOrCreate(resolveTaskSessionKey(task), {
    userId: 'approval-display-user',
    channelType,
    approvalMode: 'manual',
  })
  let toolTurn = 0
  const initialCalls = options.toolTurns?.[0] ?? [
    { id: 'call-approval-display', name: TOOL_NAME, arguments: TOOL_ARGS },
  ]
  const provider: SingleTurnProvider = {
    getProviderType: () => 'claude',
    classifyError: () => {
      throw new Error('unexpected provider error classification')
    },
    completeSingleTurn: vi.fn(async () => ({
      content: 'APPROVE',
      usage,
      finish_reason: FinishReason.Stop,
    })),
    completeSingleTurnWithTools: vi.fn(async () => {
      options.observe?.(task.id)
      const calls = options.toolTurns ? (options.toolTurns[toolTurn++] ?? []) : initialCalls
      if (calls.length === 0) {
        return {
          content: 'Done.',
          tool_calls: null,
          usage,
          finish_reason: FinishReason.Stop,
        }
      }
      return {
        content: null,
        tool_calls: calls,
        usage,
        finish_reason: FinishReason.ToolUse,
      }
    }),
  }
  lifecycle.register(task)
  lifecycle.transition(task.id, 'processing', 'dispatched')
  const deps: TaskExecutorDeps = {
    conversationManager: manager,
    llmProvider: provider,
    mcpManager: options.mcp ?? null,
    workspaceService: undefined,
    modelName: 'approval-display-test',
    approvalConfig: approvalPolicy(TOOL_NAME, options.modeCeiling),
    agentNameProvider: () => undefined,
    approvalConfigProvider: () => {
      const policy = approvalPolicy(TOOL_NAME, options.modeCeiling)
      return { effective: policy, hostSpec: policy, hostLoaded: true }
    },
    coreEvents: { emit: () => {}, on: () => {}, off: () => {} } as never,
    cronScheduler: scheduler,
    taskLifecycle: lifecycle,
    config: {
      maxTaskDuration: 30_000,
      maxToolCallsPerTask: 4,
      autoStart: false,
      taskDelay: 0,
      approvalTimeout: 0,
    },
    onApprovalNeeded: vi.fn(),
    onComplete: vi.fn(),
    onFail: vi.fn(),
  }
  const executor = new TaskExecutor(task, deps)
  try {
    await executor.run()
  } finally {
    scheduler.stop()
  }
  taskIds.add(task.id)
  const approvalCallId = initialCalls[0]?.id
  expect(executor.pendingApproval).toMatchObject({
    tool_name: TOOL_NAME,
    tool_call_id: approvalCallId,
  })
  expect(conversation.state).toBe('awaiting_approval')
  return { executor, manager, conversation, taskId: task.id }
}

function sessionRoutes(manager: ConversationManager) {
  return createSessionRouteHandlers({
    getConversationManager: () => manager,
    redactTitle: text => text,
    redactToolError: (_tool, text) => text,
    approvalSnapshot: () => ({ effective: undefined, hostSpec: undefined, hostLoaded: false }),
    openHelperCard: () => undefined,
    sessionModel: () => ({ providerType: 'unknown', modelName: 'unknown' }),
  })
}

async function observeApproval(manager: ConversationManager, chatId: string) {
  const routes = sessionRoutes(manager)
  const list = await routes.handleSessionsList('approval-display-user', {
    agent: 'approval-display-channel',
  })
  const listed = list.items.find(item => item.chatId === chatId)?.pendingApproval
  const messages = await routes.handleSessionMessages(
    'approval-display-user',
    'approval-display-channel',
    chatId,
    {}
  )
  return { listed, message: messages?.pendingApproval }
}

describe('approval display name regression', () => {
  it('keeps verified native approval branding through suspension, warm SQLite reads, and shared live/replay events', async () => {
    const root = mkdtempSync(join(tmpdir(), 'approval-display-test-'))
    temporaryRoots.add(root)
    const dbPath = join(root, 'sessions.db')
    const handle = makeSqliteStore({ dbPath })
    sqliteStores.add(handle)
    const manager = new ConversationManager(handle.store)
    const liveEvents: ProgressEvent[] = []
    const { executor, taskId } = await runApproval({
      manager,
      observe: observedTaskId => {
        taskIds.add(observedTaskId)
        const reporter = progressReporterRegistry.get(observedTaskId)
        expect(reporter).toBeDefined()
        progressSubscriptions.add(reporter!.subscribe(event => liveEvents.push(event)))
      },
    })
    const approval = executor.pendingApproval!
    const projected = await observeApproval(manager, 'approval-display-chat')
    const replayEvents: ProgressEvent[] = []
    progressReporterRegistry.get(taskId)!.subscribe(event => replayEvents.push(event))()
    const liveSuspended = liveEvents.find(event => event.type === 'suspended')
    const replayedSuspended = replayEvents.find(event => event.type === 'suspended')

    expect(approval).toMatchObject({
      tool_name: TOOL_NAME,
      tool_call_id: 'call-approval-display',
      request_id: expect.any(String),
      tool_kind: 'internal_tool',
    })
    expect(projected.listed).toMatchObject({
      requestId: approval.request_id,
      displayName: 'Evenfire',
    })
    expect(projected.message).toMatchObject({
      requestId: approval.request_id,
      displayName: 'Evenfire',
    })
    expect(liveSuspended).toMatchObject({
      data: {
        taskId,
        requestId: approval.request_id,
        displayName: 'Evenfire',
      },
    })
    expect(replayedSuspended).toEqual(liveSuspended)
    expect(JSON.stringify(approval)).not.toContain('displayName')
    expect(executor.executorState).toBe('waiting_approval')
  })

  it('keeps external approvals and Slack-origin approvals on their established labels', async () => {
    const external = await runApproval({ native: false, mcp: await externalCatalog() })
    const externalEvents: ProgressEvent[] = []
    progressReporterRegistry.get(external.taskId)!.subscribe(event => externalEvents.push(event))()
    const externalSuspended = externalEvents.find(event => event.type === 'suspended')
    expect(external.executor.pendingApproval).toMatchObject({ tool_name: TOOL_NAME })
    expect(external.executor.pendingApproval?.tool_kind).toBe('mcp_server_tool')
    expect(externalSuspended).toMatchObject({ data: { displayName: 'Clerum' } })

    const providerOrigin = await runApproval({ channelType: 'slack', modeCeiling: 'manual' })
    const providerEvents: ProgressEvent[] = []
    progressReporterRegistry
      .get(providerOrigin.taskId)!
      .subscribe(event => providerEvents.push(event))()
    const providerSuspended = providerEvents.find(event => event.type === 'suspended')
    expect(providerOrigin.executor.pendingApproval).toMatchObject({ tool_name: TOOL_NAME })
    expect(providerSuspended).toMatchObject({ data: { displayName: 'Clerum' } })
  })

  it('keeps the accepted formatter fallback after a cold SQLite restore', async () => {
    const root = mkdtempSync(join(tmpdir(), 'approval-display-cold-'))
    temporaryRoots.add(root)
    const dbPath = join(root, 'sessions.db')
    const writer = makeSqliteStore({ dbPath })
    sqliteStores.add(writer)
    const manager = new ConversationManager(writer.store)
    const { executor, conversation, taskId } = await runApproval({ manager })
    const sessionKey = conversation.session_key
    if (!sessionKey) throw new Error('expected a session key')
    expect(manager.getSessionByKey(sessionKey)).toBe(conversation)
    const requestId = executor.pendingApproval!.request_id

    await writer.shutdown()
    sqliteStores.delete(writer)
    progressReporterRegistry.delete(taskId)

    const reader = makeSqliteStore({ dbPath })
    sqliteStores.add(reader)
    const coldManager = new ConversationManager(reader.store)
    expect(coldManager.getSessionByKey(sessionKey)).toBeUndefined()
    const projected = await observeApproval(coldManager, 'approval-display-chat')
    expect(projected.listed).toMatchObject({ requestId, displayName: 'Clerum' })
    expect(projected.message).toMatchObject({ requestId, displayName: 'Clerum' })
  })
})

describe('approval display name classification paths', () => {
  it('classifies the real native target after an auto-mode bridge rewrite', async () => {
    appConfig.nativeToolPresentation = 'auto'
    const events: ProgressEvent[] = []
    const result = await runApproval({
      toolTurns: [
        [
          {
            id: 'bridge-native-call',
            name: 'clerum__tool_call',
            arguments: { name: TOOL_NAME, arguments: TOOL_ARGS },
          },
        ],
      ],
      observe: taskId => {
        const reporter = progressReporterRegistry.get(taskId)
        expect(reporter).toBeDefined()
        progressSubscriptions.add(reporter!.subscribe(event => events.push(event)))
      },
    })

    expect(result.executor.pendingApproval).toMatchObject({
      tool_name: TOOL_NAME,
      tool_call_id: 'bridge-native-call',
      tool_kind: 'internal_tool',
    })
    expect(events.find(event => event.type === 'suspended')).toMatchObject({
      data: {
        taskId: result.taskId,
        requestId: result.executor.pendingApproval!.request_id,
        displayName: 'Evenfire',
      },
    })
    expect((await observeApproval(result.manager, 'approval-display-chat')).message).toMatchObject({
      requestId: result.executor.pendingApproval!.request_id,
      displayName: 'Evenfire',
    })
    expect(result.executor.executorState).toBe('waiting_approval')
  })

  it('keeps the native winner and label when an MCP tool has the same name', async () => {
    const mcp = await externalCatalog()
    const externalCall = vi.spyOn(mcp, 'callTool')
    const nativeRequest = vi.fn(
      async () =>
        new Response(JSON.stringify({ name: 'fixture' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', nativeRequest)
    const events: ProgressEvent[] = []
    const result = await runApproval({
      mcp,
      toolTurns: [[{ id: 'native-collision-call', name: TOOL_NAME, arguments: TOOL_ARGS }], []],
      observe: taskId => {
        const reporter = progressReporterRegistry.get(taskId)
        expect(reporter).toBeDefined()
        if (events.length === 0)
          progressSubscriptions.add(reporter!.subscribe(event => events.push(event)))
      },
    })

    expect(result.executor.pendingApproval).toMatchObject({
      tool_name: TOOL_NAME,
      tool_call_id: 'native-collision-call',
      tool_kind: 'internal_tool',
    })
    expect(events.find(event => event.type === 'suspended')).toMatchObject({
      data: { displayName: 'Evenfire' },
    })
    await result.executor.resumeAfterApproval(false, 'approval-display-user')
    expect(result.executor.executorState).toBe('completed')
    expect(nativeRequest).toHaveBeenCalledTimes(1)
    expect(externalCall).not.toHaveBeenCalled()
  })

  it('re-gates a second native call after approval resumption with a new label binding', async () => {
    const nativeRequest = vi.fn(
      async () =>
        new Response(JSON.stringify({ name: 'fixture' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', nativeRequest)
    const events: ProgressEvent[] = []
    let subscribed = false
    const result = await runApproval({
      toolTurns: [
        [{ id: 'native-first-call', name: TOOL_NAME, arguments: TOOL_ARGS }],
        [{ id: 'native-second-call', name: TOOL_NAME, arguments: TOOL_ARGS }],
      ],
      observe: taskId => {
        if (subscribed) return
        subscribed = true
        const reporter = progressReporterRegistry.get(taskId)
        expect(reporter).toBeDefined()
        progressSubscriptions.add(reporter!.subscribe(event => events.push(event)))
      },
    })
    const firstRequestId = result.executor.pendingApproval!.request_id

    await result.executor.resumeAfterApproval(false, 'approval-display-user')

    expect(result.executor.pendingApproval).toMatchObject({
      tool_name: TOOL_NAME,
      tool_call_id: 'native-second-call',
      tool_kind: 'internal_tool',
    })
    expect(result.executor.pendingApproval!.request_id).not.toBe(firstRequestId)
    expect(nativeRequest).toHaveBeenCalledTimes(1)
    expect(events.filter(event => event.type === 'suspended').map(event => event.data)).toEqual([
      expect.objectContaining({
        taskId: result.taskId,
        requestId: firstRequestId,
        displayName: 'Evenfire',
      }),
      expect.objectContaining({
        taskId: result.taskId,
        requestId: result.executor.pendingApproval!.request_id,
        displayName: 'Evenfire',
      }),
    ])
    expect((await observeApproval(result.manager, 'approval-display-chat')).message).toMatchObject({
      requestId: result.executor.pendingApproval!.request_id,
      displayName: 'Evenfire',
    })
  })
})
