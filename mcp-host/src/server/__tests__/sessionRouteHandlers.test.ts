import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { HelperCardOutcome, SuspendedCardPayload } from '../../agent/helperApprovalBroker'
import { AgentStateMachine } from '../../agent/stateMachine'
import type { ApprovalConfigSnapshot } from '../../core/approval/approvalMode'
import { shellCardDescriptor } from '../../core/approval/shellCard'
import { ConversationManager } from '../../core/conversation/conversation'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../core/conversation/persistence/__tests__/testHelpers'
import {
  UnifiedApprovalGateController,
  buildConnectRequiredApproval,
} from '../../core/extensions/mcpApprovalGateController'
import type { ToolRegistry } from '../../core/interfaces'
import { BasicSafety } from '../../core/safety/safety'
import type { PendingApproval } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { SseProgressReporter, progressReporterRegistry } from '../../progress/sseProgressReporter'
import type { ProgressEvent, SuspendedEvent } from '../../progress/types'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { createSessionRouteHandlers } from '../sessionRouteHandlers'

/** No Host read yet: every session reads manual. */
const noApprovalConfig = () => ({ effective: undefined, hostSpec: undefined, hostLoaded: false })
/** No Host model, as main.ts reports it: no classifier. */
const noHostModel = () => ({ providerType: 'unknown', modelName: 'unknown' })

function makeHandlersUnderTest() {
  const convManager = new ConversationManager()
  const { handleSessionsList, handleSessionMessages } = createSessionRouteHandlers({
    getConversationManager: () => convManager,
    redactToolError: (_toolName, rawError) => rawError,
    redactTitle: rawTitle => rawTitle,
    approvalSnapshot: noApprovalConfig,
    openHelperCard: () => undefined,
    sessionModel: noHostModel,
  })
  return { convManager, handleSessionsList, handleSessionMessages }
}

async function seed(convManager: ConversationManager, key: string): Promise<void> {
  const conv = await convManager.getOrCreate(key)
  await convManager.startTurn(conv, 'q', 'task')
  await convManager.completeTurn(conv, 'a')
}

/**
 * Suspend a seeded conversation with a connect_required PendingApproval built by
 * the REAL producer (`buildConnectRequiredApproval`), driven through the REAL
 * `ConversationManager.suspendForApproval`. No hand-built wire shape (T1).
 */
async function suspendConnectRequired(
  convManager: ConversationManager,
  key: string
): Promise<void> {
  const conv = await convManager.getOrCreate(key)
  await convManager.startTurn(conv, 'list boards', 'task-connect')
  const approval = buildConnectRequiredApproval(
    { id: 'tc_1', name: 'monday__list_boards', arguments: { limit: 5 } },
    { mcpServerName: 'monday' }
  )
  await convManager.suspendForApproval(conv, approval)
}

async function suspendGenericApproval(
  convManager: ConversationManager,
  key: string
): Promise<void> {
  const conv = await convManager.getOrCreate(key)
  await convManager.startTurn(conv, 'run it', 'task-approve')
  await convManager.suspendForApproval(conv, {
    request_id: 'req-approve',
    tool_name: 'shell_exec',
    parameters: {},
    description: 'Shell command',
    tool_call_id: 'tc_1',
    context_snapshot: [],
  })
}

describe('createSessionRouteHandlers — U5 connect_required projection on the rejoin snapshot', () => {
  it('handleSessionMessages surfaces reason/mcpServerName for a connect_required suspension', async () => {
    const { convManager, handleSessionMessages } = makeHandlersUnderTest()
    await suspendConnectRequired(convManager, 'user-A:rpc:agent-x:chat-1')

    const page = await handleSessionMessages('user-A', 'agent-x', 'chat-1', {})

    expect(page?.state).toBe('awaiting_approval')
    expect(page?.pendingApproval).toMatchObject({
      reason: 'connect_required',
      mcpServerName: 'monday',
    })
    expect(page?.pendingApproval).not.toHaveProperty('provider')
  })

  it('handleSessionsList surfaces the connect_required discriminator on the summary', async () => {
    const { convManager, handleSessionsList } = makeHandlersUnderTest()
    await suspendConnectRequired(convManager, 'user-A:rpc:agent-x:chat-1')

    const list = await handleSessionsList('user-A', {})
    const item = list.items.find(i => i.chatId === 'chat-1')
    expect(item?.pendingApproval).toMatchObject({
      reason: 'connect_required',
      mcpServerName: 'monday',
    })
    expect(item?.pendingApproval).not.toHaveProperty('provider')
  })

  it('a waiting shell card returns shellCard on the session read', async () => {
    const { convManager, handleSessionMessages } = makeHandlersUnderTest()
    const shellCard = { channelCommandOffered: false, desktopCommandOffered: true }
    const conv = await convManager.getOrCreate('user-A:rpc:agent-x:chat-shell')
    await convManager.startTurn(conv, 'pwd', 'task-shell')
    await convManager.suspendForApproval(conv, {
      request_id: 'req-shell',
      tool_name: 'shell_exec',
      parameters: { command: 'pwd' },
      description: 'Shell command',
      tool_call_id: 'tc_shell',
      context_snapshot: [],
      shellCard,
    })

    const page = await handleSessionMessages('user-A', 'agent-x', 'chat-shell', {})

    expect(page?.state).toBe('awaiting_approval')
    expect(page?.pendingApproval?.shellCard).toEqual(shellCard)
  })

  it('a generic approval projects WITHOUT the connect fields (back-compat)', async () => {
    const { convManager, handleSessionMessages } = makeHandlersUnderTest()
    await suspendGenericApproval(convManager, 'user-A:rpc:agent-x:chat-2')

    const page = await handleSessionMessages('user-A', 'agent-x', 'chat-2', {})
    expect(page?.pendingApproval).toBeDefined()
    expect(page?.pendingApproval).not.toHaveProperty('reason')
    expect(page?.pendingApproval).not.toHaveProperty('mcpServerName')
    expect(page?.pendingApproval).not.toHaveProperty('provider')
  })
})

describe('createSessionRouteHandlers — handleSessionsList (R1-L2)', () => {
  it('treats an empty agent identically to an absent agent (unscoped catalog, not fail-closed)', async () => {
    const { convManager, handleSessionsList } = makeHandlersUnderTest()
    await seed(convManager, 'user-A:rpc:agent-x:chat-1')
    await seed(convManager, 'user-A:rpc:agent-y:chat-2')

    const absent = await handleSessionsList('user-A', {})
    const empty = await handleSessionsList('user-A', { agent: '' })

    // Absent agent → unscoped catalog spanning both agents.
    expect(absent.items.map(item => item.chatId).sort()).toEqual(['chat-1', 'chat-2'])
    // Empty agent must resolve to the SAME unscoped result. Before the fix the
    // prefix treated '' as falsy (unscoped) while the store query received ''
    // (agent scope), which fail-closed to an empty catalog — so the two diverged.
    expect(empty).toEqual(absent)
  })
})

describe('createSessionRouteHandlers — handleSessionsList cursor validation', () => {
  it('serves the next page for a valid cursor with exactly one store read (control)', async () => {
    const { convManager, handleSessionsList } = makeHandlersUnderTest()
    await seed(convManager, 'user-A:rpc:agent-x:chat-1')
    await seed(convManager, 'user-A:rpc:agent-x:chat-2')
    const first = await handleSessionsList('user-A', { agent: 'agent-x', limit: 1 })
    expect(first.items).toHaveLength(1)
    expect(first.nextCursor).toEqual(expect.any(String))

    const listSpy = vi.spyOn(convManager, 'listSessionSummariesForUserAsync')
    const second = await handleSessionsList('user-A', {
      agent: 'agent-x',
      limit: 1,
      cursor: first.nextCursor,
    })

    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(second.items).toHaveLength(1)
    expect(second.items[0]?.chatId).not.toBe(first.items[0]?.chatId)
  })

  it.each([
    ['a malformed cursor', () => 'not-a-cursor'],
    ['a cursor minted for another agent scope', (otherScopeCursor: string) => otherScopeCursor],
  ])(
    'rejects %s instead of silently serving page 1, without reading the store',
    async (_label, pick) => {
      const { convManager, handleSessionsList } = makeHandlersUnderTest()
      await seed(convManager, 'user-A:rpc:agent-x:chat-1')
      await seed(convManager, 'user-A:rpc:agent-x:chat-2')
      await seed(convManager, 'user-A:rpc:agent-y:chat-3')
      await seed(convManager, 'user-A:rpc:agent-y:chat-4')
      const otherScope = await handleSessionsList('user-A', { agent: 'agent-y', limit: 1 })
      expect(otherScope.nextCursor).toEqual(expect.any(String))

      const listSpy = vi.spyOn(convManager, 'listSessionSummariesForUserAsync')
      await expect(
        handleSessionsList('user-A', {
          agent: 'agent-x',
          limit: 1,
          cursor: pick(otherScope.nextCursor as string),
        })
      ).rejects.toThrow('Invalid sessions cursor')
      expect(listSpy).toHaveBeenCalledTimes(0)
    }
  )
})

describe('createSessionRouteHandlers — handleSessionsList title projection (spec 15 A12)', () => {
  async function seedWithTitle(
    convManager: ConversationManager,
    key: string,
    title: string
  ): Promise<void> {
    const conv = await convManager.getOrCreate(key)
    await convManager.startTurn(conv, 'first message', 'task', null, title)
    await convManager.completeTurn(conv, 'a')
  }

  it('includes the session title in the list payload', async () => {
    const { convManager, handleSessionsList } = makeHandlersUnderTest()
    await seedWithTitle(convManager, 'user-A:rpc:agent-x:chat-1', 'Plan a trip to Japan')

    const res = await handleSessionsList('user-A', {})
    expect(res.items[0]).toMatchObject({ chatId: 'chat-1', title: 'Plan a trip to Japan' })
  })

  it('omits the title field entirely when the session has none', async () => {
    const { convManager, handleSessionsList } = makeHandlersUnderTest()
    const conv = await convManager.getOrCreate('user-A:rpc:agent-x:chat-1')
    await convManager.startTurn(conv, 'q', 'task') // no autoTitle
    await convManager.completeTurn(conv, 'a')

    const res = await handleSessionsList('user-A', {})
    expect(res.items[0]).not.toHaveProperty('title')
  })

  it('re-redacts a secret in the title at projection time (defense in depth §5)', async () => {
    // Build handlers with the REAL BasicSafety redaction primitive (T1), matching
    // the main.ts wiring. Simulates a title that was materialized before the
    // operator marked the value secret (rotation) — the read path must still scrub it.
    const secret = 'syntheticS3cretRotatedInLater1234567890'
    const convManager = new ConversationManager()
    const safety = new BasicSafety(() => [{ name: 'API_KEY', value: secret }])
    const { handleSessionsList } = createSessionRouteHandlers({
      getConversationManager: () => convManager,
      redactToolError: (_t, e) => e,
      redactTitle: raw =>
        safety.sanitizeFreeformContent(raw, { secretWarning: 'secret in title' }).content,
      approvalSnapshot: noApprovalConfig,
      openHelperCard: () => undefined,
      sessionModel: noHostModel,
    })

    const conv = await convManager.getOrCreate('user-A:rpc:agent-x:chat-1')
    // Title stored raw (redaction at materialization ran with an empty secret list).
    await convManager.startTurn(conv, 'msg', 'task', null, `key ${secret}`)
    await convManager.completeTurn(conv, 'a')

    const res = await handleSessionsList('user-A', {})
    expect(res.items[0]?.title).toBe('key [REDACTED:API_KEY]')
    expect(res.items[0]?.title).not.toContain(secret)
  })
})

describe('createSessionRouteHandlers — Always approve eligibility on every view (RP726-03)', () => {
  const BUDGET = { elapsedActiveMs: 0, iterationsUsed: 1, durationMs: 86_400_000, maxIterations: 9 }
  let dbPath: string
  const open: StoreHandle[] = []

  beforeEach(() => {
    process.env.CLERUM_STATELESS_ALLOW_CRON_MANAGE = 'true'
    dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clerum-views-')), 'state.db')
  })

  afterEach(async () => {
    delete process.env.CLERUM_STATELESS_ALLOW_CRON_MANAGE
    for (const handle of open.splice(0)) await handle.shutdown().catch(() => {})
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
  })

  function handlersOver(handle: StoreHandle) {
    const manager = new ConversationManager(handle.store)
    return {
      manager,
      ...createSessionRouteHandlers({
        getConversationManager: () => manager,
        redactToolError: (_toolName, rawError) => rawError,
        redactTitle: rawTitle => rawTitle,
        approvalSnapshot: noApprovalConfig,
        openHelperCard: () => undefined,
        sessionModel: noHostModel,
      }),
    }
  }

  /** A forced stateless cron card from the real gate, or an ordinary one. */
  function card(action: 'create' | 'list') {
    const gated = { requiresApproval: () => true }
    const gate = new UnifiedApprovalGateController(
      {
        get: () => gated,
        register: () => undefined,
        listDefinitions: () => [],
      } as unknown as ToolRegistry,
      { defaultPolicy: 'channel_users', channels: {}, tools: { cron_manage: true } },
      undefined,
      { statelessLifecycle: true }
    )
    const decision = gate.beforeTool('cron_manage', { action })
    if (typeof decision !== 'object') throw new Error('expected a suspension')
    return { ...decision.approval, tool_call_id: 'tc-1', task_budget: BUDGET }
  }

  async function views(handle: StoreHandle, chatId: string) {
    const { handleSessionsList, handleSessionMessages } = handlersOver(handle)
    const list = await handleSessionsList('user-A', {})
    const page = await handleSessionMessages('user-A', 'agent-x', chatId, {})
    return [list.items.find(i => i.chatId === chatId)?.pendingApproval, page?.pendingApproval]
  }

  it('hides Always approve for a forced card on hot and cold list/messages views', async () => {
    const podA = makeSqliteStore({ dbPath, cacheSize: 4 })
    open.push(podA)
    const { manager } = handlersOver(podA)
    const conv = await manager.getOrCreate('user-A:rpc:agent-x:chat-forced')
    await manager.startTurn(conv, 'schedule it', 'task-1')
    await manager.suspendForApproval(conv, card('create'))

    for (const view of await views(podA, 'chat-forced')) {
      expect(view).toMatchObject({ alwaysApproveAllowed: false })
    }

    await podA.shutdown()
    open.splice(open.indexOf(podA), 1)
    const podB = makeSqliteStore({ dbPath, cacheSize: 4 })
    open.push(podB)
    for (const view of await views(podB, 'chat-forced')) {
      expect(view).toMatchObject({ alwaysApproveAllowed: false })
    }
  })

  it('offers Always approve for an ordinary card on the same views', async () => {
    const podA = makeSqliteStore({ dbPath, cacheSize: 4 })
    open.push(podA)
    const { manager } = handlersOver(podA)
    const conv = await manager.getOrCreate('user-A:rpc:agent-x:chat-ordinary')
    await manager.startTurn(conv, 'list them', 'task-1')
    await manager.suspendForApproval(conv, card('list'))

    for (const view of await views(podA, 'chat-ordinary')) {
      expect(view).toBeDefined()
      expect(view).not.toHaveProperty('alwaysApproveAllowed')
    }

    await podA.shutdown()
    open.splice(open.indexOf(podA), 1)
    const podB = makeSqliteStore({ dbPath, cacheSize: 4 })
    open.push(podB)
    for (const view of await views(podB, 'chat-ordinary')) {
      expect(view).not.toHaveProperty('alwaysApproveAllowed')
    }
  })
})

describe('createSessionRouteHandlers — classifier pair while failover serves (R6-MJ6)', () => {
  const KEY = 'user-1:rpc:agent-1:chat-1'

  async function viewsWith(
    served: { provider: string; model: string; fallback: boolean } | null,
    session: { providerType: string; modelName: string }
  ) {
    const convManager = new ConversationManager()
    await seed(convManager, KEY)
    const { handleSessionsList, handleSessionMessages } = createSessionRouteHandlers({
      getConversationManager: () => convManager,
      redactToolError: (_toolName, rawError) => rawError,
      redactTitle: rawTitle => rawTitle,
      approvalSnapshot: noApprovalConfig,
      openHelperCard: () => undefined,
      sessionModel: () => session,
      servedModel: () => served,
    })
    const list = await handleSessionsList('user-1', {})
    const page = await handleSessionMessages('user-1', 'agent-1', 'chat-1', {})
    expect(list.items).toHaveLength(1)
    expect(page).not.toBeNull()
    return [list.items[0]!.shellClassifierAvailable, page!.shellClassifierAvailable]
  }

  const claude = { providerType: 'claude', modelName: 'claude-sonnet-4-5' }
  const zai = { providerType: 'zai', modelName: 'glm-4.6' }

  it('reports a serving fallback the table refuses as unavailable, though the session model is eligible', async () => {
    expect(await viewsWith({ provider: 'zai', model: 'glm-4.6', fallback: true }, claude)).toEqual([
      false,
      false,
    ])
  })

  it('reports an eligible serving fallback as available, though the session model is refused', async () => {
    expect(
      await viewsWith({ provider: 'claude', model: 'claude-haiku-4-5', fallback: true }, zai)
    ).toEqual([true, true])
  })

  it('reports the session model while the primary serves', async () => {
    expect(await viewsWith({ provider: 'zai', model: 'glm-4.6', fallback: false }, claude)).toEqual(
      [true, true]
    )
  })

  it('reports the dedicated classifier pair instead of the chat or failover pair', async () => {
    const convManager = new ConversationManager()
    await seed(convManager, KEY)
    const { handleSessionsList, handleSessionMessages } = createSessionRouteHandlers({
      getConversationManager: () => convManager,
      redactToolError: (_toolName, rawError) => rawError,
      redactTitle: rawTitle => rawTitle,
      approvalSnapshot: noApprovalConfig,
      openHelperCard: () => undefined,
      sessionModel: () => ({ providerType: 'openai', modelName: 'gpt-5.4-mini' }),
      servedModel: () => ({ provider: 'zai', model: 'glm-4.6', fallback: true }),
      shellClassifierPair: () => ({ providerType: 'openai', modelName: 'gpt-5.5' }),
    })
    const list = await handleSessionsList('user-1', {})
    const page = await handleSessionMessages('user-1', 'agent-1', 'chat-1', {})
    expect(list.items[0]!.shellClassifierAvailable).toBe(true)
    expect(page!.shellClassifierAvailable).toBe(true)
  })

  it('reports a dedicated model the classifier does not call as unavailable', async () => {
    const convManager = new ConversationManager()
    await seed(convManager, KEY)
    const { handleSessionsList } = createSessionRouteHandlers({
      getConversationManager: () => convManager,
      redactToolError: (_toolName, rawError) => rawError,
      redactTitle: rawTitle => rawTitle,
      approvalSnapshot: noApprovalConfig,
      openHelperCard: () => undefined,
      sessionModel: () => ({ providerType: 'claude', modelName: 'claude-sonnet-4-5' }),
      shellClassifierPair: () => ({ providerType: 'openai', modelName: 'gpt-4.1-mini' }),
    })
    const list = await handleSessionsList('user-1', {})
    expect(list.items[0]!.shellClassifierAvailable).toBe(false)
  })
})

describe('createSessionRouteHandlers — approval mode view', () => {
  it('an rpc session view reports the allow_all ceiling of a loaded Host that sets none', async () => {
    const convManager = new ConversationManager()
    let hostLoaded = true
    let hostSpec: ApprovalConfigSnapshot['hostSpec'] = undefined
    const { handleSessionsList } = createSessionRouteHandlers({
      getConversationManager: () => convManager,
      redactToolError: (_toolName, rawError) => rawError,
      redactTitle: rawTitle => rawTitle,
      approvalSnapshot: () => ({ effective: undefined, hostSpec, hostLoaded }),
      openHelperCard: () => undefined,
      sessionModel: noHostModel,
    })
    const conv = await convManager.getOrCreate('user-A:rpc:agent-x:chat-1', {
      channelType: 'rpc',
      approvalMode: 'auto',
    })
    await convManager.startTurn(conv, 'q', 'task')
    await convManager.completeTurn(conv, 'a')
    // A row whose channel type is null reads a manual ceiling.
    const untyped = await convManager.getOrCreate('user-A:rpc:agent-x:chat-2', {
      approvalMode: 'auto',
    })
    expect(untyped.channel_type).toBeUndefined()
    await convManager.startTurn(untyped, 'q', 'task')
    await convManager.completeTurn(untyped, 'a')

    const loaded = await handleSessionsList('user-A', {})
    expect(loaded.items).toHaveLength(2)
    expect(loaded.items.find(item => item.chatId === 'chat-1')).toMatchObject({
      approvalMode: 'auto',
      modeCeiling: 'allow_all',
      effectiveApprovalMode: 'auto',
    })
    expect(loaded.items.find(item => item.chatId === 'chat-2')).toMatchObject({
      approvalMode: 'auto',
      modeCeiling: 'manual',
      effectiveApprovalMode: 'manual',
    })

    // Witness: the view reads the live snapshot. A present manual ceiling
    // holds the rpc session's stored auto at manual.
    hostSpec = { defaultPolicy: 'channel_users', channels: {}, modeCeiling: 'manual' }
    const lowered = await handleSessionsList('user-A', {})
    expect(lowered.items.find(item => item.chatId === 'chat-1')).toMatchObject({
      approvalMode: 'auto',
      modeCeiling: 'manual',
      effectiveApprovalMode: 'manual',
    })

    // A present allow_all ceiling lets the stored auto run; the untyped row
    // stays at its manual cap.
    hostSpec = { defaultPolicy: 'channel_users', channels: {}, modeCeiling: 'allow_all' }
    const present = await handleSessionsList('user-A', {})
    expect(present.items.find(item => item.chatId === 'chat-1')).toMatchObject({
      approvalMode: 'auto',
      modeCeiling: 'allow_all',
      effectiveApprovalMode: 'auto',
    })
    expect(present.items.find(item => item.chatId === 'chat-2')).toMatchObject({
      approvalMode: 'auto',
      modeCeiling: 'allow_all',
      channelCap: 'manual',
      effectiveApprovalMode: 'manual',
    })

    // Hand-built snapshot: an allow_all spec with hostLoaded=false. No
    // production path produces this pair. It is the one step of this test in
    // which only the hostLoaded rule gives the manual ceiling, so it pins that
    // the route passes the live snapshot to readModeCeiling unchanged.
    hostLoaded = false
    const unread = await handleSessionsList('user-A', {})
    expect(unread.items).toHaveLength(2)
    for (const chatId of ['chat-1', 'chat-2']) {
      expect(unread.items.find(item => item.chatId === chatId)).toMatchObject({
        approvalMode: 'auto',
        modeCeiling: 'manual',
        effectiveApprovalMode: 'manual',
      })
    }

    // The agent's state before its first Host read: no spec, not loaded. The
    // route is served only after that read, so this pins the defensive default.
    hostSpec = undefined
    const unreadNoSpec = await handleSessionsList('user-A', {})
    expect(unreadNoSpec.items).toHaveLength(2)
    for (const item of unreadNoSpec.items) {
      expect(item).toMatchObject({
        approvalMode: 'auto',
        modeCeiling: 'manual',
        effectiveApprovalMode: 'manual',
      })
    }
  })
})

// Task 14: a helper's approval card is in none of the parent's own records, so
// a reload reads it from the broker. The cards below are published by the REAL
// helper-approval broker on a real AgentStateMachine, not hand-built.
describe('createSessionRouteHandlers — an open helper card on reload', () => {
  const OWNER = 'user-A'
  const HOST_REF = 'host-ref-fixture'
  const CHAT = 'chat-helper'
  const SESSION_KEY = `${OWNER}:rpc:agent-x:${CHAT}`
  const PARENT = 'task-parent'
  // A secret the Host knows only now: the card was published before it was
  // rotated in, so the reporter did not redact it.
  const ROTATED = { name: 'ROTATED_TOKEN', value: 'fake-rotated-secret-fixture-77b2' }
  const registered: string[] = []

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    for (const taskId of registered.splice(0)) progressReporterRegistry.delete(taskId)
    vi.useRealTimers()
  })

  /** A manual connector call, as an ordinary card builds it. */
  function connectorApproval(requestId: string): PendingApproval {
    return {
      request_id: requestId,
      tool_name: 'jira__create_issue',
      tool_kind: 'mcp_server_tool',
      tool_source_ref: 'jira',
      parameters: { summary: 'Quarterly report' },
      description: 'Create a Jira issue',
      tool_call_id: `call-${requestId}`,
      context_snapshot: [],
      authorization_scope: 'turn_tools',
    }
  }

  /** An auto shell call the classifier escalated: its gate approval carries shellCard. */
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

  async function startParent() {
    const lifecycle = new TaskLifecycle()
    const queue = new MessageQueue()
    queue.setLifecycle(lifecycle)
    const agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      approvalTimeout: 60_000,
    })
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
      },
      priority: 'normal',
      status: 'pending',
      conversationHistory: [],
      createdAt: new Date(),
    } as unknown as Task
    ;(agent as unknown as { activeExecutors: Map<string, unknown> }).activeExecutors.set(PARENT, {
      executorState: 'processing',
      pendingApproval: undefined,
      sessionKey: SESSION_KEY,
      sourceTask,
      resumeAfterApproval: vi.fn(async () => {}),
      deny: vi.fn(async () => {}),
      abort: vi.fn(),
      waitForCompletion: vi.fn(async () => {}),
    })
    // No ConfigStore secret yet: the reporter publishes the command as it is.
    const reporter = new SseProgressReporter(PARENT, lifecycle, new BasicSafety(() => []))
    progressReporterRegistry.set(PARENT, reporter)
    registered.push(PARENT)
    const events: ProgressEvent[] = []
    reporter.subscribe(event => events.push(event))

    const convManager = new ConversationManager()
    const conv = await convManager.getOrCreate(SESSION_KEY)
    await convManager.startTurn(conv, 'research these companies', PARENT)

    const secretSafety = new BasicSafety(() => [ROTATED])
    const handlers = createSessionRouteHandlers({
      getConversationManager: () => convManager,
      redactToolError: (_toolName, rawError) => rawError,
      redactTitle: raw =>
        secretSafety.sanitizeFreeformContent(raw, { secretWarning: 'secret in title' }).content,
      approvalSnapshot: noApprovalConfig,
      openHelperCard: key => agent.openHelperCardForSession(key),
      sessionModel: noHostModel,
    })

    const ask = (name: string, approval: PendingApproval) =>
      agent.getHelperApprovalBroker().request({
        parentTaskId: PARENT,
        helperKey: `1-${name}`,
        label: name,
        approval,
        recheck: () => ({ kind: 'card' as const }),
        onQueued: () => {},
        onVisible: () => {},
        onSettled: (_outcome: HelperCardOutcome) => {},
        signal: new AbortController().signal,
      })
    const decide = async (requestId: string) => {
      const result = await agent.handleApproval(OWNER, requestId, false, 'rpc', HOST_REF)
      await vi.advanceTimersByTimeAsync(0)
      return result
    }
    const suspended = (): SuspendedEvent[] =>
      events.flatMap(event => (event.type === 'suspended' ? [event.data] : []))
    return { agent, handlers, ask, decide, suspended }
  }

  async function views(h: Awaited<ReturnType<typeof startParent>>) {
    const list = await h.handlers.handleSessionsList(OWNER, {})
    const messages = await h.handlers.handleSessionMessages(OWNER, 'agent-x', CHAT, {})
    return { list: list.items.find(item => item.chatId === CHAT), messages }
  }

  it('a manual connector card: both views are awaiting_approval and carry the stored payload', async () => {
    const h = await startParent()
    // Before any card: the stored state is processing and no card is shown.
    const before = await views(h)
    expect(before.list?.state).toBe('processing')
    expect(before.list?.pendingApproval).toBeUndefined()

    void h.ask('jira', connectorApproval('req-jira'))
    const stored = h.agent.openHelperCardForSession(SESSION_KEY)
    expect(stored).toMatchObject({ requestId: 'req-jira', alwaysApproveAllowed: false })
    expect(stored?.displayName).toContain('Helper jira')

    const after = await views(h)
    for (const view of [after.list, after.messages]) {
      expect(view?.state).toBe('awaiting_approval')
      expect(view?.pendingApproval).toEqual(stored)
      expect(view?.pendingApproval).not.toHaveProperty('shellCard')
    }
  })

  it('an auto shell card: the preview is redacted on both views and shellCard is dropped', async () => {
    const h = await startParent()
    void h.ask('ops', shellApproval('req-ops', `deploy --token ${ROTATED.value}`))
    const stored = h.agent.openHelperCardForSession(SESSION_KEY)
    // The broker stored the preview as the reporter published it, unredacted.
    expect(stored?.inputPreview?.text).toContain(ROTATED.value)
    expect(stored).not.toHaveProperty('shellCard')

    const { list, messages } = await views(h)
    for (const view of [list, messages]) {
      expect(view?.state).toBe('awaiting_approval')
      expect(view?.pendingApproval).toMatchObject({
        requestId: 'req-ops',
        displayName: stored?.displayName,
        alwaysApproveAllowed: false,
      })
      expect(view?.pendingApproval).not.toHaveProperty('shellCard')
      expect(
        (view?.pendingApproval as SuspendedCardPayload | undefined)?.inputPreview?.text
      ).toContain('deploy --token')
      expect(JSON.stringify(view)).not.toContain(ROTATED.value)
      // Redaction changed the command, so the preview is not claimed exact.
      expect(
        (view?.pendingApproval as SuspendedCardPayload | undefined)?.inputPreview?.truncated
      ).toBe(true)
    }
  })

  it.each([
    ['a connector card, with no input preview', connectorApproval('req-label')],
    ['a shell card, with an input preview', shellApproval('req-label', 'printf ok')],
  ])(
    '%s: a label holding a secret rotated in after the card was published is redacted in the display name on both views',
    async (_name, approval) => {
      const h = await startParent()
      void h.ask(ROTATED.value, approval)
      const stored = h.agent.openHelperCardForSession(SESSION_KEY)
      // The broker stored the display name as the reporter published it.
      expect(stored?.displayName).toContain(`Helper ${ROTATED.value}: `)
      expect(Boolean(stored?.inputPreview)).toBe(approval.tool_name === 'shell_exec')

      const { list, messages } = await views(h)
      for (const view of [list, messages]) {
        expect(view?.state).toBe('awaiting_approval')
        expect(view?.pendingApproval?.displayName).toBe(
          stored!.displayName.replace(ROTATED.value, '[REDACTED:ROTATED_TOKEN]')
        )
        expect(JSON.stringify(view)).not.toContain(ROTATED.value)
      }
    }
  )

  it('after the decision both views show the next queued card, then processing', async () => {
    const h = await startParent()
    void h.ask('a', connectorApproval('req-a'))
    void h.ask('b', connectorApproval('req-b'))
    expect((await views(h)).list?.pendingApproval?.requestId).toBe('req-a')

    expect(await h.decide('req-a')).toEqual({ success: true })
    const next = h.agent.openHelperCardForSession(SESSION_KEY)
    expect(next?.requestId).toBe('req-b')
    const second = await views(h)
    for (const view of [second.list, second.messages]) {
      expect(view?.state).toBe('awaiting_approval')
      expect(view?.pendingApproval).toEqual(next)
    }

    expect(await h.decide('req-b')).toEqual({ success: true })
    expect(h.agent.openHelperCardForSession(SESSION_KEY)).toBeUndefined()
    const last = await views(h)
    for (const view of [last.list, last.messages]) {
      expect(view?.state).toBe('processing')
      expect(view?.pendingApproval).toBeUndefined()
    }
  })
})
