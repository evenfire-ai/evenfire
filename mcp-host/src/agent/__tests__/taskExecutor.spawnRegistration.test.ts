/**
 * Registration of clerum__spawn_agent on the parent executor, and the call
 * through the parent loop. Executors are built the way helperLoopBuilder.test
 * builds them: real deps, private methods reached by cast.
 */
import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import { type ApprovalMode, effectiveApprovalMode } from '../../core/approval/approvalMode'
import { AttachmentReadLedger } from '../../core/attachments/attachmentReadBudget'
import { ConversationManager } from '../../core/conversation/conversation'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import type { LoopConfig } from '../../core/orchestration/loopConfig'
import {
  parseNativeToolDiscoveryBytes,
  selectDeferredNatives,
} from '../../core/orchestration/toolPresentationPolicy'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import { HELPERS_TEXT } from '../../core/reasoning/promptBuilder'
import { type ChatMessage, type Conversation, FinishReason, type ToolCall } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { PromptCache } from '../../llm/promptCache'
import type { SingleTurnProvider } from '../../llm/types'
import type { McpManager } from '../../mcp'
import type { Task } from '../../queue/types'
import type { IncomingMessage } from '../../server'
import { HelperCapacity } from '../../subAgents/capacity'
import { type SubAgentsConfig } from '../../subAgents/config'
import { createHelperConversation } from '../../subAgents/helperConversation'
import { HelperModelGate } from '../../subAgents/modelGate'
import { SpawnAgentTool } from '../../subAgents/spawnAgentTool'
import { isHelperToolAllowed } from '../../subAgents/toolPolicy'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import type { HelperCardOutcome, HelperCardRequest } from '../helperApprovalBroker'
import type { TaskExecutionBudget } from '../taskExecutionBudget'
import {
  TaskExecutor,
  type TaskExecutorDeps,
  type TaskToolRegistry,
  resolveTaskSessionKey,
} from '../taskExecutor'

const USAGE = { input_tokens: 7, output_tokens: 3, total_tokens: 10 }
const SPAWN = 'clerum__spawn_agent'
const HELPER_MARK = 'MARK-HELPER-TASK'
const ON: SubAgentsConfig = { enabled: true, helperTimeoutMs: 300_000, helperApprovalCards: false }

const saved = {
  enableApproval: appConfig.enableApproval,
  promptCacheEnabled: appConfig.promptCacheEnabled,
  nativeToolPresentation: appConfig.nativeToolPresentation,
  workspacePath: appConfig.nativeTool.workspacePath,
}
let tmp: string

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-reg-')))
  appConfig.nativeTool.workspacePath = tmp
  appConfig.enableApproval = true
  appConfig.promptCacheEnabled = false
  appConfig.nativeToolPresentation = 'direct'
})
afterEach(() => {
  appConfig.enableApproval = saved.enableApproval
  appConfig.promptCacheEnabled = saved.promptCacheEnabled
  appConfig.nativeToolPresentation = saved.nativeToolPresentation
  appConfig.nativeTool.workspacePath = saved.workspacePath
  vi.restoreAllMocks()
  fs.rmSync(tmp, { recursive: true, force: true })
})

type Respond = (messages: ChatMessage[]) => {
  content: string | null
  tool_calls: ToolCall[] | null
}
type Provider = SingleTurnProvider & {
  completeSingleTurnWithTools: Mock<(messages: ChatMessage[]) => Promise<unknown>>
}

function provider(respond: Respond): Provider {
  return {
    getProviderType: () => 'claude',
    classifyError: () => {
      throw new Error('unused')
    },
    completeSingleTurn: vi.fn(async () => ({
      content: 'APPROVE',
      usage: USAGE,
      finish_reason: FinishReason.Stop,
    })),
    completeSingleTurnWithTools: vi.fn(async (messages: ChatMessage[]) => {
      const turn = respond(messages)
      return {
        ...turn,
        usage: USAGE,
        finish_reason: turn.tool_calls ? FinishReason.ToolUse : FinishReason.Stop,
      }
    }),
  } as unknown as Provider
}

function policy(ceiling: ApprovalMode): ApprovalConfig {
  return {
    defaultPolicy: 'channel_users',
    modeCeiling: ceiling,
    channels: { slack: { enabled: true, allowModeChange: true } },
  }
}

function makeTask(
  source: Task['source'],
  channelType: IncomingMessage['channelType'] = 'slack'
): Task {
  const id = `spawn-task-${Math.random().toString(36).slice(2, 8)}`
  return {
    id,
    source,
    status: 'pending',
    priority: 'normal',
    createdAt: new Date(),
    sourceMessage: {
      sender: 'parent-user',
      content: 'look into it',
      channelType,
      channelId: 'spawn-channel',
      messageId: id,
      timestamp: new Date().toISOString(),
      hostRef: 'spawn-host',
    },
    conversationHistory: [{ role: 'user', content: 'look into it', timestamp: new Date() }],
    responseCallback: vi.fn(async () => undefined),
  }
}

interface Options {
  source?: Task['source']
  subAgents?: SubAgentsConfig
  noProvider?: boolean
  mode?: ApprovalMode
  respond?: Respond
  mcp?: McpManager
  channelType?: IncomingMessage['channelType']
  /** Wires a prompt cache and a workspace, so the cache path builds the prompt. */
  promptCache?: boolean
  helperCards?: TaskExecutorDeps['helperCards']
}

async function setup(options: Options = {}) {
  const task = makeTask(options.source ?? 'channel', options.channelType)
  const lifecycle = new TaskLifecycle()
  lifecycle.register(task)
  const llm = provider(options.respond ?? (() => ({ content: 'done', tool_calls: null })))
  const approval = policy('allow_all')
  const deps: TaskExecutorDeps = {
    conversationManager: new ConversationManager(),
    llmProvider: llm,
    mcpManager: options.mcp ?? null,
    workspaceService: options.promptCache
      ? new ScopedWorkspaceProvider(path.join(tmp, 'host')).forSource(task.sourceMessage)
      : undefined,
    ...(options.promptCache ? { promptCache: new PromptCache() } : {}),
    modelName: 'claude-test',
    approvalConfig: approval,
    agentNameProvider: () => undefined,
    approvalConfigProvider: () => ({ effective: approval, hostSpec: approval, hostLoaded: true }),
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
    ...(options.noProvider ? {} : { subAgentsProvider: () => options.subAgents ?? ON }),
    ...(options.helperCards ? { helperCards: options.helperCards } : {}),
    onApprovalNeeded: vi.fn(),
    onComplete: vi.fn(),
    onFail: vi.fn(),
  }
  const executor = new TaskExecutor(task, deps)
  const conversation = await deps.conversationManager.getOrCreate(resolveTaskSessionKey(task), {
    userId: 'parent-user',
    channelType: options.channelType ?? 'slack',
    approvalMode: options.mode ?? 'auto',
  })
  const internals = executor as unknown as {
    conversation: Conversation
    buildLoopConfig(): Promise<LoopConfig>
    buildToolRegistry(): Promise<TaskToolRegistry>
  }
  internals.conversation = conversation
  const parent = await internals.buildLoopConfig()
  return { executor, parent, deps, llm, internals, conversation }
}

function isHelperRequest(messages: ChatMessage[]): boolean {
  // The helper never sees the parent's user message.
  const text = JSON.stringify(messages)
  return text.includes(HELPER_MARK) && !text.includes('look into it')
}

/** Parent: one spawn call, then an answer. Helper: answers at once. */
const spawnThenAnswer: Respond = messages => {
  if (isHelperRequest(messages)) return { content: 'helper says hi', tool_calls: null }
  const last = messages[messages.length - 1]
  if (last?.role === 'tool') return { content: 'parent done', tool_calls: null }
  return {
    content: null,
    tool_calls: [
      {
        id: 'spawn-1',
        name: SPAWN,
        arguments: { tasks: [{ task: `${HELPER_MARK} look` }] },
      },
    ],
  }
}

/**
 * Native tools TaskExecutor registers outside NativeToolRegistry. The producer
 * fixture is built from that registry, so it does not record them yet, and
 * control-api's native catalog lists them by hand
 * (control-api/test/services.mcpHostNativeToolNames.test.ts names the same
 * exception). Once the fixture records a name, the test below fails until it
 * is removed here.
 */
const REGISTERED_OUTSIDE_THE_PRODUCER_FIXTURE: readonly string[] = [SPAWN]

describe('clerum__spawn_agent registration', () => {
  it('registered on a channel turn with the flag on, and counted as a native tool', async () => {
    const { parent, internals } = await setup()
    expect(parent.toolRegistry.get(SPAWN)).not.toBeNull()
    expect((await internals.buildToolRegistry()).nativeNames.has(SPAWN)).toBe(true)
  })

  it('the definition native auto measures stays under the default discovery budget, so spawn is never hidden behind tool search', async () => {
    const { internals } = await setup()
    // The budget a Host gets when CLERUM_NATIVE_TOOL_DISCOVERY_BYTES is unset.
    const budget = parseNativeToolDiscoveryBytes(undefined)
    // The list the executor hands selectDeferredNatives.
    const definitions = (await internals.buildToolRegistry()).nativeRegistry.listDefinitions()
    const spawn = definitions.find(definition => definition.name === SPAWN)
    expect(spawn).toBeDefined()
    expect(Buffer.byteLength(JSON.stringify(spawn), 'utf8')).toBeLessThan(budget)
    expect(selectDeferredNatives(definitions, budget).has(SPAWN)).toBe(false)
    // The same check hides a spawn definition that grows past the budget.
    const grown = { ...spawn!, description: `${spawn!.description} ${'x'.repeat(budget)}` }
    expect(selectDeferredNatives([grown], budget).has(SPAWN)).toBe(true)
  })

  it('every native tool the parent registry holds with the flag on is in the producer fixture, except the named exception', async () => {
    const { internals } = await setup()
    const wire = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../../test/fixtures/wire/mcp-host-tool-approval.json'),
        'utf8'
      )
    ) as { tools: Record<string, unknown> }
    const names = [...(await internals.buildToolRegistry()).nativeNames]
    expect(names).toContain(SPAWN)
    expect(names.filter(name => Object.hasOwn(wire.tools, name)).length).toBeGreaterThan(5)
    expect(
      names.filter(
        name =>
          !Object.hasOwn(wire.tools, name) &&
          !REGISTERED_OUTSIDE_THE_PRODUCER_FIXTURE.includes(name)
      )
    ).toEqual([])
    expect(
      REGISTERED_OUTSIDE_THE_PRODUCER_FIXTURE.filter(name => Object.hasOwn(wire.tools, name))
    ).toEqual([])
  })

  it.each([
    ['the flag is off', { subAgents: { ...ON, enabled: false } }],
    ['no provider is wired', { noProvider: true }],
    ['the turn is a cron turn', { source: 'cron' as const }],
    ['the turn is an internal turn', { source: 'internal' as const }],
  ])('absent when %s', async (_name, options) => {
    const { parent, internals } = await setup(options as Options)
    expect(parent.toolRegistry.get(SPAWN)).toBeNull()
    expect((await internals.buildToolRegistry()).nativeNames.has(SPAWN)).toBe(false)
  })

  it('a helper registry never carries the spawn tool', async () => {
    const { executor, conversation } = await setup()
    const ctx = executor.helperLoopContext()
    const helper = await ctx.createToolRegistry({
      conversation: createHelperConversation(conversation),
      toolNameFilter: isHelperToolAllowed,
      attachmentLedger: new AttachmentReadLedger(),
      fileNamePrefix: 'h1-',
    })
    expect(helper.registry.get(SPAWN)).toBeNull()
  })

  it.each(['manual', 'auto', 'allow_all'] as const)(
    'the spawn call itself runs without a card in %s',
    async mode => {
      // rpc honours the stored mode. Slack asks for allow_all whatever is
      // stored, so the three modes would run one policy there.
      const { parent, llm } = await setup({
        mode,
        respond: spawnThenAnswer,
        channelType: 'rpc',
      })
      const inputs = parent.approvalMode!
      expect(
        effectiveApprovalMode(inputs.storedMode(), inputs.ceiling(), inputs.channelCap())
      ).toBe(mode)
      const result = await runToolUseLoop(parent, [{ role: 'user', content: 'look into it' }])
      // A card ends the loop with need_approval, so this line is the card check.
      expect(result.type).toBe('response')
      // The helper's answer below shows the spawn ran.
      const requests = llm.completeSingleTurnWithTools.mock.calls.map(c => c[0])
      const toolMessage = requests
        .flat()
        .find(m => m.role === 'tool' && String(m.content).includes('helper says hi'))
      expect(toolMessage).toBeDefined()
    }
  )

  it('a parent batch with a spawn and another tool runs the other tool only after the spawn returns', async () => {
    const order: string[] = []
    const mcp = {
      configuredConnectors: () => [],
      getAllTools: () => [
        {
          name: 'jira__search',
          serverName: 'jira',
          description: 'fixture',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      callTool: vi.fn(async () => {
        order.push('other-tool')
        return { content: [{ type: 'text', text: 'ok' }], isError: false }
      }),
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
    const respond: Respond = messages => {
      if (isHelperRequest(messages)) {
        order.push('helper-model')
        return { content: 'helper says hi', tool_calls: null }
      }
      if (messages[messages.length - 1]?.role === 'tool')
        return { content: 'done', tool_calls: null }
      return {
        content: null,
        tool_calls: [
          { id: 'a', name: SPAWN, arguments: { tasks: [{ task: `${HELPER_MARK} look` }] } },
          { id: 'b', name: 'jira__search', arguments: {} },
        ],
      }
    }
    const { parent } = await setup({ mode: 'allow_all', mcp, respond })
    await runToolUseLoop(parent, [{ role: 'user', content: 'look into it' }])
    expect(order).toEqual(['helper-model', 'other-tool'])
  })
})

describe('helpers section of the system prompt', () => {
  /** The system message of the first model request a setup's loop sent. */
  async function firstSystemPrompt(options: Options): Promise<string> {
    const { parent, llm } = await setup(options)
    await runToolUseLoop(parent, [{ role: 'user', content: 'look into it' }])
    const first = llm.completeSingleTurnWithTools.mock.calls[0]?.[0]
    expect(first?.[0]?.role).toBe('system')
    return String(first![0]!.content)
  }

  it.each([
    ['cron', false],
    ['cron', true],
    ['internal', false],
    ['internal', true],
  ] as const)(
    'absent on a %s turn with the Host switch on (prompt cache %s)',
    async (source, promptCache) => {
      appConfig.promptCacheEnabled = promptCache
      // Positive control: a channel turn built the same way carries it.
      const channel = await firstSystemPrompt({ promptCache })
      expect(channel.split(HELPERS_TEXT)).toHaveLength(2)
      expect(channel).toContain(promptCache ? '## Runtime' : 'Current date and time:')

      const turn = await firstSystemPrompt({ source, promptCache })
      expect(turn).toContain(promptCache ? '## Runtime' : 'Current date and time:')
      expect(turn).not.toContain(HELPERS_TEXT)
    }
  )
})

describe('helper approval cards on the executor', () => {
  const CARDS_ON: SubAgentsConfig = { ...ON, helperApprovalCards: true }

  function jiraMcp(
    callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }))
  ) {
    return {
      configuredConnectors: () => [],
      getAllTools: () => [
        {
          name: 'jira__search',
          serverName: 'jira',
          description: 'fixture',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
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

  /** The helper makes the same jira call twice, one result after the other, then answers. */
  const repeatJira: Respond = messages => {
    if (isHelperRequest(messages)) {
      const results = messages.filter(m => m.role === 'tool').length
      if (results < 2) {
        return {
          content: null,
          tool_calls: [
            { id: `jira-${results + 1}`, name: 'jira__search', arguments: { query: 'open' } },
          ],
        }
      }
      return { content: 'helper done', tool_calls: null }
    }
    return spawnThenAnswer(messages)
  }

  /** A broker stand-in that settles each card at once, as the person or the timer would. */
  function settlesAs(outcome: HelperCardOutcome) {
    return vi.fn(async (req: HelperCardRequest): Promise<HelperCardOutcome> => {
      req.onVisible()
      await req.onSettled(outcome)
      return outcome
    })
  }

  async function spawnResult(execute: { mock: { results: Array<{ value: unknown }> } }) {
    const out = (await execute.mock.results[0]!.value) as { content: string }
    return (
      JSON.parse(out.content) as {
        results: Array<{ status: string; needs_approval: unknown[]; denied: unknown[] }>
      }
    ).results[0]!
  }

  it('after a card expires, a repeat of the call refused on arrival adds a denied entry with reason approval_timeout', async () => {
    const request = settlesAs({ kind: 'expired' })
    const callTool = vi.fn(async () => ({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    }))
    const { parent, executor } = await setup({
      channelType: 'rpc',
      mode: 'manual',
      subAgents: CARDS_ON,
      mcp: jiraMcp(callTool),
      respond: repeatJira,
      helperCards: { request },
    })
    const budget = (executor as unknown as { executionBudget: TaskExecutionBudget }).executionBudget
    const pauseClock = vi.spyOn(budget, 'pauseClock')
    const resumeClock = vi.spyOn(budget, 'resumeClock')
    const execute = vi.spyOn(SpawnAgentTool.prototype, 'execute')
    await runToolUseLoop(parent, [{ role: 'user', content: 'look into it' }])

    const entry = await spawnResult(execute)
    expect(entry.denied).toEqual([
      // The expiry.
      { tool: 'jira__search', reason: 'approval_timeout' },
      // The repeat, refused before the approval chain saw it.
      { tool: 'jira__search', reason: 'approval_timeout' },
    ])
    expect(entry.needs_approval).toEqual([])
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0]![0]).toMatchObject({
      parentTaskId: executor.sourceTask.id,
      approval: expect.objectContaining({ tool_name: 'jira__search' }),
    })
    expect(callTool).not.toHaveBeenCalled()
    // The only helper waited on its card: the parent's clock paused, then ran again.
    expect(pauseClock).toHaveBeenCalledTimes(1)
    expect(resumeClock).toHaveBeenCalledTimes(1)
    expect(parent.toolRegistry.get(SPAWN)!.executionTimeoutMs!()).toBe(1_800_000)
  })

  it('a deny on a helper card is recorded on the parent conversation under the deciding user, and the denial list is saved', async () => {
    const request = settlesAs({ kind: 'deny', userId: 'parent-user' })
    const { parent, deps, conversation } = await setup({
      channelType: 'rpc',
      mode: 'manual',
      subAgents: CARDS_ON,
      mcp: jiraMcp(),
      respond: repeatJira,
      helperCards: { request },
    })
    const persistDenials = vi.spyOn(deps.conversationManager, 'persistDenials')
    const execute = vi.spyOn(SpawnAgentTool.prototype, 'execute')
    await runToolUseLoop(parent, [{ role: 'user', content: 'look into it' }])

    expect(conversation.denials?.get('jira__search')).toBe('parent-user')
    expect(persistDenials).toHaveBeenCalledWith(conversation)
    expect((await spawnResult(execute)).denied).toEqual([
      { tool: 'jira__search', reason: 'denied' },
      { tool: 'jira__search', reason: 'denied' },
    ])
  })

  it.each([
    // Not an rpc turn: the gate does not ask there, so the call runs as in stage 1.
    ['a non-Desktop turn', 'telegram', CARDS_ON, true, false],
    ['the flag off', 'rpc', ON, true, true],
    ['no broker wired', 'rpc', CARDS_ON, false, true],
  ] as const)(
    'guard: with %s the spawn keeps the stage 1 behaviour',
    async (_name, channelType, subAgents, wired, gateAsks) => {
      const request = settlesAs({ kind: 'expired' })
      const { parent } = await setup({
        channelType,
        mode: 'manual',
        subAgents,
        mcp: jiraMcp(),
        respond: repeatJira,
        ...(wired ? { helperCards: { request } } : {}),
      })
      const execute = vi.spyOn(SpawnAgentTool.prototype, 'execute')
      await runToolUseLoop(parent, [{ role: 'user', content: 'look into it' }])

      expect(request).not.toHaveBeenCalled()
      const entry = await spawnResult(execute)
      expect(entry.needs_approval).toEqual(
        gateAsks
          ? [{ tool: 'jira__search', arguments: { query: 'open' }, reason: 'approval_required' }]
          : []
      )
      expect(entry.denied).toEqual([])
      expect(parent.toolRegistry.get(SPAWN)!.executionTimeoutMs!()).toBe(330_000)
    }
  )
})
