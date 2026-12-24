/**
 * Issue #1640 R1-H3, X106 (owner decision D1), S112 (R126): the prompt cache is
 * keyed by session, model and tool guidance, not by linked id. A relink of the
 * sender between two turns reuses the cached parts, so the daily-log snapshot
 * is read once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { config } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import { makeSqliteStore } from '../../core/conversation/persistence/__tests__/testHelpers'
import { DefaultPromptBuilder } from '../../core/reasoning/promptBuilder'
import { FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { PromptCache } from '../../llm/promptCache'
import { McpManager } from '../../mcp/manager'
import { IncomingMessageHandler, type PendingTaskEntry } from '../../messageHandler'
import { MessageQueue } from '../../queue/messageQueue'
import { ResultStore } from '../../resultStore'
import type { IncomingMessage } from '../../server/types'
import { SessionProcessor } from '../../session'
import type { McpServerInfo } from '../../types'
import { ScopedWorkspace, ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import { WorkspaceService } from '../../workspace/service'
import { AgentStateMachine } from '../stateMachine'
import type { TaskExecutorDeps } from '../taskExecutor'
import { channelTask, runTurn, slackMessage } from './channelTurnHarness'

const SENDER = 'tg-cache-700300'
const CHAT = 'chat-cache-700300'

function message(content: string, messageId: string, linkedUserId: string): IncomingMessage {
  return {
    content,
    channelType: 'telegram',
    channelId: CHAT,
    sender: SENDER,
    timestamp: new Date().toISOString(),
    messageId,
    hostRef: 'ns/host-cache',
    admittedLinkedUserId: linkedUserId,
    providerIdentity: {
      medium: 'telegram',
      providerUserId: SENDER,
      providerChannelId: CHAT,
      providerTarget: {
        hostRef: 'ns/host-cache',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'telegram-bot',
      },
    },
  }
}

describe('S112: prompt cache across a relink', () => {
  let tmpDir: string
  const origEnableApproval = config.enableApproval

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-prompt-cache-'))
    await fs.mkdir(path.join(tmpDir, 'workspace'))
    config.enableApproval = false
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    vi.restoreAllMocks()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('linked id does not key the cache', async () => {
    const storeHandle = makeSqliteStore({ dbPath: path.join(tmpDir, 'state.db') })
    const promptCache = new PromptCache()
    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
    const liveUser = { current: 'linked-cache-a' }
    const resolver = vi.fn(async (msg: IncomingMessage) => ({
      targetUserId: liveUser.current,
      conversationId: msg.channelId,
    }))
    const agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      channelCallerContextResolver: resolver,
    })
    agent.setConversationStore(storeHandle.store)
    agent.setPromptCache(promptCache)
    agent.setWorkspaceProvider(new ScopedWorkspaceProvider(path.join(tmpDir, 'workspace')))
    agent.setPendingTaskResults(pendingTaskResults)
    const llm = vi.fn(async () => ({
      content: 'cached reply',
      tool_calls: null,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      finish_reason: FinishReason.Stop,
    }))
    agent.setLLMProvider(
      {
        completeSingleTurn: vi.fn(),
        completeSingleTurnWithTools: llm,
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
    const send = (msg: IncomingMessage) =>
      new IncomingMessageHandler(msg, {
        messageQueue: queue,
        agent,
        pendingTaskResults,
        getModel: () => 'gpt-4o',
        sanitizeAttachments: a => a,
        sessionProcessor,
        taskLifecycle: lifecycle,
      }).execute()
    const snapshot = vi.spyOn(ScopedWorkspace.prototype, 'snapshotDailyLogs')
    const setSpy = vi.spyOn(promptCache, 'set')
    // The session of the turn's CommunicationChannel (channels/telegram-bot).
    const sessionKey = `${SENDER}:telegram:${CHAT}|cc=channels/telegram-bot:default`

    try {
      const first = await send(message('Turn under A', 'm-s112-a', 'linked-cache-a'))
      expect(first.success).toBe(true)
      // Witness: the first turn populated the cache for this session.
      expect(setSpy.mock.calls.filter(([key]) => key === sessionKey)).toHaveLength(1)
      expect(snapshot).toHaveBeenCalledTimes(1)

      liveUser.current = 'linked-cache-b'
      const second = await send(message('Turn under B', 'm-s112-b', 'linked-cache-b'))
      expect(second.success).toBe(true)
      expect(resolver).toHaveBeenCalledTimes(2)
      expect(llm).toHaveBeenCalledTimes(2)

      // The second turn reused the cached parts: no second snapshot, no second set.
      expect(snapshot).toHaveBeenCalledTimes(1)
      expect(setSpy.mock.calls.filter(([key]) => key === sessionKey)).toHaveLength(1)
    } finally {
      await agent.stop()
      await storeHandle.shutdown()
    }
  })
})

/**
 * The cached parts hold what the agent is told about itself, so they are kept
 * only while that text is the current one.
 */
describe('prompt cache across a change of the agent', () => {
  let dir: string
  let name: string
  let inventory: McpServerInfo[]
  let description: string | undefined
  let build: ReturnType<typeof vi.spyOn>
  let deps: Partial<TaskExecutorDeps>
  let turns = 0
  const savedPromptCacheEnabled = config.promptCacheEnabled

  const connector = (serverName: string, overrides: Partial<McpServerInfo> = {}) =>
    ({
      name: serverName,
      description: `About ${serverName}.`,
      transport: { type: 'streamableHttp', url: `http://${serverName}/mcp` },
      // Remote and personal: listed from the inventory, no connection is opened.
      authKind: 'oauth-user',
      remote: true,
      enabled: true,
      status: { deployed: true, ready: true },
      ...overrides,
    }) satisfies McpServerInfo

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompt-cache-facts-'))
    config.promptCacheEnabled = true
    name = 'Support desk'
    inventory = [connector('calendar'), connector('mail')]
    description = undefined
    build = vi.spyOn(DefaultPromptBuilder.prototype, 'buildParts')
    deps = {
      conversationManager: new ConversationManager(),
      workspaceService: new WorkspaceService(dir),
      promptCache: new PromptCache(),
      agentNameProvider: () => name,
    }
  })

  afterEach(async () => {
    config.promptCacheEnabled = savedPromptCacheEnabled
    vi.restoreAllMocks()
    await fs.rm(dir, { recursive: true, force: true })
  })

  /** Runs one turn of the same chat and returns the system text of its request. */
  async function turn(): Promise<string> {
    const mcpManager = new McpManager()
    for (const info of inventory) await mcpManager.addServer(info)
    mcpManager.setContextDescription(description)
    turns += 1
    const run = await runTurn(channelTask(slackMessage(), `cache-turn-${turns}`), undefined, {
      ...deps,
      mcpManager,
    })
    expect(run.requests).toHaveLength(1)
    return JSON.stringify(run.requests[0].messages.filter(message => message.role === 'system'))
  }

  it('two turns with nothing changed share one build', async () => {
    const first = await turn()
    expect(first).toContain('Support desk')
    expect(await turn()).toBe(first)
    expect(build).toHaveBeenCalledTimes(1)
  })

  it.each<[string, () => void, string | null, string | null]>([
    ['the name', () => (name = 'Night desk'), 'Night desk', 'Support desk'],
    [
      'the description of a connector',
      () => (inventory = [connector('calendar', { description: 'Books rooms.' }), inventory[1]]),
      'Books rooms.',
      'About calendar.',
    ],
    ['the list of connectors', () => inventory.push(connector('tracker')), 'About tracker.', null],
    ['the connectors, one removed,', () => inventory.pop(), null, 'About mail.'],
    [
      'the readiness of a connector',
      () => (inventory[1] = connector('mail', { status: { deployed: true, ready: false } })),
      null,
      'About mail.',
    ],
    [
      'whose account a connector uses',
      // No connection is opened here either: that needs a token provider.
      () => (inventory[1] = connector('mail', { authKind: 'oauth-context' })),
      '\\"mail\\": \\"About mail.\\"\\n',
      '\\"mail\\": \\"About mail.\\" (personal account)',
    ],
    [
      'the Context description',
      () => (description = 'Answers people from sales.'),
      'Answers people from sales.',
      null,
    ],
  ])('a change of %s reaches the next turn', async (_what, change, shown, gone) => {
    const first = await turn()
    if (shown) expect(first).not.toContain(shown)
    if (gone) expect(first).toContain(gone)

    change()
    const second = await turn()

    // Every case leaves the calendar connector listed.
    expect(second).toContain('- \\"calendar\\": ')
    if (shown) expect(second).toContain(shown)
    if (gone) expect(second).not.toContain(gone)
    expect(build).toHaveBeenCalledTimes(2)
    await turn()
    expect(build).toHaveBeenCalledTimes(2)
  })

  it('a change that lands during a build reaches the next turn', async () => {
    const read = WorkspaceService.prototype.readIdentityFiles
    let entered!: () => void
    const inBuild = new Promise<void>(resolve => (entered = resolve))
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    vi.spyOn(WorkspaceService.prototype, 'readIdentityFiles').mockImplementationOnce(
      async function (this: WorkspaceService) {
        entered()
        await held
        return read.call(this)
      }
    )

    const running = turn()
    await inBuild
    name = 'Night desk'
    release()
    // The running turn keeps the name it started with.
    expect(await running).toContain('Support desk')

    const next = await turn()
    expect(next).toContain('Night desk')
    expect(next).not.toContain('Support desk')
    expect(build).toHaveBeenCalledTimes(2)
  })

  it('a file emptied during a build: the state shown belongs to the content shown', async () => {
    const file = path.join(dir, 'IDENTITY.md')
    await fs.writeFile(file, 'I book meeting rooms.')
    const read = WorkspaceService.prototype.readIdentityFiles
    const emptiedAfterRead = vi
      .spyOn(WorkspaceService.prototype, 'readIdentityFiles')
      .mockImplementationOnce(async function (this: WorkspaceService) {
        const files = await read.call(this)
        await fs.writeFile(file, '')
        return files
      })

    const first = await turn()
    expect(emptiedAfterRead).toHaveBeenCalledTimes(1)
    expect(await fs.readFile(file, 'utf-8')).toBe('')
    expect(first).toContain('I book meeting rooms.')
    expect(first).not.toContain('Your identity is not filled in yet.')

    // Known limit: the content of the files does not key the cache, so the next
    // turn shows the same content, still with its own state.
    expect(await turn()).toBe(first)
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('a change of transport or credentials, or another order, keeps the build', async () => {
    const first = await turn()
    inventory = [
      connector('mail', {
        transport: { type: 'streamableHttp', url: 'http://mail-2/mcp' },
        credentialRevision: 'revision-2',
        authRequired: true,
      }),
      connector('calendar'),
    ]

    expect(await turn()).toBe(first)
    expect(build).toHaveBeenCalledTimes(1)
  })
})
