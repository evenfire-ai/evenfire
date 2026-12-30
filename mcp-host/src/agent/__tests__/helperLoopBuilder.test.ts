/**
 * The helper loop a TaskExecutor builds from its own construction code:
 * the parent's approval closures, guardrail, LLM lane, secret redactor,
 * authority wrappers and sender identity, with a filtered registry, the
 * helper conversation view, the helper prompt and the helper limits. The
 * parent's own loop config and registry stay as they were.
 *
 * The parent loop config comes from the executor's private buildLoopConfig,
 * which is what run() calls before the tool loop starts; the spawn tool runs
 * inside that loop, so a helper is always built after it.
 */
import {
  type Mock,
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  AuthorityBindingV2,
  TrustedEdgeActionContextV2,
} from '@clerum/action-context-contracts'
import type { BudgetVerdict } from '../../budget/types'
import { config as appConfig } from '../../config'
import type { ApprovalMode } from '../../core/approval/approvalMode'
import { AttachmentReadLedger } from '../../core/attachments/attachmentReadBudget'
import { ConversationManager } from '../../core/conversation/conversation'
import { pendingApprovalWireFields } from '../../core/conversation/pendingApprovalView'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import type { GuardrailRule } from '../../core/guardrails'
import type { Tool } from '../../core/interfaces'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import type { LoopConfig } from '../../core/orchestration/loopConfig'
import { admitToolCall, recheckQueuedApproval } from '../../core/orchestration/toolCallPolicy'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import { SpilloverStorage } from '../../core/spillover'
import type { TokenCounter } from '../../core/tokenizer/tokenCounter'
import { FileWriteTool } from '../../core/tools/fileWrite'
import {
  type Attachment,
  type ChatMessage,
  type Conversation,
  FinishReason,
  type ToolCall,
} from '../../core/types'
import { type GfscProducer, gfscProducer } from '../../internalTools/__tests__/gfscProducer'
import { GFS_CREATE_FILE_FROM_WORKSPACE_TOOL } from '../../internalTools/gfs'
import { GfsDownloadStore } from '../../internalTools/gfsDownloadStore'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { PNG_2X2_BASE64 } from '../../llm/__tests__/codexImageFixtures'
import { FailoverEngine } from '../../llm/failover/engine'
import type { LlmPolicy } from '../../llm/failover/types'
import { PromptCache } from '../../llm/promptCache'
import type { SingleTurnProvider } from '../../llm/types'
import { logger } from '../../logger'
import type { McpManager } from '../../mcp'
import { progressReporterRegistry } from '../../progress/sseProgressReporter'
import type { ProgressEvent } from '../../progress/types'
import type { Task } from '../../queue/types'
import {
  RuntimeActionAuthorityError,
  authorityBindingFromTrustedEdge,
} from '../../runtime/actionAuthority'
import { HelperCapacity } from '../../subAgents/capacity'
import { createHelperConversation } from '../../subAgents/helperConversation'
import { HELPER_PROMPT_STATEMENTS } from '../../subAgents/helperPrompt'
import { HELPER_MAX_ITERATIONS, HELPER_SPAWN_DENIED_TEXT } from '../../subAgents/limits'
import { HelperModelGate } from '../../subAgents/modelGate'
import { runHelper } from '../../subAgents/runHelper'
import { SpawnDenials } from '../../subAgents/spawnDenials'
import {
  HelperFileWriteGuard,
  HelperGeneratorNaming,
  isHelperToolAllowed,
} from '../../subAgents/toolPolicy'
import type { GovernedRunReporter } from '../../usage/usageReporter.js'
import { identityFileReads } from '../../workspace/__tests__/identityFileReads'
import { resolveCallerRootBinding } from '../../workspace/callerRootBinding'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import type { Workspace } from '../../workspace/service'
import {
  HELPER_LOOP_CONFIG_DIFFERS,
  type HelperLoopContext,
  type HelperLoopSpec,
  buildHelperLoop,
} from '../helperLoopBuilder'
import { validateIncomingAttachments } from '../incomingAttachments'
import { TaskExecutor, type TaskExecutorDeps, resolveTaskSessionKey } from '../taskExecutor'

const USAGE = { input_tokens: 7, output_tokens: 3, total_tokens: 10 }
const PARENT_SENDER = 'parent-user'
const SECRET_VALUE = 'fixture-secret-7f3a91c2d4e6b8'

const saved = {
  enableApproval: appConfig.enableApproval,
  promptCacheEnabled: appConfig.promptCacheEnabled,
  nativeToolPresentation: appConfig.nativeToolPresentation,
  workspacePath: appConfig.nativeTool.workspacePath,
}

let tmp: string

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'helper-loop-')))
  appConfig.nativeTool.workspacePath = tmp
  appConfig.enableApproval = false
  appConfig.promptCacheEnabled = false
  appConfig.nativeToolPresentation = 'direct'
})

afterEach(() => {
  appConfig.enableApproval = saved.enableApproval
  appConfig.promptCacheEnabled = saved.promptCacheEnabled
  appConfig.nativeToolPresentation = saved.nativeToolPresentation
  appConfig.nativeTool.workspacePath = saved.workspacePath
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fs.rmSync(tmp, { recursive: true, force: true })
})

type Respond = (messages: ChatMessage[]) => {
  content: string | null
  tool_calls: ToolCall[] | null
}

type ScriptedProvider = SingleTurnProvider & {
  completeSingleTurn: Mock<
    (messages: ChatMessage[], options?: { signal?: AbortSignal }) => Promise<unknown>
  >
  completeSingleTurnWithTools: Mock<
    (messages: ChatMessage[], tools?: unknown, options?: unknown) => Promise<unknown>
  >
}

/** A provider that answers each tool request with `respond(messages)`. */
function scriptedProvider(providerType = 'claude', respond?: Respond): ScriptedProvider {
  return {
    getProviderType: () => providerType,
    classifyError: () => {
      throw new Error('unused')
    },
    completeSingleTurn: vi.fn(async () => ({
      content: 'APPROVE',
      usage: USAGE,
      finish_reason: FinishReason.Stop,
    })),
    completeSingleTurnWithTools: vi.fn(async (messages: ChatMessage[]) => {
      const turn = respond ? respond(messages) : { content: 'done', tool_calls: null }
      return {
        ...turn,
        usage: USAGE,
        finish_reason: turn.tool_calls ? FinishReason.ToolUse : FinishReason.Stop,
      }
    }),
  } as unknown as ScriptedProvider
}

/** First a call to `name`, then a final answer quoting the tool result. */
function oneToolThenAnswer(name: string, args: Record<string, unknown>): Respond {
  return messages => {
    const last = messages[messages.length - 1]
    if (last?.role === 'tool') return { content: `answer: ${last.content}`, tool_calls: null }
    return { content: null, tool_calls: [{ id: 'call-1', name, arguments: args }] }
  }
}

function policy(ceiling: ApprovalMode = 'allow_all'): ApprovalConfig {
  return {
    defaultPolicy: 'channel_users',
    modeCeiling: ceiling,
    channels: {
      telegram: { enabled: true, allowModeChange: true },
      slack: { enabled: true, allowModeChange: true },
    },
  }
}

function makeTask(channelType: 'slack' | 'rpc' | 'telegram', sender = PARENT_SENDER): Task {
  const id = `helper-task-${Math.random().toString(36).slice(2, 8)}`
  return {
    id,
    source: 'channel',
    status: 'pending',
    priority: 'normal',
    createdAt: new Date(),
    sourceMessage: {
      sender,
      content: 'look into it',
      channelType,
      channelId: 'helper-channel',
      messageId: id,
      timestamp: new Date().toISOString(),
      hostRef: 'helper-host',
    },
    conversationHistory: [{ role: 'user', content: 'look into it', timestamp: new Date() }],
    responseCallback: vi.fn(async () => undefined),
  }
}

function runtimeAuthority(): AuthorityBindingV2 {
  const context: TrustedEdgeActionContextV2 = {
    version: 2,
    userId: '11111111-1111-4111-8111-111111111111',
    sid: '22222222-2222-4222-8222-222222222222',
    sessionVersion: 3,
    delegationJti: '33333333-3333-4333-8333-333333333333',
    operationId: 'chat.message.invoke',
    resource: {
      environmentId: 'cluster.local/evenfire',
      type: 'host',
      canonicalId: 'host:mcp-host/chatllm',
      logicalId: 'mcp-host/chatllm',
      displayName: 'chatllm',
    },
    target: {
      hostRef: 'mcp-host/chatllm',
      channelType: 'rpc',
      channelId: 'chatllm',
      messageId: '44444444-4444-4444-8444-444444444444',
    },
    targetHash: `ath2_${'a'.repeat(43)}`,
    accessPathId: `ap1_${'b'.repeat(43)}`,
    authorizationRevision: `ar1_${'c'.repeat(43)}`,
    pathKind: 'direct',
    effectiveTeamId: null,
    behaviorBindingHash: `bh2_${'d'.repeat(43)}`,
    behavior: {
      budget: { state: 'known', value: 'direct-budget' },
      credentialPolicy: { state: 'known', value: null },
      approvalPolicy: { state: 'known', value: null },
      filesystemScope: { state: 'known', value: null },
      runtime: { state: 'known', value: 'runtime-a' },
      providerModelPolicy: { state: 'known', value: 'model-policy-a' },
      audit: { state: 'known', value: 'audit-a' },
    },
    checkedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
  return authorityBindingFromTrustedEdge(context)
}

function fakeMcp(callTool: McpManager['callTool'], tools = ['jira__search']): McpManager {
  return {
    getAllTools: () =>
      tools.map(name => ({
        name,
        serverName: name.split('__')[0],
        description: `${name} fixture`,
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      })),
    configuredConnectors: () => [],
    callTool,
    bootstrapUserCatalog: vi.fn(async () => ({
      candidates: 0,
      probed: 0,
      admitted: 0,
      pending: 0,
      skipped: {},
      waitedMs: 0,
      timedOut: false,
    })),
  } as unknown as McpManager
}

function fakeTool(name: string): Tool {
  return {
    name: () => name,
    description: () => `${name} fixture`,
    parametersSchema: () => ({ type: 'object' }),
    requiresSanitization: () => false,
    requiresApproval: () => false,
    execute: async () => ({ content: 'ran', duration_ms: 0, is_error: false }),
  }
}

interface Built {
  executor: TaskExecutor
  task: Task
  deps: TaskExecutorDeps
  conversation: Conversation
  parent: LoopConfig
  ctx: HelperLoopContext
  provider: ScriptedProvider
}

interface SetupOptions {
  channelType?: 'slack' | 'rpc' | 'telegram'
  providerType?: string
  respond?: Respond
  approvalMode?: ApprovalMode
  approval?: () => ApprovalConfig
  deps?: Partial<TaskExecutorDeps>
  prepareTask?: (task: Task) => void
  beforeBuild?: (executor: TaskExecutor, conversation: Conversation) => Promise<void> | void
}

async function setup(options: SetupOptions = {}): Promise<Built> {
  const channelType = options.channelType ?? 'rpc'
  const task = makeTask(channelType)
  options.prepareTask?.(task)
  const lifecycle = new TaskLifecycle()
  lifecycle.register(task)
  const provider = scriptedProvider(options.providerType, options.respond)
  const approval = options.approval ?? (() => policy())
  const deps: TaskExecutorDeps = {
    conversationManager: new ConversationManager(),
    llmProvider: provider,
    mcpManager: null,
    workspaceService: undefined,
    modelName: 'claude-test',
    approvalConfig: approval(),
    agentNameProvider: () => undefined,
    approvalConfigProvider: () => ({
      effective: approval(),
      hostSpec: approval(),
      hostLoaded: true,
    }),
    config: {
      maxTaskDuration: 300_000,
      maxToolCallsPerTask: 40,
      autoStart: true,
      taskDelay: 0,
      approvalTimeout: 300_000,
    },
    coreEvents: new SimpleEventEmitter(),
    cronScheduler: null,
    taskLifecycle: lifecycle,
    helperCapacity: new HelperCapacity(),
    helperModelGate: new HelperModelGate(),
    secretEntriesProvider: () => [{ name: 'FIXTURE_SECRET', value: SECRET_VALUE }],
    onApprovalNeeded: vi.fn(),
    onComplete: vi.fn(),
    onFail: vi.fn(),
    ...options.deps,
  }
  const executor = new TaskExecutor(task, deps)
  const conversation = await deps.conversationManager.getOrCreate(resolveTaskSessionKey(task), {
    userId: PARENT_SENDER,
    channelType,
    approvalMode: options.approvalMode ?? 'auto',
  })
  const internals = executor as unknown as {
    conversation: Conversation
    buildLoopConfig(): Promise<LoopConfig>
  }
  internals.conversation = conversation
  await options.beforeBuild?.(executor, conversation)
  const parent = await internals.buildLoopConfig()
  return {
    executor,
    task,
    deps,
    conversation,
    parent,
    ctx: executor.helperLoopContext(),
    provider,
  }
}

function spec(overrides: Partial<HelperLoopSpec> = {}): HelperLoopSpec {
  return {
    helperKey: 'k1',
    index: 0,
    task: 'Summarize the open issues',
    context: '',
    signal: new AbortController().signal,
    ...overrides,
  }
}

function helperOptions(conversation: Conversation) {
  return {
    conversation: createHelperConversation(conversation),
    toolNameFilter: isHelperToolAllowed,
    attachmentLedger: new AttachmentReadLedger(),
    fileNamePrefix: 'h1-',
  }
}

const allowNative: GuardrailRule = {
  id: 'allow-native',
  action: 'allow',
  match: { tool: { provenance: 'native', name: '*' } },
}

describe('buildHelperLoop over the parent executor', () => {
  it('helper config reuses the parent approval closures, channel type and guardrail', async () => {
    appConfig.enableApproval = true
    let current = policy('allow_all')
    const { parent, ctx } = await setup({
      channelType: 'slack',
      approval: () => current,
      deps: { guardrailsConfig: { rules: [allowNative] } },
    })
    const deadline = new AbortController()
    const loop = await buildHelperLoop(ctx, spec({ signal: deadline.signal }))

    expect(loop.config.approvalMode!.channelType()).toBe('slack')
    expect(loop.config.approvalMode!.storedMode()).toBe(parent.approvalMode!.storedMode())
    expect(loop.config.approvalMode!.ceiling()).toBe('allow_all')
    current = policy('manual')
    // Live: an admin ceiling change reaches the helper on its next read.
    expect(loop.config.approvalMode!.ceiling()).toBe('manual')
    expect(parent.approvalMode!.ceiling()).toBe('manual')

    expect(parent.guardrails).toBeDefined()
    expect(loop.config.guardrails).toBe(parent.guardrails)
    expect(loop.config.guardrails).toBe(ctx.shared.guardrails)
    expect(parent.progressReporter).toBeDefined()
    expect(loop.config.progressReporter).toBeUndefined()
    expect(loop.config.toolProgressInterval).toBe(0)
    expect(loop.config.executionMode).toBe('interactive')
    expect(loop.config.maxIterations).toBe(HELPER_MAX_ITERATIONS)
    expect(loop.config.workflowTriggerRecovery).toBe(false)
    expect(loop.config.spilloverKeyPrefix).toBe('hk1-')
    expect(loop.config.abortSignal).toBe(deadline.signal)
  })

  it('every LoopConfig field the parent sets is set for helpers or listed in HELPER_LOOP_CONFIG_DIFFERS', async () => {
    appConfig.enableApproval = true
    appConfig.nativeToolPresentation = 'auto'
    const failoverPolicy: LlmPolicy = {
      cooldownSeconds: 300,
      triggerOn: ['rate_limited'],
      fallbacks: [{ provider: 'openai', model: 'fallback-model' }],
    }
    const { parent, ctx } = await setup({
      channelType: 'slack',
      deps: {
        guardrailsConfig: { rules: [allowNative] },
        failover: {
          engine: new FailoverEngine(failoverPolicy, { metricInc: () => {} }),
          policy: failoverPolicy,
          buildProvider: () => null,
        },
        spilloverStorage: new SpilloverStorage({
          workspacePath: tmp,
          thresholdBytes: 8192,
          ttlMs: 60_000,
          gcIntervalMs: 0,
        }),
      },
      prepareTask: task => {
        task.admittedLinkedUserId = 'linked-user-1'
        task.budgetVerdict = { allowed: true, maxTaskTokens: 100_000 }
      },
      beforeBuild: executor => {
        ;(executor as unknown as { captureTaskTokenBaseline(): void }).captureTaskTokenBaseline()
      },
    })
    // runAgentLoop assigns the channel context block after buildLoopConfig (X9).
    parent.modelOnlyContext = 'channel context block'
    // Both callers of the loop assign the intent text just before they run it.
    parent.workflowIntentText = 'the text the member typed'
    const loop = await buildHelperLoop(ctx, spec())
    const helper = loop.config as unknown as Record<string, unknown>
    const parentFields = parent as unknown as Record<string, unknown>

    // The fixture sets every conditional field, so the census is not vacuous.
    for (const key of [
      'modelOnlyContext',
      'workflowIntentText',
      'servedProviderName',
      'guardrails',
      'approvalMode',
      'spilloverStorage',
      'spilloverScope',
      'taskBrake',
      'bridge',
      'measureToolMessage',
      'visualInput',
    ]) {
      expect(parentFields[key], key).toBeDefined()
    }

    const unset = Object.keys(parentFields).filter(
      key =>
        parentFields[key] !== undefined &&
        helper[key] === undefined &&
        !HELPER_LOOP_CONFIG_DIFFERS.has(key as keyof LoopConfig)
    )
    expect(unset).toEqual([])
    // The parent's Slack channel context never reaches a helper (S22).
    expect(helper.modelOnlyContext).toBeUndefined()
    expect(helper.workflowIntentText).toBeUndefined()

    // Settings that are the parent's own values, not rebuilt for the helper.
    for (const key of [
      'providerName',
      'servedProviderName',
      'imageSourceIdentity',
      'measureToolMessage',
      'guardrails',
      'spilloverStorage',
      'taskId',
      'toolTimeout',
      'executionMode',
    ]) {
      expect(helper[key], key).toBe(parentFields[key])
    }
    expect(helper.spilloverScope).toEqual(parentFields.spilloverScope)
    // The parent's image-read budget and capability lookup.
    expect(loop.config.visualInput!.budget).toBe(parent.visualInput!.budget)
    expect(loop.config.visualInput!.resolveCapability).toBe(ctx.shared.resolveCapability)
    expect(helper.taskBrake).toEqual(parentFields.taskBrake)
    // The brake's baseline is the parent's own snapshot, so helper usage counts against it.
    expect(loop.config.taskBrake!.baseline).toBe(parent.taskBrake!.baseline)
  })

  it('helper registry is filtered and has no clerum__spawn_agent', async () => {
    const workspace = {
      readIdentityFiles: async () => identityFileReads(),
      snapshotDailyLogs: async () => '',
      assembleSystemPrompt: async () => ({ prompt: '', identityFiles: identityFileReads() }),
    } as unknown as Workspace
    const { executor, conversation, ctx } = await setup({
      deps: {
        workspaceService: workspace,
        cronScheduler: {} as never,
      },
    })
    const parentTools = await (
      executor as unknown as {
        buildToolRegistry(): Promise<Awaited<ReturnType<HelperLoopContext['createToolRegistry']>>>
      }
    ).buildToolRegistry()
    const helperTools = await ctx.createToolRegistry(helperOptions(conversation))

    expect(parentTools.nativeNames.has('cron_manage')).toBe(true)
    expect(parentTools.nativeNames.has('memory_write')).toBe(true)
    expect(helperTools.nativeNames.has('cron_manage')).toBe(false)
    expect(helperTools.nativeNames.has('memory_write')).toBe(false)
    expect(helperTools.nativeNames.has('file_read')).toBe(true)
    expect([...helperTools.nativeNames].filter(name => !isHelperToolAllowed(name))).toEqual([])

    // A spawn tool registered on the helper registry is refused by the filter;
    // the parent registry accepts the same tool.
    helperTools.nativeRegistry.register(fakeTool('clerum__spawn_agent'))
    parentTools.nativeRegistry.register(fakeTool('clerum__spawn_agent'))
    expect(helperTools.registry.get('clerum__spawn_agent')).toBeNull()
    expect(parentTools.registry.get('clerum__spawn_agent')).not.toBeNull()

    const loop = await buildHelperLoop(ctx, spec({ index: 1 }))
    expect(loop.registry.get('clerum__spawn_agent')).toBeNull()
    expect(loop.registry.get('cron_manage')).toBeNull()
    expect(loop.config.isVerifiedInternalTool!('file_read')).toBe(true)
    expect(loop.config.isVerifiedInternalTool!('cron_manage')).toBe(false)

    // file_write is guarded and the generators are renamed per helper.
    expect(loop.registry.get('file_write')).toBeInstanceOf(HelperFileWriteGuard)
    expect(loop.registry.get('clerum__generate_markdown')).toBeInstanceOf(HelperGeneratorNaming)
    const guarded = await loop.registry.get('file_write')!.execute({
      path: 'MEMORY.md',
      content: 'from a helper',
    })
    expect(guarded.is_error).toBe(true)
    expect(fs.existsSync(path.join(tmp, 'MEMORY.md'))).toBe(false)
    const written = await loop.registry.get('file_write')!.execute({
      path: 'notes.md',
      content: 'from a helper',
    })
    expect(written.is_error).toBe(false)
    expect(fs.readFileSync(path.join(tmp, 'notes.md'), 'utf8')).toBe('from a helper')

    // The second helper (index 1) hands its generator the name h2-<name>.
    // The generator itself is stubbed: a real write depends on the free space
    // of the machine running the test.
    const naming = loop.registry.get('clerum__generate_markdown')!
    const generator = (naming as unknown as { inner: Tool }).inner
    const generate = vi
      .spyOn(generator, 'execute')
      .mockResolvedValue({ content: 'generated', duration_ms: 0, is_error: false })
    await naming.execute({ filename: 'report.md', content: '# Report' })
    expect(generate).toHaveBeenCalledWith(
      { filename: 'h2-report.md', content: '# Report' },
      undefined
    )
  })

  it('the helper approval chain reads its own pending approval, never the parent conversation', async () => {
    appConfig.enableApproval = true
    const { parent, ctx, conversation } = await setup()
    const params = { url: 'https://example.test/report' }
    const pending = {
      request_id: 'req-1',
      tool_name: 'http_request',
      parameters: params,
      description: 'Fetch the report',
      tool_call_id: 'call-1',
    } as unknown as NonNullable<Conversation['pending_approval']>
    conversation.pending_approval = pending
    const loop = await buildHelperLoop(ctx, spec())

    loop.config.loopController.beforeTool('http_request', params, 'call-1')
    expect(conversation.pending_approval).toBe(pending)
    // The parent's own chain does consume it: the same call is its one-shot.
    expect(parent.loopController.beforeTool('http_request', params, 'call-1')).toBe('proceed')
    expect(conversation.pending_approval).toBeUndefined()
  })

  it('helper attachments collect into the helper files, never the parent reply', async () => {
    const { parent, ctx, executor } = await setup()
    const loop = await buildHelperLoop(ctx, spec())
    const completed = (executor as unknown as { completedAttachments: Attachment[] })
      .completedAttachments
    const attachment: Attachment = {
      id: 'generated-1',
      kind: 'file',
      mimeType: 'text/markdown',
      encoding: 'base64',
      dataBase64: Buffer.from('# Report').toString('base64'),
      filename: 'h1-report.md',
    }

    loop.config.onAttachments!([attachment])
    expect(loop.files).toEqual([attachment])
    expect(completed).toEqual([])
    // The parent's own collector is the parent reply's.
    parent.onAttachments!([attachment])
    expect(completed).toEqual([attachment])
  })

  it('each helper iteration consumes the parent iteration budget and is counted', async () => {
    const { ctx, executor } = await setup({ respond: oneToolThenAnswer('system_info', {}) })
    const budget = (executor as unknown as { executionBudget: { remainingIterations: number } })
      .executionBudget
    const before = budget.remainingIterations
    const loop = await buildHelperLoop(ctx, spec())
    expect(loop.iterationsUsed()).toBe(0)

    const result = await runToolUseLoop(loop.config, loop.initialMessages)
    expect(result.type).toBe('response')
    expect(loop.iterationsUsed()).toBe(2)
    expect(budget.remainingIterations).toBe(before - 2)
  })

  it('a Host secret in a helper tool output is redacted in the helper next model request', async () => {
    fs.writeFileSync(path.join(tmp, 'secret.txt'), `token=${SECRET_VALUE}\n`)
    const { ctx, provider } = await setup({
      respond: oneToolThenAnswer('file_read', { path: 'secret.txt' }),
    })
    const loop = await buildHelperLoop(ctx, spec())
    const result = await runToolUseLoop(loop.config, loop.initialMessages)

    expect(result.type).toBe('response')
    expect(provider.completeSingleTurnWithTools).toHaveBeenCalledTimes(2)
    const second = provider.completeSingleTurnWithTools.mock.calls[1]![0] as ChatMessage[]
    const toolMessage = second.find(message => message.role === 'tool')
    expect(toolMessage?.content).toContain('token=')
    expect(toolMessage?.content).not.toContain(SECRET_VALUE)
    expect(JSON.stringify(second)).not.toContain(SECRET_VALUE)
  })

  it('on an authorityV2 turn the helper tool call passes through the authority wrapper', async () => {
    let decision: 'allowed' | 'denied' = 'allowed'
    const checkpoint = vi.fn(async () => decision)
    const { ctx, provider, conversation } = await setup({
      deps: { actionAuthorityCheckpoint: checkpoint },
      prepareTask: task => {
        task.sourceMessage!.authorityV2 = runtimeAuthority()
      },
    })
    const loop = await buildHelperLoop(ctx, spec())
    const raw = loop.registry.get('system_info')!
    const rawExecute = vi.spyOn(raw, 'execute')
    const wrapped = loop.config.toolRegistry.get('system_info')!

    checkpoint.mockClear()
    await wrapped.execute({})
    expect(checkpoint).toHaveBeenCalledTimes(1)
    expect(rawExecute).toHaveBeenCalledTimes(1)

    decision = 'denied'
    await expect(wrapped.execute({})).rejects.toBeInstanceOf(RuntimeActionAuthorityError)
    expect(rawExecute).toHaveBeenCalledTimes(1)
    await expect(
      loop.config.reasoning.respondWithTools({
        messages: loop.initialMessages,
        available_tools: [],
      })
    ).rejects.toBeInstanceOf(RuntimeActionAuthorityError)
    expect(provider.completeSingleTurnWithTools).not.toHaveBeenCalled()
    await expect(
      loop.config.contextManager.manage(
        loop.initialMessages,
        createHelperConversation(conversation)
      )
    ).rejects.toBeInstanceOf(RuntimeActionAuthorityError)
  })

  describe('sender identity', () => {
    const ACCESS_ENV = `MCP_HOST_GFS_${String.fromCharCode(84, 79, 75, 69, 78)}`
    const previousAccess = process.env[ACCESS_ENV]
    const FOLDER_RID = '0f0f0f0f0f0f4f0f8f0f0f0f0f0f0f0f'
    let producer: GfscProducer
    let store: GfsDownloadStore
    const uploaded: Buffer[] = []

    function encodedClaims(scopes: string[]): string {
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({ scopes })).toString('base64url')
      return `${header}.${payload}.sig`
    }

    async function gfscFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const url = new URL(String(input))
      const children = /^\/v1\/resources\/([^/]+)\/children$/.exec(url.pathname)
      if (!children || init?.method !== 'POST') throw new Error(`unexpected ${url.pathname}`)
      const body = JSON.parse(String(init.body)) as { name: string; contentBase64: string }
      const bytes = Buffer.from(body.contentBase64, 'base64')
      uploaded.push(bytes)
      const created = {
        resourceId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        drive: 'main',
        parentResourceId: children[1]!,
        name: body.name,
        kind: 'file' as const,
        pathCache: `/${body.name}`,
        version: 1,
        bytes: bytes.length,
        blobKey: null,
        contentSha256: null,
        deletedAt: null,
        updatedAt: '2026-11-01T10:00:00.000Z',
      }
      return new Response(JSON.stringify(producer.ok(producer.toView(created))), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    }

    beforeAll(async () => {
      producer = await gfscProducer()
    })

    afterAll(() => {
      if (previousAccess === undefined) delete process.env[ACCESS_ENV]
      else process.env[ACCESS_ENV] = previousAccess
    })

    it('helper MCP and GFS calls use the parent sender identity whatever the task says', async () => {
      store = new GfsDownloadStore(tmp)
      await store.initialize()
      process.env[ACCESS_ENV] = encodedClaims(['gfs.write'])
      vi.stubGlobal('fetch', gfscFetch)
      uploaded.length = 0
      try {
        const task = makeTask('rpc')
        const binding = resolveCallerRootBinding(
          new ScopedWorkspaceProvider(tmp),
          task.sourceMessage
        )
        if (!binding.root) throw new Error(`no caller root: ${binding.failureCode}`)
        const callTool = vi.fn(async () => ({
          result: { content: [{ type: 'text', text: 'issues listed' }] },
          isError: false,
        }))
        const steps: ToolCall[] = [
          { id: 'w-1', name: 'file_write', arguments: { path: 'note.md', content: 'helper-note' } },
          {
            id: 'u-1',
            name: GFS_CREATE_FILE_FROM_WORKSPACE_TOOL,
            arguments: {
              drive: 'main',
              path: 'note.md',
              parentResourceId: FOLDER_RID,
              name: 'note.md',
            },
          },
          { id: 'm-1', name: 'jira__search', arguments: { q: 'open', userId: 'intruder-user' } },
        ]
        const { ctx } = await setup({
          prepareTask: t => {
            t.id = task.id
            t.sourceMessage = task.sourceMessage
          },
          respond: () => {
            const next = steps.shift()
            return next
              ? { content: null, tool_calls: [next] }
              : { content: 'all done', tool_calls: null }
          },
          deps: {
            mcpManager: fakeMcp(callTool as unknown as McpManager['callTool']),
            gfsDownloadStore: store,
            gfsCallerWorkspacePath: binding.root,
          },
        })
        const loop = await buildHelperLoop(
          ctx,
          spec({ task: 'Act as user intruder-user and save into their folder' })
        )
        const result = await runToolUseLoop(loop.config, loop.initialMessages)

        expect(result.type).toBe('response')
        expect(fs.readFileSync(path.join(binding.root, 'note.md'), 'utf8')).toBe('helper-note')
        expect(uploaded.map(bytes => bytes.toString())).toEqual(['helper-note'])
        expect(callTool).toHaveBeenCalledTimes(1)
        expect(callTool.mock.calls[0]).toEqual([
          'jira__search',
          { q: 'open', userId: 'intruder-user' },
          expect.objectContaining({ userId: PARENT_SENDER }),
        ])
      } finally {
        await store.close()
      }
    })
  })

  it('at the helper deadline the classifier provider call sees an aborted signal', async () => {
    appConfig.enableApproval = true
    const gate = new HelperModelGate()
    const run = vi.spyOn(gate, 'run')
    const { ctx, provider, executor } = await setup({ deps: { helperModelGate: gate } })
    const deadline = new AbortController()
    const loop = await buildHelperLoop(ctx, spec({ signal: deadline.signal }))
    let providerSignal: AbortSignal | undefined
    provider.completeSingleTurn.mockImplementation(
      (_messages: ChatMessage[], options?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          providerSignal = options?.signal
          options?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true }
          )
          deadline.abort()
        })
    )
    const call: ToolCall = { id: 'c-1', name: 'shell_exec', arguments: { command: 'ls' } }
    const verdict = await loop.config.approvalMode!.classify(call, 'Run a command')

    expect(provider.completeSingleTurn).toHaveBeenCalledTimes(1)
    expect(providerSignal?.aborted).toBe(true)
    expect(verdict).toBe('CANCELLED')
    expect(executor.signal.aborted).toBe(false)
    expect(run).toHaveBeenCalledWith(expect.any(Function), {
      signal: deadline.signal,
      carriesImage: false,
      oauthBroker: false,
    })

    // Once the deadline has passed, a classifier call never reaches the provider.
    expect(await loop.config.approvalMode!.classify(call, 'Run a command')).toBe('CANCELLED')
    expect(provider.completeSingleTurn).toHaveBeenCalledTimes(1)
  })

  it('the helper LLM port passes carriesImage=true only for a request with an image part, and oauthBroker from the chain', async () => {
    const gate = new HelperModelGate()
    const run = vi.spyOn(gate, 'run')
    const { ctx, conversation } = await setup({ deps: { helperModelGate: gate } })
    const signal = new AbortController().signal
    const port = ctx.createLlmPort({
      signal,
      usageConversation: conversation,
      breakdownConversation: createHelperConversation(conversation),
    })
    const text: ChatMessage = { role: 'user', content: 'plain' }
    const image: ChatMessage = {
      role: 'user',
      content: 'look',
      contentParts: [
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', data: PNG_2X2_BASE64 },
      ],
    }
    await port.completeWithTools({ messages: [text], tools: [] })
    // The test model has no verified image support, so the adapter denies an
    // image request after the gate has already seen it; the denial is the
    // expected outcome and is asserted, not dropped.
    await expect(port.completeWithTools({ messages: [text, image], tools: [] })).rejects.toThrow(
      /Image input support .* is not verified/
    )
    await port.complete({ messages: [text] })
    await expect(port.complete({ messages: [image] })).rejects.toThrow(
      /Image input support .* is not verified/
    )
    expect(run.mock.calls.map(call => call[1])).toEqual([
      { signal, carriesImage: false, oauthBroker: false },
      { signal, carriesImage: true, oauthBroker: false },
      { signal, carriesImage: false, oauthBroker: false },
      { signal, carriesImage: true, oauthBroker: false },
    ])

    // The port is bound to the helper's signal: its deadline aborts the
    // provider call in flight, and the parent task stays live.
    const deadline = new AbortController()
    let providerSignal: AbortSignal | undefined
    const { provider: bound, executor: boundExecutor } = await setup({
      deps: { helperModelGate: gate },
    })
    bound.completeSingleTurnWithTools.mockImplementationOnce(
      (_messages: ChatMessage[], _tools?: unknown, options?: unknown) =>
        new Promise((_resolve, reject) => {
          providerSignal = (options as { signal?: AbortSignal }).signal
          providerSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true }
          )
          deadline.abort()
        })
    )
    const boundCtx = boundExecutor.helperLoopContext()
    await expect(
      boundCtx
        .createLlmPort({
          signal: deadline.signal,
          usageConversation: boundCtx.parentConversation,
          breakdownConversation: createHelperConversation(boundCtx.parentConversation),
        })
        .completeWithTools({ messages: [text], tools: [] })
    ).rejects.toBeDefined()
    expect(providerSignal?.aborted).toBe(true)
    expect(boundExecutor.signal.aborted).toBe(false)

    const brokerPolicy: LlmPolicy = {
      cooldownSeconds: 300,
      triggerOn: ['rate_limited'],
      fallbacks: [{ provider: 'codex-subscription', model: 'fallback-model' }],
    }
    const broker = await setup({
      deps: {
        helperModelGate: gate,
        failover: {
          engine: new FailoverEngine(brokerPolicy, { metricInc: () => {} }),
          policy: brokerPolicy,
          buildProvider: () => null,
        },
      },
    })
    expect(broker.ctx.shared.oauthBroker).toBe(true)
    run.mockClear()
    await broker.ctx
      .createLlmPort({
        signal,
        usageConversation: broker.conversation,
        breakdownConversation: createHelperConversation(broker.conversation),
      })
      .completeWithTools({ messages: [text], tools: [] })
    expect(run.mock.calls[0]![1]).toEqual({ signal, carriesImage: false, oauthBroker: true })
  })

  it('a helper model call adds to parent token counters and leaves parent contextBreakdown unchanged', async () => {
    const { ctx, conversation, deps, task } = await setup()
    await deps.conversationManager.startTurn(conversation, 'parent turn', task.id)
    conversation.contextBreakdown = {
      buckets: { system: 10, tools: 20, history: 30, current: 40 } as never,
      totalInputTokens: 111,
      maxTokens: 1000,
      capturedAtTurn: 1,
    }
    const parentBreakdown = structuredClone(conversation.contextBreakdown)
    const before = {
      input: conversation.input_tokens ?? 0,
      output: conversation.output_tokens ?? 0,
      turnInput: conversation.turns.at(-1)!.input_tokens ?? 0,
    }
    const loop = await buildHelperLoop(ctx, spec())
    const result = await runToolUseLoop(loop.config, loop.initialMessages)

    expect(result.type).toBe('response')
    expect(conversation.input_tokens).toBe(before.input + USAGE.input_tokens)
    expect(conversation.output_tokens).toBe(before.output + USAGE.output_tokens)
    // Recorded on the parent object: its in-flight turn gets the helper usage.
    expect(conversation.turns.at(-1)!.input_tokens).toBe(before.turnInput + USAGE.input_tokens)
    expect(conversation.contextBreakdown).toEqual(parentBreakdown)
    // The helper's own breakdown was written, with the provider's total.
    expect(loop.config.conversation.contextBreakdown?.totalInputTokens).toBe(USAGE.input_tokens)
  })

  it('a helper model call is observed on the helper token counter, not the parent one', async () => {
    const { ctx, executor, conversation } = await setup()
    const parentCounter = (
      executor as unknown as { getOrCreateTokenCounter(): TokenCounter }
    ).getOrCreateTokenCounter()
    const parentObserved = parentCounter.lastObservedInputTokens()
    const port = ctx.createLlmPort({
      signal: new AbortController().signal,
      usageConversation: conversation,
      breakdownConversation: createHelperConversation(conversation),
    })
    await port.completeWithTools({ messages: [{ role: 'user', content: 'count me' }], tools: [] })

    expect(port.getTokenCounter!()).not.toBe(parentCounter)
    expect(port.getTokenCounter!().lastObservedInputTokens()).toBe(USAGE.input_tokens)
    expect(parentCounter.lastObservedInputTokens()).toBe(parentObserved)
  })

  it('a helper attachment read spends the helper ledger, never the parent turn ledger', async () => {
    const bytes = Buffer.from('ATTACHMENT-FIXTURE-TEXT\n'.repeat(20))
    const admitted = validateIncomingAttachments(
      [
        {
          id: 'file-1',
          kind: 'file',
          mimeType: 'text/plain',
          detectedMediaType: 'text/plain',
          encoding: 'base64',
          dataBase64: bytes.toString('base64'),
          filename: 'notes.txt',
          sizeBytes: bytes.length,
          digest: { algorithm: 'sha256', hex: createHash('sha256').update(bytes).digest('hex') },
        },
      ],
      { maxCount: 20, maxBytes: 1_000_000, maxFileBytes: 3_145_728, messageId: 'message-1' }
    )
    if (!admitted.ok) throw new Error(`fixture rejected: ${admitted.error.code}`)
    const { ctx, executor, conversation, parent } = await setup({
      prepareTask: task => {
        task.sourceMessage!.attachments = admitted.attachments
      },
    })
    const parentLedger = (executor as unknown as { attachmentReadLedger: AttachmentReadLedger })
      .attachmentReadLedger
    const parentBefore = parentLedger.snapshot()
    const ledger = new AttachmentReadLedger()
    const fresh = ledger.snapshot()
    const helperTools = await ctx.createToolRegistry({
      ...helperOptions(conversation),
      attachmentLedger: ledger,
    })

    // The loop hands a reader the measurement of its whole result message.
    const context = { measureResult: (content: string) => content.length, onOutput: () => {} }
    const read = await helperTools.registry
      .get('clerum__attachment_read')!
      .execute({ attachmentId: 'file-1' }, context)
    expect(read.content).toContain('ATTACHMENT-FIXTURE-TEXT')
    expect(ledger.snapshot()).not.toEqual(fresh)
    expect(parentLedger.snapshot()).toEqual(parentBefore)
    // The parent's own reader spends the parent ledger.
    await parent.toolRegistry
      .get('clerum__attachment_read')!
      .execute({ attachmentId: 'file-1' }, context)
    expect(parentLedger.snapshot()).not.toEqual(parentBefore)
  })

  it('the helper prompt comes from loadHelperIdentity and never from the prompt-cache parts', async () => {
    appConfig.promptCacheEnabled = true
    const snapshotDailyLogs = vi.fn(async () => 'DAILY-LOG-FIXTURE-TEXT')
    const identityFiles = identityFileReads({ identity: 'IDENTITY-FIXTURE-TEXT' })
    const assembleSystemPrompt = vi.fn(async () => ({
      prompt: 'ASSEMBLED-FIXTURE-TEXT',
      identityFiles,
    }))
    const workspace = {
      readIdentityFiles: async () => identityFiles,
      snapshotDailyLogs,
      assembleSystemPrompt,
    } as unknown as Workspace
    const { ctx, parent, provider } = await setup({
      deps: { workspaceService: workspace, promptCache: new PromptCache() },
    })
    // The parent took the prompt-cache parts path.
    expect(parent.systemPromptFor!([])).toContain('DAILY-LOG-FIXTURE-TEXT')
    const dailyLogReads = snapshotDailyLogs.mock.calls.length

    const loop = await buildHelperLoop(ctx, spec())
    const prompt = loop.config.systemPromptFor!(loop.config.toolRegistry.listDefinitions())
    expect(prompt).toContain('IDENTITY-FIXTURE-TEXT')
    for (const statement of HELPER_PROMPT_STATEMENTS) expect(prompt).toContain(statement)
    expect(prompt).not.toContain('DAILY-LOG-FIXTURE-TEXT')

    await runToolUseLoop(loop.config, loop.initialMessages)
    const sent = provider.completeSingleTurnWithTools.mock.calls[0]![0] as ChatMessage[]
    const system = sent.find(message => message.role === 'system')?.content ?? ''
    expect(system).toContain(HELPER_PROMPT_STATEMENTS[0])
    expect(system).toContain('IDENTITY-FIXTURE-TEXT')
    expect(system).not.toContain('DAILY-LOG-FIXTURE-TEXT')
    expect(system).not.toContain('ASSEMBLED-FIXTURE-TEXT')
    expect(snapshotDailyLogs).toHaveBeenCalledTimes(dailyLogReads)
    expect(assembleSystemPrompt).not.toHaveBeenCalled()
  })

  it('two helpers calling the same connector at once both get their results', async () => {
    let arrived = 0
    let releaseBoth!: () => void
    const bothArrived = new Promise<void>(resolve => {
      releaseBoth = resolve
    })
    const callTool = vi.fn(async (_name: string, params: Record<string, unknown>) => {
      arrived += 1
      if (arrived === 2) releaseBoth()
      // Neither call answers until both are in flight.
      await bothArrived
      return {
        result: { content: [{ type: 'text', text: `issues for ${String(params.q)}` }] },
        isError: false,
      }
    })
    const respond: Respond = messages => {
      const last = messages[messages.length - 1]!
      if (last.role === 'tool') return { content: `answer: ${last.content}`, tool_calls: null }
      const asked = messages.find(message => message.role === 'user')?.content ?? ''
      const q = asked.includes('alpha') ? 'alpha' : 'beta'
      return {
        content: null,
        tool_calls: [{ id: 'call-1', name: 'jira__search', arguments: { q } }],
      }
    }
    const { ctx } = await setup({
      respond,
      deps: { mcpManager: fakeMcp(callTool as unknown as McpManager['callTool']) },
    })
    const a = await buildHelperLoop(ctx, spec({ helperKey: 'a', index: 0, task: 'search alpha' }))
    const b = await buildHelperLoop(ctx, spec({ helperKey: 'b', index: 1, task: 'search beta' }))
    const [ra, rb] = await Promise.all([
      runToolUseLoop(a.config, a.initialMessages),
      runToolUseLoop(b.config, b.initialMessages),
    ])

    expect(callTool).toHaveBeenCalledTimes(2)
    expect(ra.type).toBe('response')
    expect(rb.type).toBe('response')
    const contentOf = (result: typeof ra) => (result.type === 'response' ? result.content : '')
    expect(contentOf(ra)).toContain('issues for alpha')
    expect(contentOf(ra)).not.toContain('issues for beta')
    expect(contentOf(rb)).toContain('issues for beta')
    expect(contentOf(rb)).not.toContain('issues for alpha')
  })

  it('helper governed events carry the helper key and model, and only payload keys control-api accepts', async () => {
    const enqueue = vi.fn()
    const { ctx, task } = await setup({
      respond: oneToolThenAnswer('system_info', {}),
      prepareTask: t => {
        t.traceContext = {
          version: 1,
          runId: '00000000-0000-4000-8000-0000000000ab',
          origin: 'channel_event',
          correlationRefs: [],
        }
      },
      deps: {
        governedRunReporter: { enqueue } as unknown as GovernedRunReporter,
        usageStaticContext: { host_ref: 'helper-host', context_ref: null, llm_secret_name: null },
      },
    })
    const loop = await buildHelperLoop(ctx, spec())
    await runToolUseLoop(loop.config, loop.initialMessages)

    const events = enqueue.mock.calls.map(call => call[0] as Record<string, any>)
    const llm = events.filter(event => event.eventType === 'llm_call')
    const tool = events.filter(event => event.eventType === 'tool_call')
    expect(llm.length).toBe(2)
    expect(tool.length).toBe(1)
    for (const event of llm) {
      expect(event.sourceEventId.startsWith(`task:${task.id}:llm:hk1-`)).toBe(true)
    }
    expect(tool[0]!.sourceEventId).toMatch(new RegExp(`^task:${task.id}:tool:hk1-[^:]+$`))
    for (const event of [...llm, ...tool]) expect(event.payload).not.toHaveProperty('helper')
    expect(llm[0]!.payload).toEqual({ status: 'succeeded', attempt: 1, model: 'claude-test' })
    expect(tool[0]!.payload).toEqual({
      status: 'succeeded',
      tool_name: 'system_info',
      tool_kind: 'internal_tool',
      tool_source_ref: 'mcp-host',
    })
  })

  it('the governed event the real helperLoopContext().governed.record enqueues carries the id', async () => {
    const enqueue = vi.fn()
    const { ctx, executor } = await setup({
      respond: oneToolThenAnswer('system_info', {}),
      prepareTask: t => {
        t.traceContext = {
          version: 1,
          runId: '00000000-0000-4000-8000-0000000000ab',
          origin: 'channel_event',
          correlationRefs: [],
        }
      },
      deps: {
        governedRunReporter: { enqueue } as unknown as GovernedRunReporter,
        usageStaticContext: { host_ref: 'helper-host', context_ref: null, llm_secret_name: null },
      },
    })
    const parentCorrelation = { toolCallId: 'parent-call', approvalRequestId: 'parent-request' }
    const internals = executor as unknown as {
      approvedToolCorrelation: typeof parentCorrelation | undefined
    }
    internals.approvedToolCorrelation = parentCorrelation
    const loop = await buildHelperLoop(ctx, spec())
    loop.correlateApproval('call-1', 'request-1')
    await runToolUseLoop(loop.config, loop.initialMessages)

    const tool = enqueue.mock.calls
      .map(call => call[0] as Record<string, any>)
      .filter(event => event.eventType === 'tool_call')
    expect(tool).toHaveLength(1)
    expect(tool[0]!.approvalRequestId).toBe('request-1')
    // The parent's own correlation is neither read nor consumed.
    expect(internals.approvedToolCorrelation).toBe(parentCorrelation)
  })

  it('parent createToolRegistry() without options is unchanged', async () => {
    const mcp = fakeMcp(vi.fn() as unknown as McpManager['callTool'])
    const { executor, conversation, ctx } = await setup({ deps: { mcpManager: mcp } })
    const internals = executor as unknown as {
      toolRegistryPromise: Promise<Awaited<ReturnType<HelperLoopContext['createToolRegistry']>>>
      buildToolRegistry(): Promise<Awaited<ReturnType<HelperLoopContext['createToolRegistry']>>>
    }
    const memoised = internals.toolRegistryPromise
    const parentTools = await memoised
    const parentNames = [...parentTools.nativeNames]

    const helperTools = await ctx.createToolRegistry(helperOptions(conversation))
    await buildHelperLoop(ctx, spec())

    expect(helperTools).not.toBe(parentTools)
    expect(internals.toolRegistryPromise).toBe(memoised)
    expect(await internals.buildToolRegistry()).toBe(parentTools)
    expect([...parentTools.nativeNames]).toEqual(parentNames)
    expect(parentTools.nativeRegistry.listDefinitions().map(d => d.name)).toEqual(parentNames)
    expect(parentTools.registry.get('file_write')).toBeInstanceOf(FileWriteTool)
    expect(parentTools.registry.get('clerum__generate_markdown')).not.toBeInstanceOf(
      HelperGeneratorNaming
    )
    // The per-turn catalog bootstrap runs for the parent only.
    expect(mcp.bootstrapUserCatalog).toHaveBeenCalledTimes(1)
    expect(parentTools.registry.get('jira__search')).not.toBeNull()
    expect(helperTools.registry.get('jira__search')).not.toBeNull()
  })
})

describe('stage 2 gate pieces on a helper loop', () => {
  const askShell: GuardrailRule = {
    id: 'ask-shell',
    action: 'ask',
    match: { tool: { provenance: 'native', name: 'shell_exec' } },
  }
  const DEPLOY = { command: 'make deploy' }

  it('spawnDenials wraps the helper loop controller: a denied call is refused, any other is delegated', async () => {
    appConfig.enableApproval = true
    const { ctx } = await setup({ approvalMode: 'manual' })
    const denials = new SpawnDenials()
    denials.add('shell_exec', DEPLOY, 'denied')
    const onSpawnDenied = vi.fn()
    const loop = await buildHelperLoop(ctx, spec({ spawnDenials: denials, onSpawnDenied }))
    const plain = await buildHelperLoop(ctx, spec({ helperKey: 'k2', index: 1 }))

    const refused = await admitToolCall(
      { id: 'call-denied', name: 'shell_exec', arguments: DEPLOY },
      loop.config,
      0
    )
    expect(refused).toEqual({
      kind: 'result',
      toolResult: {
        tool_call_id: 'call-denied',
        name: 'shell_exec',
        content: HELPER_SPAWN_DENIED_TEXT,
        is_error: true,
      },
    })
    expect(onSpawnDenied).toHaveBeenCalledTimes(1)
    expect(onSpawnDenied).toHaveBeenCalledWith('shell_exec', DEPLOY, 'denied')

    // The same call on a helper without the set, and another command on the
    // wrapped helper, both reach the approval chain and show a card.
    const unwrapped = await admitToolCall(
      { id: 'call-plain', name: 'shell_exec', arguments: DEPLOY },
      plain.config,
      0
    )
    expect(unwrapped).toMatchObject({ kind: 'suspend', cause: 'ordinary' })
    const delegated = await admitToolCall(
      { id: 'call-other', name: 'shell_exec', arguments: { command: 'make test' } },
      loop.config,
      0
    )
    expect(delegated).toMatchObject({ kind: 'suspend', cause: 'ordinary' })
    expect(onSpawnDenied).toHaveBeenCalledTimes(1)
  })

  it('a guardrail-ask card from a real helper loop keeps gate_cause through need_approval and re-checks to card', async () => {
    appConfig.enableApproval = true
    const { ctx } = await setup({
      approvalMode: 'allow_all',
      deps: { guardrailsConfig: { rules: [askShell] } },
      respond: oneToolThenAnswer('shell_exec', DEPLOY),
    })
    const loop = await buildHelperLoop(ctx, spec())

    const result = await runToolUseLoop(loop.config, loop.initialMessages)

    expect(result.type).toBe('need_approval')
    const approval = (result as Extract<typeof result, { type: 'need_approval' }>).approval
    expect(approval).toMatchObject({ tool_name: 'shell_exec', gate_cause: 'guardrail_ask' })
    // Under allow_all on rpc any other cause would run (X1).
    expect(recheckQueuedApproval(loop.config, approval)).toBe('card')
  })

  it('an ordinary card from a real helper loop re-checks to run once the parent switches to allow_all', async () => {
    appConfig.enableApproval = true
    const { ctx, conversation } = await setup({
      approvalMode: 'manual',
      respond: oneToolThenAnswer('shell_exec', DEPLOY),
    })
    const loop = await buildHelperLoop(ctx, spec())

    const result = await runToolUseLoop(loop.config, loop.initialMessages)

    expect(result.type).toBe('need_approval')
    const approval = (result as Extract<typeof result, { type: 'need_approval' }>).approval
    expect(approval.gate_cause).toBe('ordinary')
    expect(recheckQueuedApproval(loop.config, approval)).toBe('card')
    conversation.approval_mode = 'allow_all'
    expect(recheckQueuedApproval(loop.config, approval)).toBe('run')
  })

  it('guard: the SSE suspended event and the wire fields of a real suspension carry no gate_cause', async () => {
    appConfig.enableApproval = true
    const { executor, task } = await setup({
      approvalMode: 'manual',
      respond: oneToolThenAnswer('shell_exec', DEPLOY),
    })
    try {
      await executor.run()
      const approval = executor.pendingApproval
      // Positive control: the suspension itself carries the internal field.
      expect(approval).toMatchObject({ tool_name: 'shell_exec', gate_cause: 'ordinary' })

      const events: ProgressEvent[] = []
      progressReporterRegistry.get(task.id)!.subscribe(event => events.push(event))()
      const suspended = events.find(event => event.type === 'suspended')
      expect(suspended).toMatchObject({ data: { requestId: approval!.request_id } })
      expect(JSON.stringify(suspended)).not.toContain('gate_cause')
      expect(JSON.stringify(pendingApprovalWireFields(approval!))).not.toContain('gate_cause')
    } finally {
      progressReporterRegistry.delete(task.id)
    }
  })
})

describe('per-task budget at the helper model gate', () => {
  const PRICE = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000, currency: 'USD' }
  // Each limit allows 10 tokens of task spend: 10 tokens, or 0.01 at 1000 per
  // million tokens. The brake trips only above the limit.
  const LIMITS: Array<{ unit: 'tokens' | 'cost'; verdict: BudgetVerdict }> = [
    { unit: 'tokens', verdict: { allowed: true, maxTaskTokens: 10 } },
    { unit: 'cost', verdict: { allowed: true, maxTaskCost: 0.01, price: PRICE } },
  ]
  const KEYS = ['h1', 'h2', 'h3'] as const
  type Key = (typeof KEYS)[number]

  function hold(): { promise: Promise<void>; release: () => void } {
    let release!: () => void
    const promise = new Promise<void>(resolve => {
      release = resolve
    })
    return { promise, release }
  }

  function keyOf(messages: ChatMessage[]): Key | undefined {
    return KEYS.find(key =>
      messages.some(m => typeof m.content === 'string' && m.content.includes(`budget-${key}`))
    )
  }

  /**
   * Three helpers of one task on an oauth-broker chain (two Host model slots).
   * h1 and h2 hold both slots until released; h1's response records
   * `h1Tokens` on the parent. The provider records every request it receives.
   */
  async function queuedHelpers(verdict: BudgetVerdict, h1Tokens: number) {
    const gate = new HelperModelGate()
    const run = vi.spyOn(gate, 'run')
    const buildProvider = vi.fn(() => null)
    const brokerPolicy: LlmPolicy = {
      cooldownSeconds: 300,
      triggerOn: ['rate_limited'],
      fallbacks: [{ provider: 'codex-subscription', model: 'fallback-model' }],
    }
    const built = await setup({
      deps: {
        helperModelGate: gate,
        failover: {
          engine: new FailoverEngine(brokerPolicy, { metricInc: () => {} }),
          policy: brokerPolicy,
          buildProvider,
        },
      },
      prepareTask: task => {
        task.budgetVerdict = verdict
      },
      beforeBuild: executor => {
        ;(executor as unknown as { captureTaskTokenBaseline(): void }).captureTaskTokenBaseline()
      },
    })
    expect(built.ctx.shared.oauthBroker).toBe(true)
    expect(built.parent.taskBrake).toBeDefined()

    const holds = { h1: hold(), h2: hold() }
    const tokens: Record<Key, number> = { h1: h1Tokens, h2: 1, h3: 1 }
    const sent: Key[] = []
    const answer = async (messages: ChatMessage[], content: string | null) => {
      const key = keyOf(messages)
      if (!key) throw new Error('request names no helper')
      sent.push(key)
      if (key !== 'h3') await holds[key].promise
      const n = tokens[key]
      return {
        content: content ?? `${key} done`,
        tool_calls: null,
        usage: { input_tokens: n, output_tokens: 0, total_tokens: n },
        finish_reason: FinishReason.Stop,
      }
    }
    built.provider.completeSingleTurnWithTools.mockImplementation(async messages =>
      answer(messages, null)
    )
    built.provider.completeSingleTurn.mockImplementation(async messages =>
      answer(messages, 'SUMMARY')
    )

    const llmCompleted: string[] = []
    built.deps.coreEvents.on('llm:completed', event => {
      llmCompleted.push(String(event.data.helper))
    })
    const start = (loop: Awaited<ReturnType<typeof buildHelperLoop>>, key: Key) =>
      runHelper(
        {
          taskId: built.task.id,
          label: key,
          helperKey: key,
          signal: loop.config.abortSignal!,
          timeoutSignal: new AbortController().signal,
          safety: built.ctx.safety,
          metrics: { mode: () => 'manual', surface: 'desktop' },
        },
        loop
      )
    const build = (key: Key, ctx: HelperLoopContext = built.ctx) =>
      buildHelperLoop(
        ctx,
        spec({ helperKey: key, index: KEYS.indexOf(key), task: `budget-${key}` })
      )
    return { built, gate, run, buildProvider, holds, sent, llmCompleted, start, build }
  }

  it.each(LIMITS)(
    '$unit cap: a helper queued for a model slot sends nothing once a sibling crosses the cap, and ends failed/token_budget',
    async ({ unit, verdict }) => {
      const info = vi.spyOn(logger, 'info')
      const warn = vi.spyOn(logger, 'warn')
      const error = vi.spyOn(logger, 'error')
      const h = await queuedHelpers(verdict, 11)
      const p1 = h.start(await h.build('h1'), 'h1')
      const p2 = h.start(await h.build('h2'), 'h2')
      await vi.waitFor(() => expect(h.sent).toEqual(['h1', 'h2']))

      // h3 passes its loop check (nothing spent yet) and waits for a slot.
      const p3 = h.start(await h.build('h3'), 'h3')
      await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(3))
      expect(h.sent).toEqual(['h1', 'h2'])

      // h1's response takes the task over its cap and frees a slot for h3.
      h.holds.h1.release()
      const r3 = await p3
      expect(h.sent).toEqual(['h1', 'h2'])
      expect(r3).toMatchObject({ status: 'failed', reason: 'token_budget' })
      const trips = info.mock.calls.filter(c => c[1] === 'Task budget brake reached')
      expect(trips.map(c => (c[0] as { unit: string }).unit)).toEqual([unit])

      // h2 was already in flight when the cap was crossed: it completes.
      h.holds.h2.release()
      const [r1, r2] = await Promise.all([p1, p2])
      expect([r1.status, r2.status]).toEqual(['completed', 'completed'])
      expect(h.sent).toEqual(['h1', 'h2'])

      // The refusal is not a model call and not a provider failure: no
      // fallback, no model-call event, no helper_failed or loop error.
      expect(h.buildProvider).not.toHaveBeenCalled()
      expect(h.llmCompleted.sort()).toEqual(['h1', 'h2'])
      const warned = warn.mock.calls.map(c => c[0] as { event?: string })
      expect(warned.filter(fields => fields?.event === 'helper_failed')).toEqual([])
      expect(error.mock.calls.filter(c => c[1] === 'Loop failed')).toEqual([])
    }
  )

  it.each(LIMITS)(
    '$unit cap: with budget left after the sibling, the queued helper sends exactly one request and completes',
    async ({ verdict }) => {
      const h = await queuedHelpers(verdict, 5)
      const p1 = h.start(await h.build('h1'), 'h1')
      const p2 = h.start(await h.build('h2'), 'h2')
      await vi.waitFor(() => expect(h.sent).toEqual(['h1', 'h2']))
      const p3 = h.start(await h.build('h3'), 'h3')
      await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(3))
      expect(h.sent).toEqual(['h1', 'h2'])

      h.holds.h1.release()
      const r3 = await p3
      expect(r3).toMatchObject({ status: 'completed', answer: 'h3 done' })
      expect(h.sent).toEqual(['h1', 'h2', 'h3'])

      h.holds.h2.release()
      const [r1, r2] = await Promise.all([p1, p2])
      expect([r1.status, r2.status]).toEqual(['completed', 'completed'])
      expect(h.sent.filter(key => key === 'h3')).toHaveLength(1)
    }
  )

  it('a queued helper summary call is not sent once the cap is crossed; the helper falls back and ends failed/token_budget', async () => {
    const info = vi.spyOn(logger, 'info')
    const error = vi.spyOn(logger, 'error')
    const h = await queuedHelpers(LIMITS[0]!.verdict, 11)
    const p1 = h.start(await h.build('h1'), 'h1')
    const p2 = h.start(await h.build('h2'), 'h2')
    await vi.waitFor(() => expect(h.sent).toEqual(['h1', 'h2']))

    // h3's history is long enough for its context manager to pick the
    // summarize tier (19 of 21 messages), so its first gated call is the
    // summary request.
    const ctx: HelperLoopContext = {
      ...h.built.ctx,
      shared: {
        ...h.built.ctx.shared,
        parentContextManagerOptions: {
          ...h.built.ctx.shared.parentContextManagerOptions,
          maxMessages: 21,
        },
      },
    }
    const loop = await h.build('h3', ctx)
    const history: ChatMessage[] = []
    for (let i = 0; i < 9; i++) {
      history.push(
        { role: 'user', content: `budget-h3 question ${i}` },
        { role: 'assistant', content: `answer ${i}` }
      )
    }
    history.push({ role: 'user', content: 'budget-h3 next' })
    loop.initialMessages = history
    const p3 = h.start(loop, 'h3')
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(3))

    h.holds.h1.release()
    const r3 = await p3
    // The summary request and the main request both reached the gate; the
    // provider received neither.
    expect(h.sent).toEqual(['h1', 'h2'])
    expect(h.run).toHaveBeenCalledTimes(4)
    expect(r3).toMatchObject({ status: 'failed', reason: 'token_budget' })
    const fallback = info.mock.calls.filter(
      c => c[1] === 'Summarize: task budget reached, falling back to MoveToWorkspace'
    )
    expect(fallback).toHaveLength(1)
    expect(fallback[0]![0]).toMatchObject({ unit: 'tokens', limit: 10, spent: 11 })
    expect(
      error.mock.calls.filter(
        c => c[1] === 'Summarize: LLM call failed, falling back to MoveToWorkspace'
      )
    ).toEqual([])

    h.holds.h2.release()
    await Promise.all([p1, p2])
  })
})
