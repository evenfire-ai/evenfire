import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import type * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { buildAttachmentFileReference, classifyBytes } from '@clerum/gfs-interaction-policy'
import { type PendingCronResult, wireCronDispatch } from '../agent/cronDispatch'
import { CronScheduler } from '../agent/cronScheduler'
import { createIncomingAdmission } from '../agent/incomingAdmission'
import { AgentStateMachine } from '../agent/stateMachine'
import { TaskLimitError } from '../agent/taskExecutionBudget'
import type { TaskExecutor } from '../agent/taskExecutor'
import { config } from '../config'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../core/conversation/persistence/__tests__/testHelpers'
import { SqliteColdStartLoader } from '../core/conversation/persistence/sqliteColdStartLoader'
import { WorkflowBrokerRequestError } from '../core/tools/workflowBrokerClient'
import { type ChatMessage, FinishReason } from '../core/types'
import { createDispatcher, dispatch } from '../db/worker/dispatcher'
import type { RetainedChannelAttachmentRow } from '../db/worker/protocol'
import {
  ChannelAttachmentStore,
  normalizeChannelFilename,
  prepareChannelAttachmentStoreAtBoot,
  validateStrictChannelImageContainer,
} from '../internalTools/channelAttachmentStore'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { PNG_2X2_BASE64 } from '../llm/__tests__/codexImageFixtures'
import { PromptCache } from '../llm/promptCache'
import { handleProviderMessageAuthorization, mainRpcTestSeams } from '../main'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { progressReporterRegistry } from '../progress/sseProgressReporter'
import { MessageQueue } from '../queue/messageQueue'
import { ResultStore } from '../resultStore'
import {
  ChannelAttachmentIngestTracker,
  createChannelAttachmentIngestHandler,
} from '../server/channelAttachmentIngest'
import type { IncomingMessage, ProviderIdentity } from '../server/types'
import { SessionProcessor } from '../session'
import { parseSessionKey } from '../session/types'
import { workspaceOrTargetKeyForIdentity } from '../workflow/channelIdentity'
import { resolveProviderWorkflowCallerContext } from '../workflow/providerWorkflowCallerContextClient'
import { deriveUserKeyFromSessionKey } from '../workspace/userKey'
import { putTestBuffer } from './channelAttachmentTestHelpers'

// control-api's resolve answers, recorded from the live route by its resolve route test.
const RECORDED_RESOLVE_ANSWERS = (
  JSON.parse(
    readFileSync(
      path.resolve(__dirname, '../../../tests/contracts/control-api-resolve-response-bodies.json'),
      'utf8'
    )
  ) as { cases: Array<{ case: string; status: number; body: Record<string, unknown> }> }
).cases

function recordedResolveAnswer(name: string) {
  const found = RECORDED_RESOLVE_ANSWERS.find(entry => entry.case === name)
  if (!found) throw new Error(`No recorded resolve answer named "${name}"`)
  return found
}

// The error the broker client raises for a recorded non-ok answer.
function recordedResolveRefusal(name: string): WorkflowBrokerRequestError {
  const recorded = recordedResolveAnswer(name)
  if (recorded.status < 400) throw new Error(`Recorded answer "${name}" is not a refusal`)
  return new WorkflowBrokerRequestError(
    recorded.status,
    String(recorded.body.error),
    `recorded answer: ${name}`
  )
}

function recordedResolvedUserId(name: string): string {
  const recorded = recordedResolveAnswer(name)
  if (recorded.status !== 200 || typeof recorded.body.userId !== 'string') {
    throw new Error(`Recorded answer "${name}" names no user`)
  }
  return recorded.body.userId
}

const SLACK_WORKFLOW_ACCESS_DENIED =
  'Could not verify this Slack workspace conversation for workflow access.'

vi.mock('../workflow/providerWorkflowCallerContextClient', () => ({
  resolveProviderWorkflowCallerContext: vi.fn(),
}))

const HEALTHY_STATFS = async () => ({
  bsize: 4096n,
  blocks: (100n * 1024n * 1024n * 1024n) / 4096n,
  bavail: (50n * 1024n * 1024n * 1024n) / 4096n,
})

/**
 * Waits until the run that suspended on an approval has returned to the
 * SessionProcessor. In production a decision follows a person reading the
 * card, long after the run returned; an in-process test that decides in the
 * same tick would land in the run's tail instead.
 */
async function waitForSuspendedRun(sessionProcessor: SessionProcessor, key: string): Promise<void> {
  await vi.waitFor(() =>
    expect(
      (sessionProcessor as unknown as { suspendedSessions: Set<string> }).suspendedSessions.has(key)
    ).toBe(true)
  )
}

function makeIdentity(
  medium: 'telegram' | 'slack' | 'teams',
  userId: string,
  channelId: string,
  workspaceId?: string
): ProviderIdentity {
  return {
    medium,
    providerUserId: userId,
    ...(workspaceId ? { providerWorkspaceId: workspaceId } : {}),
    providerChannelId: channelId,
    ...(medium === 'teams' ? { providerChannelType: 'channel' } : {}),
    providerTarget: {
      hostRef: 'ns/host-appr',
      communicationChannelNamespace: 'channels',
      communicationChannelName: `${medium}-bot`,
    },
  }
}

async function seedAttachment(params: {
  store: ChannelAttachmentStore
  storeHandle: StoreHandle
  bytes: Buffer
  filename: string
  declaredMediaType: string
  medium?: 'telegram' | 'slack' | 'teams'
  sender?: string
  channelId?: string
  threadId?: string
  linkedUserId?: string
  expiresAtEpoch?: number
  /** A literal key for a row an earlier writer left. */
  sessionKey?: string
}): Promise<{ attachmentId: string; sessionKey: string }> {
  const medium = params.medium ?? 'telegram'
  const sender = params.sender ?? 'u-prov'
  const channelId = params.channelId ?? 'chat-appr'
  const linkedUserId = params.linkedUserId ?? 'linked-user-a'
  // The session of makeIdentity's CommunicationChannel (channels/<medium>-bot).
  // Callers seed Telegram rows only, so no Teams channel id normalisation applies.
  const sessionKey =
    params.sessionKey ??
    `${sender}:${medium}:${channelId}|cc=channels/${medium}-bot:${params.threadId ?? 'default'}`
  const put = await putTestBuffer(params.store, { bytes: params.bytes, linkedUserId })
  const classification = classifyBytes({
    bytes: params.bytes,
    totalByteLength: params.bytes.length,
    declaredMediaType: params.declaredMediaType,
    filename: params.filename,
  })
  const name = normalizeChannelFilename(
    params.filename,
    classification.class,
    put.attachmentId.slice(0, 8)
  )
  const ref = buildAttachmentFileReference({
    attachmentId: put.attachmentId,
    messageId: `msg-${randomUUID().slice(0, 8)}`,
    name,
    declaredMediaType: params.declaredMediaType,
    byteLength: put.byteLength,
    digestHex: put.sha256,
    classification,
  })
  if (!ref.ok) throw new Error(ref.message)

  const isImg = classification.class === 'png' || classification.class === 'jpeg'
  const framing = isImg
    ? validateStrictChannelImageContainer(params.bytes, classification.class)
    : { width: null, height: null, visualValid: false }

  const now = Math.floor(Date.now() / 1000)
  const row: RetainedChannelAttachmentRow = {
    attachment_id: put.attachmentId,
    session_key: sessionKey,
    linked_user_id: linkedUserId,
    provider_event_id: `evt-${randomUUID().slice(0, 8)}`,
    provider_attachment_id: `patt-${randomUUID().slice(0, 8)}`,
    storage_rel_path: put.storageRelPath,
    sha256: put.sha256,
    byte_length: put.byteLength,
    file_reference_json: JSON.stringify(ref.value),
    width: framing.width,
    height: framing.height,
    visual_valid: framing.visualValid ? 1 : 0,
    created_at: now,
    expires_at: params.expiresAtEpoch ?? now + 86_400,
    status: 'ready',
  }
  await params.storeHandle.store.insertChannelAttachment!(row)
  return { attachmentId: put.attachmentId, sessionKey }
}

describe('Channel attachment approval resume, revocation, races & scoping (S38, S39, S62, S74, S76, S79, S80, S85, S87)', () => {
  let tmpDir: string
  let dbPath: string
  const origEnableApproval = config.enableApproval
  const origServerPort = config.serverPort

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-ch-appr-'))
    dbPath = path.join(tmpDir, 'state.db')
    config.enableApproval = true
    vi.mocked(resolveProviderWorkflowCallerContext).mockReset()
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    config.serverPort = origServerPort
    mainRpcTestSeams.setAgent(null)
    mainRpcTestSeams.setMessageQueue(null)
    mainRpcTestSeams.setTaskLifecycle(null)
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  function buildPod(opts: {
    dbPath: string
    tmpDir: string
    resolveCaller: (
      msg: IncomingMessage
    ) => Promise<{ targetUserId?: string; conversationId?: string } | null>
    llmResponder?: (
      messages: ChatMessage[],
      callIndex: number
    ) => Promise<{
      content: string | null
      tool_calls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }> | null
      finish_reason?: FinishReason
    }>
    mcpCallTool?: ReturnType<typeof vi.fn>
    approvalTools?: Record<string, boolean>
    /** main.ts's own map, for scenarios that poll through handleTaskResult. */
    pendingTaskResults?: ResultStore<PendingTaskEntry>
  }) {
    const storeHandle = makeSqliteStore({ dbPath: opts.dbPath })
    const attachmentStore = new ChannelAttachmentStore({
      hostWorkspaceRoot: opts.tmpDir,
      sessionStoreMode: 'sqlite',
      statfsFn: HEALTHY_STATFS,
    })
    void prepareChannelAttachmentStoreAtBoot(attachmentStore, {
      listChannelAttachmentInventory: () => storeHandle.store.listChannelAttachmentInventory!(),
    })
    const promptCache = new PromptCache()
    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    const pendingTaskResults =
      opts.pendingTaskResults ?? new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
    const resolverSpy = vi.fn(opts.resolveCaller)
    const agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      channelCallerContextResolver: resolverSpy,
    })
    agent.setConversationStore(storeHandle.store)
    agent.setChannelAttachmentStore(attachmentStore)
    agent.setPromptCache(promptCache)
    agent.setPendingTaskResults(pendingTaskResults)
    agent.setApprovalConfig(
      {
        defaultPolicy: 'allow_all',
        tools: opts.approvalTools ?? { shell_exec: true, srv__gated_action: true },
      } as never,
      undefined,
      false
    )

    const capturedPrompts: ChatMessage[][] = []
    let callIdx = 0
    const llmMock = vi.fn(async (messages: ChatMessage[]) => {
      capturedPrompts.push(messages.map(m => ({ ...m })))
      if (opts.llmResponder) {
        const out = await opts.llmResponder(messages, callIdx++)
        return {
          content: out.content,
          tool_calls: out.tool_calls ?? null,
          usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
          finish_reason: out.finish_reason ?? FinishReason.Stop,
        }
      }
      callIdx++
      return {
        content: `ok-${callIdx}`,
        tool_calls: null,
        usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
        finish_reason: FinishReason.Stop,
      }
    })
    agent.setLLMProvider(
      {
        completeSingleTurn: vi.fn(),
        completeSingleTurnWithTools: llmMock,
        getProviderType: () => 'openai' as const,
        getVisualDeliveryLimits: () => null,
      } as never,
      'gpt-4o'
    )
    agent.setImageInputResolver(() => ({
      capability: {
        state: 'supported',
        evidence: {
          source: 'curated',
          reference: 'https://unit.invalid/vision',
          checkedAt: '2026-10-02T00:00:00Z',
        },
      },
    }))
    const mcpCallTool =
      opts.mcpCallTool ?? vi.fn(async () => ({ content: [{ type: 'text', text: 'mcp-tool-ran' }] }))
    agent.setMcpManager({
      configuredConnectors: () => [],
      getAllTools: () => [
        {
          name: 'srv__gated_action',
          description: 'A gated test tool',
          inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
          serverName: 'srv',
        },
      ],
      callTool: mcpCallTool,
    } as never)

    const sessionProcessor = new SessionProcessor({
      maxConcurrent: 4,
      lifecycle,
      executor: task => agent.executeTask(task),
    })
    agent.setSessionProcessor(sessionProcessor)
    agent.setColdStartLoader(new SqliteColdStartLoader(storeHandle.store))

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

    const sendAsync = (msg: IncomingMessage) =>
      new IncomingMessageHandler(msg, {
        messageQueue: queue,
        agent,
        pendingTaskResults,
        getModel: () => 'gpt-4o',
        sanitizeAttachments: a => a,
        sessionProcessor,
        taskLifecycle: lifecycle,
      }).executeAsync()

    return {
      storeHandle,
      attachmentStore,
      promptCache,
      queue,
      lifecycle,
      pendingTaskResults,
      agent,
      sessionProcessor,
      resolverSpy,
      llmMock,
      mcpCallTool,
      capturedPrompts,
      send,
      sendAsync,
      shutdown: async () => {
        await agent.stop()
        await storeHandle.shutdown()
      },
      coldCrash: async () => {
        await storeHandle.shutdown()
      },
    }
  }

  it('S38 & S39: warm & cold approval resume preserve channelAttachmentIds/linkedUserId/allowlisted providerIdentity with 0 base64 in context_snapshot and read retained file; mid-session revocation denies access', async () => {
    const toolOutputs: Record<string, string> = {}
    let fileId = ''
    let pngId = ''
    let reqWarm = ''
    let reqCold = ''
    let liveLinkedUser: string | null = 'linked-user-a'

    const pod1 = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg =>
        liveLinkedUser ? { targetUserId: liveLinkedUser, conversationId: msg.channelId } : null,
      llmResponder: async (messages, idx) => {
        for (const m of messages) {
          if (m.role === 'tool' && m.tool_call_id) toolOutputs[m.tool_call_id] = m.content
        }
        if (idx === 0) {
          // Turn 1: suspend on gated MCP tool (warm approval)
          return {
            content: null,
            tool_calls: [
              { id: 'tc-warm-gate', name: 'srv__gated_action', arguments: { note: 'warm' } },
            ],
            finish_reason: FinishReason.ToolUse,
          }
        }
        if (idx === 1) {
          // After warm approval resumes, read retained file via clerum__attachment_read
          return {
            content: null,
            tool_calls: [
              {
                id: 'tc-warm-read',
                name: 'clerum__attachment_read',
                arguments: { attachmentId: fileId },
              },
            ],
            finish_reason: FinishReason.ToolUse,
          }
        }
        if (idx === 2) {
          return { content: 'Warm resume read succeeded' }
        }
        // Turn 2: suspend again for cold pod restart test
        return {
          content: null,
          tool_calls: [
            { id: 'tc-cold-gate', name: 'srv__gated_action', arguments: { note: 'cold' } },
          ],
          finish_reason: FinishReason.ToolUse,
        }
      },
    })

    try {
      const f = await seedAttachment({
        store: pod1.attachmentStore,
        storeHandle: pod1.storeHandle,
        bytes: Buffer.from('RETAINED-RESUME-TOKEN-3839'),
        filename: 'memo.txt',
        declaredMediaType: 'text/plain',
      })
      fileId = f.attachmentId
      const p = await seedAttachment({
        store: pod1.attachmentStore,
        storeHandle: pod1.storeHandle,
        bytes: Buffer.from(PNG_2X2_BASE64, 'base64'),
        filename: 'secret.png',
        declaredMediaType: 'image/png',
      })
      pngId = p.attachmentId

      // S38: Warm suspend & approve
      const t1 = await pod1.send({
        content: 'Run gated action then read memo.txt',
        channelType: 'telegram',
        channelId: 'chat-appr',
        sender: 'u-prov',
        timestamp: new Date().toISOString(),
        messageId: 'm-warm-1',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('telegram', 'u-prov', 'chat-appr'),
        channelAttachmentIds: [fileId, pngId],
      })
      expect(t1.status).toBe('waiting_approval')
      reqWarm = t1.approval!.requestId

      // Verify pending_approvals.context_snapshot has 0 raw base64 image bytes!
      const rawRow = pod1.storeHandle.worker.db
        .prepare(
          'SELECT context_snapshot, source_message FROM pending_approvals WHERE request_id = ?'
        )
        .get(reqWarm) as { context_snapshot: string; source_message: string }
      expect(rawRow.context_snapshot).not.toContain(PNG_2X2_BASE64)
      const persistedSrc = JSON.parse(rawRow.source_message) as Record<string, unknown>
      expect(persistedSrc.linkedUserId).toBe('linked-user-a')
      expect(persistedSrc.channelAttachmentIds).toEqual([fileId, pngId])
      expect(persistedSrc.providerIdentity).toMatchObject({
        medium: 'telegram',
        providerUserId: 'u-prov',
      })

      const warmOk = await pod1.agent.handleApproval(
        'u-prov',
        reqWarm,
        false,
        'telegram',
        'chat-appr'
      )
      expect(warmOk.success).toBe(true)
      await vi.waitFor(() => {
        expect(toolOutputs['tc-warm-read']).toContain('RETAINED-RESUME-TOKEN-3839')
      })

      // Suspend Turn 2 for S39 cold restart
      const t2 = await pod1.send({
        content: 'Run cold gated action',
        channelType: 'telegram',
        channelId: 'chat-appr',
        sender: 'u-prov',
        timestamp: new Date().toISOString(),
        messageId: 'm-cold-2',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('telegram', 'u-prov', 'chat-appr'),
        channelAttachmentIds: [fileId, pngId],
      })
      expect(t2.status).toBe('waiting_approval')
      reqCold = t2.approval!.requestId
    } finally {
      await pod1.coldCrash()
    }

    // Pod 2: Cold restart -> bootstrap() -> approve -> reads retained attachment cleanly!
    const pod2 = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg =>
        liveLinkedUser ? { targetUserId: liveLinkedUser, conversationId: msg.channelId } : null,
      llmResponder: async (messages, idx) => {
        for (const m of messages) {
          if (m.role === 'tool' && m.tool_call_id) toolOutputs[m.tool_call_id] = m.content
        }
        if (idx === 0) {
          return {
            content: null,
            tool_calls: [
              {
                id: 'tc-cold-read',
                name: 'clerum__attachment_read',
                arguments: { attachmentId: fileId },
              },
            ],
            finish_reason: FinishReason.ToolUse,
          }
        }
        return { content: 'Cold resume completed' }
      },
    })
    try {
      await pod2.agent.bootstrap()
      const coldOk = await pod2.agent.handleApproval(
        'u-prov',
        reqCold,
        false,
        'telegram',
        'chat-appr'
      )
      expect(coldOk.success).toBe(true)
      await vi.waitFor(() => {
        expect(toolOutputs['tc-cold-read']).toContain('RETAINED-RESUME-TOKEN-3839')
      })

      // S39 revocation witness: revoke link between turns -> 0 LLM calls / 0 attachment disclosure; re-linking restores access!
      const llmBeforeRevoke = pod2.llmMock.mock.calls.length
      liveLinkedUser = null
      const revokedTurn = await pod2.send({
        content: 'Read memo.txt while revoked',
        channelType: 'telegram',
        channelId: 'chat-appr',
        sender: 'u-prov',
        timestamp: new Date().toISOString(),
        messageId: 'm-revoked-39',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('telegram', 'u-prov', 'chat-appr'),
      })
      expect(revokedTurn.success).toBe(true)
      expect(pod2.llmMock.mock.calls.length).toBe(llmBeforeRevoke)
      expect(revokedTurn.response).not.toContain('RETAINED-RESUME-TOKEN-3839')

      // Re-link same linked-user-a -> access restored!
      liveLinkedUser = 'linked-user-a'
      const restoredTurn = await pod2.send({
        content: 'Read memo.txt after relink',
        channelType: 'telegram',
        channelId: 'chat-appr',
        sender: 'u-prov',
        timestamp: new Date().toISOString(),
        messageId: 'm-restored-39',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('telegram', 'u-prov', 'chat-appr'),
      })
      expect(restoredTurn.success).toBe(true)
      expect(pod2.llmMock.mock.calls.length).toBeGreaterThan(llmBeforeRevoke)
    } finally {
      await pod2.shutdown()
    }
  })

  it('S62: Teams channel thread releases normalized suspendedSessions across approve, deny, cancel, and revocation branches', async () => {
    let liveUser: string | null = 'linked-teams-a'
    const rawChannelId = '19:room@thread.tacv2;messageid=555'
    let nextShouldSuspend = false

    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg =>
        liveUser ? { targetUserId: liveUser, conversationId: msg.channelId } : null,
      llmResponder: async (_messages, idx) => {
        if (nextShouldSuspend) {
          nextShouldSuspend = false
          return {
            content: null,
            tool_calls: [
              { id: `tc-teams-${idx}`, name: 'srv__gated_action', arguments: { note: 't' } },
            ],
            finish_reason: FinishReason.ToolUse,
          }
        }
        return { content: `teams-done-${idx}` }
      },
    })

    const sendTeams = (content: string, threadId: string) =>
      pod.send({
        content,
        channelType: 'teams',
        channelId: rawChannelId,
        sender: 'teams-u1',
        threadId,
        timestamp: new Date().toISOString(),
        messageId: `act-${randomUUID().slice(0, 8)}`,
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: liveUser ?? 'linked-teams-a',
        providerIdentity: makeIdentity('teams', 'teams-u1', rawChannelId, 'tenant-1'),
      })

    try {
      // Branch 1: approve releases suspended session
      nextShouldSuspend = true
      const r1 = await sendTeams('Branch 1 approve', 't-approve')
      expect(r1.status).toBe('waiting_approval')
      await waitForSuspendedRun(
        pod.sessionProcessor,
        'teams-u1:teams:19:room@thread.tacv2|cc=channels/teams-bot:t-approve'
      )
      const a1 = await pod.agent.handleApproval(
        'teams-u1',
        r1.approval!.requestId,
        false,
        'teams',
        rawChannelId
      )
      expect(a1.success).toBe(true)
      const f1 = await sendTeams('Followup 1', 't-approve')
      expect(f1.success).toBe(true)

      // Branch 2: deny releases suspended session
      nextShouldSuspend = true
      const r2 = await sendTeams('Branch 2 deny', 't-deny')
      expect(r2.status).toBe('waiting_approval')
      await waitForSuspendedRun(
        pod.sessionProcessor,
        'teams-u1:teams:19:room@thread.tacv2|cc=channels/teams-bot:t-deny'
      )
      const d2 = await pod.agent.handleDenial(
        'teams-u1',
        r2.approval!.requestId,
        'teams',
        rawChannelId
      )
      expect(d2.success).toBe(true)
      const f2 = await sendTeams('Followup 2', 't-deny')
      expect(f2.success).toBe(true)

      // Branch 3: lifecycle cancel releases suspended session
      nextShouldSuspend = true
      const r3 = await sendTeams('Branch 3 cancel', 't-cancel')
      expect(r3.status).toBe('waiting_approval')
      pod.lifecycle.transition(r3.approval!.taskId, 'cancelled', 'user_requested')
      const f3 = await sendTeams('Followup 3', 't-cancel')
      expect(f3.success).toBe(true)

      // Branch 4: X11 relink. The reconcile ends the waiting approval and
      // releases the suspended session; the card can no longer be decided.
      nextShouldSuspend = true
      const r4 = await sendTeams('Branch 4 revoke', 't-revoke')
      expect(r4.status).toBe('waiting_approval')
      liveUser = 'linked-teams-b'
      await pod.agent.reconcileChannelIdentity({
        medium: 'teams',
        workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(
          makeIdentity('teams', 'teams-u1', rawChannelId, 'tenant-1')
        ),
        providerUserId: 'teams-u1',
        channelScope: null,
        liveLinkedUserId: 'linked-teams-b',
      })
      const rev4 = await pod.agent.handleApproval(
        'teams-u1',
        r4.approval!.requestId,
        false,
        'teams',
        rawChannelId
      )
      expect(rev4).toEqual({
        success: false,
        error: `No pending approval for request ${r4.approval!.requestId}`,
        code: 'approval_not_pending',
      })
      const f4 = await sendTeams('Followup 4 User B', 't-revoke')
      expect(f4.success).toBe(true)
    } finally {
      await pod.shutdown()
    }
  })

  it('S74 & S80: handleProviderMessageAuthorization proactively reconciles obsolete approvals and scopes 403 channel_access_denied strictly to C2 and 404/resolved strictly to workspace W1', async () => {
    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg => ({
        targetUserId: 'linked-user-a',
        conversationId: msg.channelId,
      }),
      llmResponder: async (_messages, idx) => {
        if (idx === 0) {
          return {
            content: null,
            tool_calls: [{ id: 'tc-c1', name: 'srv__gated_action', arguments: { note: 'c1' } }],
            finish_reason: FinishReason.ToolUse,
          }
        }
        return { content: `after-reconcile-${idx}` }
      },
    })
    mainRpcTestSeams.setAgent(pod.agent)

    try {
      // User A suspends approval A1 in authorized Channel C1 of Workspace W1
      const c1Res = await pod.send({
        content: 'Run gated in C1',
        channelType: 'slack',
        channelId: 'C1',
        sender: 'U_SCOPED',
        timestamp: new Date().toISOString(),
        messageId: 'm-c1',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'U_SCOPED', 'C1', 'W1'),
      })
      expect(c1Res.status).toBe('waiting_approval')
      const reqA1 = c1Res.approval!.requestId

      // S80 Case 1: 403 communication_channel_access_denied in C2 (W1) MUST leave A1 in C1 intact!
      vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
        new WorkflowBrokerRequestError(403, 'communication_channel_access_denied', 'denied C2')
      )
      const authC2 = await handleProviderMessageAuthorization({
        providerIdentity: makeIdentity('slack', 'U_SCOPED', 'C2', 'W1'),
      })
      expect(authC2).toEqual({
        authorized: false,
        reason: 'unresolved',
        noticeReason: 'missing_channel_grant',
      })
      expect(pod.agent.getPendingApprovals().map(a => a.requestId)).toEqual([reqA1])

      // S80 Case 2: 404 medium_account_not_found in OTHER workspace W2 MUST leave A1 in W1 intact!
      vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
        new WorkflowBrokerRequestError(404, 'medium_account_not_found', 'not linked in W2')
      )
      const authW2 = await handleProviderMessageAuthorization({
        providerIdentity: makeIdentity('slack', 'U_SCOPED', 'C1', 'W2'),
      })
      expect(authW2).toEqual({
        authorized: false,
        reason: 'unresolved',
        noticeReason: 'no_match',
      })
      expect(pod.agent.getPendingApprovals().map(a => a.requestId)).toEqual([reqA1])

      // S74 Case B: User B resolves in W1 -> proactively cancels User A's A1 WITHOUT clicking the card, unblocking m2!
      vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValueOnce({
        callerContext: {
          targetUserId: 'linked-user-b',
          conversationId: 'C1',
        } as never,
      })
      const authUserB = await handleProviderMessageAuthorization({
        providerIdentity: makeIdentity('slack', 'U_SCOPED', 'C1', 'W1'),
      })
      expect(authUserB).toEqual({ authorized: true })
      expect(pod.agent.getPendingApprovals()).toHaveLength(0)

      // Now User B sends m2 in C1 -> executes immediately without deadlock!
      pod.resolverSpy.mockResolvedValue({ targetUserId: 'linked-user-b', conversationId: 'C1' })
      const m2 = await pod.send({
        content: 'User B m2 without clicking card',
        channelType: 'slack',
        channelId: 'C1',
        sender: 'U_SCOPED',
        timestamp: new Date().toISOString(),
        messageId: 'm-userb-74',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-b',
        providerIdentity: makeIdentity('slack', 'U_SCOPED', 'C1', 'W1'),
      })
      expect(m2.success).toBe(true)
      expect(m2.response).toContain('after-reconcile')
    } finally {
      await pod.shutdown()
    }
  })

  // A 403 `communication_channel_access_denied` for CommunicationChannel A
  // ends A's records only. control-api answers that 403 from
  // control-api/src/routes/mcp-host/user-approval-requests.routes.ts:929 and :950
  // (`code: 'communication_channel_access_denied'`, pinned by
  // control-api/test/routes.mcp-host.user-approval-requests.test.ts:1536); the broker
  // client turns it into WorkflowBrokerRequestError(403, code, message), as S80 above does.
  it.each([['authorize'], ['handleIncomingMessage'], ['task-result poll']] as const)(
    'a 403 for CommunicationChannel A at the %s site ends A and keeps every record of CC B',
    async site => {
      config.serverPort = 0
      // main.ts's own result map, so the poll site reads A's entry.
      const mainAgent = mainRpcTestSeams.createAgent(new MessageQueue(), new TaskLifecycle())
      const mainPendingTaskResults = (
        mainAgent as unknown as { pendingTaskResults: ResultStore<PendingTaskEntry> }
      ).pendingTaskResults
      await mainAgent.stop()
      const pod = buildPod({
        dbPath,
        tmpDir,
        pendingTaskResults: mainPendingTaskResults,
        resolveCaller: async msg => ({
          targetUserId: 'linked-user-a',
          conversationId: msg.channelId,
        }),
        llmResponder: async messages => {
          const last = messages[messages.length - 1]
          if (last?.role === 'user' && last.content.includes('GATE')) {
            return {
              content: null,
              tool_calls: [{ id: `tc-${randomUUID()}`, name: 'srv__gated_action', arguments: {} }],
              finish_reason: FinishReason.ToolUse,
            }
          }
          return { content: 'done-42' }
        },
      })
      mainRpcTestSeams.setAgent(pod.agent)
      mainRpcTestSeams.setMessageQueue(pod.queue)
      mainRpcTestSeams.setTaskLifecycle(pod.lifecycle)
      const rpcServer = await mainRpcTestSeams.startRPCServer()
      const rawServer = (rpcServer as unknown as { server: http.Server }).server
      const addr = rawServer.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
      const baseUrl = `http://127.0.0.1:${addr.port}`

      const identityA = makeIdentity('slack', 'S42', 'C42', 'W42')
      const identityB: ProviderIdentity = {
        ...identityA,
        providerTarget: { ...identityA.providerTarget!, communicationChannelName: 'slack-bot-b' },
      }
      const keyA = 'S42:slack:C42|cc=channels/slack-bot:default'
      const keyB = 'S42:slack:C42|cc=channels/slack-bot-b:default'
      const message = (
        messageId: string,
        content: string,
        providerIdentity: ProviderIdentity,
        threadId?: string
      ): IncomingMessage => ({
        content,
        channelType: 'slack',
        channelId: 'C42',
        sender: 'S42',
        ...(threadId ? { threadId } : {}),
        timestamp: new Date().toISOString(),
        messageId,
        hostRef: config.hostName,
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity,
      })
      const db = pod.storeHandle.worker.db
      const sessionState = (key: string) =>
        (
          db.prepare('SELECT state FROM sessions WHERE session_key = ?').get(key) as
            | { state: string }
            | undefined
        )?.state
      const approvalOf = (taskId: string | undefined) => {
        const entry = mainPendingTaskResults.get(taskId!)
        return entry?.status === 'waiting_approval' ? entry.approval?.requestId : undefined
      }

      try {
        // Through A: a pending approval.
        const a = pod.sendAsync(message('m-42-a', 'GATE a', identityA))
        await waitForSuspendedRun(pod.sessionProcessor, keyA)
        await vi.waitFor(() => expect(approvalOf(a.taskId)).toBeDefined())
        const reqA = approvalOf(a.taskId)!
        // Through B, distinct message ids: a waiting executor (b1), a queued task behind it
        // (b2), and a completed task in another thread, which leaves a terminal lifecycle
        // record and a pendingTaskResults entry (b3).
        const b1 = pod.sendAsync(message('m-42-b1', 'GATE b1', identityB))
        await waitForSuspendedRun(pod.sessionProcessor, keyB)
        await vi.waitFor(() => expect(approvalOf(b1.taskId)).toBeDefined())
        const reqB = approvalOf(b1.taskId)!
        const b2 = pod.sendAsync(message('m-42-b2', 'plain b2', identityB))
        const b3 = pod.sendAsync(message('m-42-b3', 'plain b3', identityB, 't42-b3'))
        await vi.waitFor(() => expect(pod.lifecycle.getStatus(b3.taskId!)).toBe('completed'))
        expect(sessionState(keyA)).toBe('awaiting_approval')

        const bRecords = () => ({
          b1Approval: pod.agent.getPendingApprovals().some(p => p.requestId === reqB),
          b1Result: mainPendingTaskResults.get(b1.taskId!)?.status,
          b2Status: pod.lifecycle.getStatus(b2.taskId!),
          b3Status: pod.lifecycle.getStatus(b3.taskId!),
          b3Result: mainPendingTaskResults.get(b3.taskId!)?.status,
        })
        const bBefore = bRecords()
        expect(bBefore).toEqual({
          b1Approval: true,
          b1Result: 'waiting_approval',
          b2Status: 'pending',
          b3Status: 'completed',
          b3Result: 'completed',
        })

        const edgeHeaders = {
          'content-type': 'application/json',
          'x-clerum-edge-caller': 'channel-reader',
          'x-clerum-edge-host-ref': config.hostName,
          'x-clerum-edge-channel-type': 'slack',
          'x-clerum-edge-channel-id': 'C42',
          'x-clerum-edge-sender': 'S42',
        }
        vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
          new WorkflowBrokerRequestError(403, 'communication_channel_access_denied', 'denied A')
        )
        if (site === 'authorize') {
          expect(await handleProviderMessageAuthorization({ providerIdentity: identityA })).toEqual(
            { authorized: false, reason: 'unresolved', noticeReason: 'missing_channel_grant' }
          )
        } else if (site === 'handleIncomingMessage') {
          const res = await fetch(`${baseUrl}/v1/runtime/messages?async=true`, {
            method: 'POST',
            headers: edgeHeaders,
            body: JSON.stringify(message('m-42-a2', 'again through A', identityA)),
          })
          const body = (await res.json()) as { error?: { code: string } }
          expect(body.error?.code).toBe('CHANNEL_IDENTITY_UNRESOLVED')
        } else {
          const res = await fetch(`${baseUrl}/v1/runtime/tasks/${a.taskId}/result`, {
            headers: edgeHeaders,
          })
          const body = (await res.json()) as { error?: { code: string } }
          expect(body.error?.code).toBe('approval_identity_revoked')
        }
        // Witness: the site asked the broker once and got the 403.
        expect(vi.mocked(resolveProviderWorkflowCallerContext)).toHaveBeenCalledTimes(1)

        // A ended: approval gone, executor retired, session ended.
        expect(pod.agent.getPendingApprovals().map(p => p.requestId)).not.toContain(reqA)
        expect(pod.lifecycle.get(a.taskId!)).toBeNull()
        expect(mainPendingTaskResults.get(a.taskId!)).toBeUndefined()
        expect(sessionState(keyA)).toBe('ended')
        // Every B record kept.
        expect(bRecords()).toEqual(bBefore)
        expect(sessionState(keyB)).toBe('awaiting_approval')

        // B's approval is decided afterwards and runs to completion, then b2 runs.
        const decision = await pod.agent.handleApproval('S42', reqB, false, 'slack', 'C42')
        expect(decision.success).toBe(true)
        await vi.waitFor(() => expect(pod.lifecycle.getStatus(b1.taskId!)).toBe('completed'))
        await vi.waitFor(() => expect(pod.lifecycle.getStatus(b2.taskId!)).toBe('completed'))
        expect(pod.mcpCallTool).toHaveBeenCalledTimes(1)
      } finally {
        await rpcServer.stop()
        await pod.shutdown()
      }
    }
  )

  // A key disabled at control-api (a user unlink of the account row or an admin removal)
  // answers 404 at the next resolve. The answers come from the recorded
  // resolve answers in tests/contracts/control-api-resolve-response-bodies.json; the
  // broker client turns a non-ok answer into WorkflowBrokerRequestError(status, body.error).
  // Unlike the 403 above, the 404 revokes the sender's key in every CommunicationChannel.
  it.each([
    ['key disabled by a user unlink of an account row'],
    ['key disabled by an admin removal'],
  ] as const)(
    'a recorded "%s" answer at authorize ends the sender\'s records in CommunicationChannel A and B',
    async caseName => {
      const recorded = recordedResolveAnswer(caseName)
      expect(recorded.status).toBe(404)
      const memberU = '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01'
      const pod = buildPod({
        dbPath,
        tmpDir,
        resolveCaller: async msg => ({ targetUserId: memberU, conversationId: msg.channelId }),
        llmResponder: async messages => {
          const last = messages[messages.length - 1]
          if (last?.role === 'user' && last.content.includes('GATE')) {
            return {
              content: null,
              tool_calls: [{ id: `tc-${randomUUID()}`, name: 'srv__gated_action', arguments: {} }],
              finish_reason: FinishReason.ToolUse,
            }
          }
          return { content: 'done-41' }
        },
      })
      mainRpcTestSeams.setAgent(pod.agent)

      const identityA = makeIdentity('slack', 'S41', 'C41', 'W41')
      const identityB: ProviderIdentity = {
        ...identityA,
        providerTarget: { ...identityA.providerTarget!, communicationChannelName: 'slack-bot-b' },
      }
      const keyA = 'S41:slack:C41|cc=channels/slack-bot:default'
      const keyB = 'S41:slack:C41|cc=channels/slack-bot-b:default'
      const message = (
        messageId: string,
        content: string,
        providerIdentity: ProviderIdentity
      ): IncomingMessage => ({
        content,
        channelType: 'slack',
        channelId: 'C41',
        sender: 'S41',
        timestamp: new Date().toISOString(),
        messageId,
        hostRef: config.hostName,
        admittedLinkedUserId: memberU,
        providerIdentity,
      })
      const db = pod.storeHandle.worker.db
      const sessionState = (key: string) =>
        (
          db.prepare('SELECT state FROM sessions WHERE session_key = ?').get(key) as
            | { state: string }
            | undefined
        )?.state
      const pendingRequestIds = () => pod.agent.getPendingApprovals().map(p => p.requestId)

      try {
        const a = pod.sendAsync(message('m-41-a', 'GATE a', identityA))
        await waitForSuspendedRun(pod.sessionProcessor, keyA)
        await vi.waitFor(() => expect(pendingRequestIds()).toHaveLength(1))
        const reqA = pendingRequestIds()[0]!
        const b = pod.sendAsync(message('m-41-b', 'GATE b', identityB))
        await waitForSuspendedRun(pod.sessionProcessor, keyB)
        await vi.waitFor(() => expect(pendingRequestIds()).toHaveLength(2))
        const reqB = pendingRequestIds().find(id => id !== reqA)!
        expect(sessionState(keyA)).toBe('awaiting_approval')
        expect(sessionState(keyB)).toBe('awaiting_approval')

        vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
          new WorkflowBrokerRequestError(
            recorded.status,
            String(recorded.body.error),
            `recorded answer: ${caseName}`
          )
        )
        expect(await handleProviderMessageAuthorization({ providerIdentity: identityA })).toEqual({
          authorized: false,
          reason: 'unresolved',
          noticeReason: 'no_match',
        })
        // Witness: authorize asked the broker once and got the recorded 404.
        expect(vi.mocked(resolveProviderWorkflowCallerContext)).toHaveBeenCalledTimes(1)

        // Both CommunicationChannels ended: approvals gone, executors retired, sessions ended.
        expect(pendingRequestIds()).not.toContain(reqA)
        expect(pendingRequestIds()).not.toContain(reqB)
        expect(pod.lifecycle.get(a.taskId!)).toBeNull()
        expect(pod.lifecycle.get(b.taskId!)).toBeNull()
        expect(sessionState(keyA)).toBe('ended')
        expect(sessionState(keyB)).toBe('ended')
        expect(pod.mcpCallTool).not.toHaveBeenCalled()
      } finally {
        await pod.shutdown()
      }
    }
  )

  // Shared setup for the recorded-answer cases below: sender S of one Slack key reaches the
  // host through CommunicationChannel A and B; a message containing GATE suspends on the
  // gated tool.
  function recordedAnswerPod(opts: {
    sender: string
    channelId: string
    linkedUserId: string
    afterToolContent?: string
    pendingTaskResults?: ResultStore<PendingTaskEntry>
  }) {
    const pod = buildPod({
      dbPath,
      tmpDir,
      ...(opts.pendingTaskResults ? { pendingTaskResults: opts.pendingTaskResults } : {}),
      resolveCaller: async msg => ({
        targetUserId: opts.linkedUserId,
        conversationId: msg.channelId,
      }),
      llmResponder: async messages => {
        const last = messages[messages.length - 1]
        if (last?.role === 'user' && last.content.includes('GATE')) {
          return {
            content: null,
            tool_calls: [{ id: `tc-${randomUUID()}`, name: 'srv__gated_action', arguments: {} }],
            finish_reason: FinishReason.ToolUse,
          }
        }
        if (last?.role === 'tool' && opts.afterToolContent)
          return { content: opts.afterToolContent }
        return { content: `done-${opts.sender}` }
      },
    })
    const identityA = makeIdentity('slack', opts.sender, opts.channelId, `W-${opts.sender}`)
    const identityB: ProviderIdentity = {
      ...identityA,
      providerTarget: { ...identityA.providerTarget!, communicationChannelName: 'slack-bot-b' },
    }
    const keyA = `${opts.sender}:slack:${opts.channelId}|cc=channels/slack-bot:default`
    const keyB = `${opts.sender}:slack:${opts.channelId}|cc=channels/slack-bot-b:default`
    const message = (
      messageId: string,
      content: string,
      providerIdentity: ProviderIdentity,
      admittedLinkedUserId = opts.linkedUserId
    ): IncomingMessage => ({
      content,
      channelType: 'slack',
      channelId: opts.channelId,
      sender: opts.sender,
      timestamp: new Date().toISOString(),
      messageId,
      hostRef: config.hostName,
      admittedLinkedUserId,
      providerIdentity,
    })
    const db = pod.storeHandle.worker.db
    const sessionRow = (key: string) =>
      db.prepare('SELECT id, state FROM sessions WHERE session_key = ?').get(key) as
        | { id: string; state: string }
        | undefined
    const pendingRequestIds = () => pod.agent.getPendingApprovals().map(p => p.requestId)
    return { pod, identityA, identityB, keyA, keyB, message, sessionRow, pendingRequestIds }
  }

  it.each([['handleIncomingMessage'], ['task-result poll']] as const)(
    'after an accepted first message, a recorded unmatched-sender 404 at the %s site ends the sender in CommunicationChannel A and B',
    async site => {
      config.serverPort = 0
      const mainAgent = mainRpcTestSeams.createAgent(new MessageQueue(), new TaskLifecycle())
      const mainPendingTaskResults = (
        mainAgent as unknown as { pendingTaskResults: ResultStore<PendingTaskEntry> }
      ).pendingTaskResults
      await mainAgent.stop()
      // The first message is accepted with the recorded first email match.
      const memberU = recordedResolvedUserId('first email match')
      const t = recordedAnswerPod({
        sender: 'S40',
        channelId: 'C40',
        linkedUserId: memberU,
        pendingTaskResults: mainPendingTaskResults,
      })
      const { pod } = t
      mainRpcTestSeams.setAgent(pod.agent)
      mainRpcTestSeams.setMessageQueue(pod.queue)
      mainRpcTestSeams.setTaskLifecycle(pod.lifecycle)
      const rpcServer = await mainRpcTestSeams.startRPCServer()
      const addr = (rpcServer as unknown as { server: http.Server }).server.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
      const baseUrl = `http://127.0.0.1:${addr.port}`
      const edgeHeaders = {
        'content-type': 'application/json',
        'x-clerum-edge-caller': 'channel-reader',
        'x-clerum-edge-host-ref': config.hostName,
        'x-clerum-edge-channel-type': 'slack',
        'x-clerum-edge-channel-id': 'C40',
        'x-clerum-edge-sender': 'S40',
      }

      try {
        const a = pod.sendAsync(t.message('m-40-a', 'GATE a', t.identityA))
        await waitForSuspendedRun(pod.sessionProcessor, t.keyA)
        await vi.waitFor(() =>
          expect(mainPendingTaskResults.get(a.taskId!)?.status).toBe('waiting_approval')
        )
        const b = pod.sendAsync(t.message('m-40-b', 'GATE b', t.identityB))
        await waitForSuspendedRun(pod.sessionProcessor, t.keyB)
        await vi.waitFor(() => expect(t.pendingRequestIds()).toHaveLength(2))
        const [reqA, reqB] = [
          mainPendingTaskResults.get(a.taskId!)?.approval?.requestId,
          mainPendingTaskResults.get(b.taskId!)?.approval?.requestId,
        ]
        expect(reqA).toBeDefined()
        expect(reqB).toBeDefined()

        vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
          recordedResolveRefusal('sender whose email matches no user')
        )
        if (site === 'handleIncomingMessage') {
          const res = await fetch(`${baseUrl}/v1/runtime/messages?async=true`, {
            method: 'POST',
            headers: edgeHeaders,
            body: JSON.stringify(t.message('m-40-a2', 'second message through A', t.identityA)),
          })
          const body = (await res.json()) as { error?: { code: string } }
          expect(body.error?.code).toBe('CHANNEL_IDENTITY_UNRESOLVED')
        } else {
          const res = await fetch(`${baseUrl}/v1/runtime/tasks/${a.taskId}/result`, {
            headers: edgeHeaders,
          })
          const body = (await res.json()) as { error?: { code: string } }
          expect(body.error?.code).toBe('approval_identity_revoked')
        }
        // Witness: the site asked the broker once and got the recorded 404.
        expect(vi.mocked(resolveProviderWorkflowCallerContext)).toHaveBeenCalledTimes(1)

        // A workspace-wide revoke: both CommunicationChannels end, the poll entry goes.
        expect(t.pendingRequestIds()).not.toContain(reqA)
        expect(t.pendingRequestIds()).not.toContain(reqB)
        expect(mainPendingTaskResults.get(a.taskId!)).toBeUndefined()
        expect(t.sessionRow(t.keyA)?.state).toBe('ended')
        expect(t.sessionRow(t.keyB)?.state).toBe('ended')
        expect(pod.mcpCallTool).not.toHaveBeenCalled()
      } finally {
        await rpcServer.stop()
        await pod.shutdown()
      }
    }
  )

  it('a queued task whose pre-session resolve answers a recorded 404 completes without a session and revokes nothing; a recorded other live user gets the resend text', async () => {
    const memberU = recordedResolvedUserId('first email match')
    const memberV = recordedResolvedUserId(
      'code link by another user after the owner unlinked the key'
    )
    const t = recordedAnswerPod({ sender: 'S40Q', channelId: 'C40Q', linkedUserId: memberU })
    const { pod } = t
    mainRpcTestSeams.setAgent(pod.agent)
    try {
      const a = await pod.send(t.message('m-40q-a', 'GATE a', t.identityA))
      expect(a.status).toBe('waiting_approval')
      const reqA = a.approval!.requestId

      const callsBefore = pod.resolverSpy.mock.calls.length
      pod.resolverSpy.mockRejectedValueOnce(
        recordedResolveRefusal('sender whose email matches no user')
      )
      const unmatched = await pod.send(t.message('m-40q-b1', 'plain through B', t.identityB))
      expect(pod.resolverSpy.mock.calls.length - callsBefore).toBe(1)
      expect(unmatched.response).toContain(SLACK_WORKFLOW_ACCESS_DENIED)
      expect(t.sessionRow(t.keyB)).toBeUndefined()
      // No revoke: S's approval in the other task is still listed.
      expect(t.pendingRequestIds()).toEqual([reqA])
      expect(t.sessionRow(t.keyA)?.state).toBe('awaiting_approval')

      pod.resolverSpy.mockResolvedValueOnce({ targetUserId: memberV, conversationId: 'C40Q' })
      const otherUser = await pod.send(t.message('m-40q-b2', 'plain through B again', t.identityB))
      expect(pod.resolverSpy.mock.calls.length - callsBefore).toBe(2)
      expect(otherUser.response).toBe(
        'Your channel account link changed while this message was queued. Please resend your message.'
      )
      expect(t.pendingRequestIds()).toEqual([reqA])
      expect(pod.mcpCallTool).not.toHaveBeenCalled()
    } finally {
      await pod.shutdown()
    }
  })

  it('an attachment ingest whose resolve answers a recorded unmatched-sender 404 is refused with linked_user_unresolved', async () => {
    const t = recordedAnswerPod({
      sender: 'S40I',
      channelId: 'C40I',
      linkedUserId: recordedResolvedUserId('first email match'),
    })
    const { pod } = t
    try {
      const resolveCallerContext = vi.fn(async () => {
        throw recordedResolveRefusal('sender whose email matches no user')
      })
      const insertAttachment = vi.fn(
        (row: Parameters<NonNullable<typeof pod.storeHandle.store.insertChannelAttachment>>[0]) =>
          pod.storeHandle.store.insertChannelAttachment!(row)
      )
      const ingest = createChannelAttachmentIngestHandler({
        store: pod.attachmentStore,
        insertAttachment,
        resolveCallerContext,
        tracker: new ChannelAttachmentIngestTracker(),
        sessionStoreMode: 'sqlite',
      })
      const res = await ingest({
        metadata: {
          channelType: 'slack',
          channelId: 'C40I',
          sender: 'S40I',
          messageId: 'm-40i-1',
          providerIdentity: t.identityA,
          providerAttachmentId: 'slack-att-40i',
          filename: 'notes.txt',
          declaredMediaType: 'text/plain',
        },
        stream: Readable.from([Buffer.from('attachment body')]),
        caller: {
          caller: 'channel-reader',
          channelType: 'slack',
          channelId: 'C40I',
          sender: 'S40I',
        },
      })
      expect(resolveCallerContext).toHaveBeenCalledTimes(1)
      expect(res.status).toBe(403)
      expect((res.body as { error: { code: string } }).error.code).toBe('linked_user_unresolved')
      expect(insertAttachment).not.toHaveBeenCalled()
    } finally {
      await pod.shutdown()
    }
  })

  it.each([
    ['code link by another user after the owner unlinked the key'],
    ['new user with the address of a deleted user who links with a code'],
  ] as const)(
    'a recorded "%s" answer at authorize ends the earlier user\'s approval and keeps the idle session of CommunicationChannel B for the new user',
    async caseName => {
      const memberU = recordedResolvedUserId('first email match')
      const memberV = recordedResolvedUserId(caseName)
      expect(memberV).not.toBe(memberU)
      const t = recordedAnswerPod({ sender: 'S43', channelId: 'C43', linkedUserId: memberU })
      const { pod } = t
      mainRpcTestSeams.setAgent(pod.agent)
      try {
        const idle = await pod.send(t.message('m-43-b1', 'plain through B', t.identityB))
        expect(idle.success).toBe(true)
        const a = await pod.send(t.message('m-43-a', 'GATE a', t.identityA))
        expect(a.status).toBe('waiting_approval')
        const reqA = a.approval!.requestId
        const bBefore = t.sessionRow(t.keyB)
        expect(bBefore?.state).toBe('idle')
        const userKeyBefore = deriveUserKeyFromSessionKey(t.keyB)

        vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValueOnce({
          callerContext: {
            targetUserId: memberV,
            conversationId: 'C43',
          } as never,
        })
        expect(await handleProviderMessageAuthorization({ providerIdentity: t.identityA })).toEqual(
          {
            authorized: true,
          }
        )
        expect(vi.mocked(resolveProviderWorkflowCallerContext)).toHaveBeenCalledTimes(1)

        // The earlier user's approval and suspended turn end with their session.
        expect(t.pendingRequestIds()).not.toContain(reqA)
        expect(pod.lifecycle.get(a.taskId!)).toBeNull()
        expect(t.sessionRow(t.keyA)?.state).toBe('ended')
        // The idle session of B stays, under the same workspace user key.
        expect(t.sessionRow(t.keyB)).toEqual(bBefore)
        expect(deriveUserKeyFromSessionKey(t.keyB)).toBe(userKeyBefore)

        // The next message of the new user through B runs in that same session.
        pod.resolverSpy.mockResolvedValue({ targetUserId: memberV, conversationId: 'C43' })
        const next = await pod.send(
          t.message('m-43-b2', 'plain through B for V', t.identityB, memberV)
        )
        expect(next.success).toBe(true)
        expect(next.response).toBe('done-S43')
        expect(t.sessionRow(t.keyB)?.id).toBe(bBefore?.id)
        expect(pod.mcpCallTool).not.toHaveBeenCalled()
      } finally {
        await pod.shutdown()
      }
    }
  )

  it('a recorded first email match for the same user ends nothing, and a recorded unmatched-sender 404 for a sender with no records ends nothing', async () => {
    const memberU = recordedResolvedUserId('first email match')
    const t = recordedAnswerPod({ sender: 'S41K', channelId: 'C41K', linkedUserId: memberU })
    const { pod } = t
    mainRpcTestSeams.setAgent(pod.agent)
    try {
      const a = await pod.send(t.message('m-41k-a', 'GATE a', t.identityA))
      expect(a.status).toBe('waiting_approval')
      const reqA = a.approval!.requestId

      vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValueOnce({
        callerContext: {
          targetUserId: memberU,
          conversationId: 'C41K',
        } as never,
      })
      expect(await handleProviderMessageAuthorization({ providerIdentity: t.identityA })).toEqual({
        authorized: true,
      })
      expect(vi.mocked(resolveProviderWorkflowCallerContext)).toHaveBeenCalledTimes(1)
      expect(t.pendingRequestIds()).toEqual([reqA])
      expect(t.sessionRow(t.keyA)?.state).toBe('awaiting_approval')

      vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
        recordedResolveRefusal('sender whose email matches no user')
      )
      expect(
        await handleProviderMessageAuthorization({
          providerIdentity: makeIdentity('slack', 'S41K-OTHER', 'C41K', 'W-S41K'),
        })
      ).toEqual({ authorized: false, reason: 'unresolved', noticeReason: 'no_match' })
      expect(vi.mocked(resolveProviderWorkflowCallerContext)).toHaveBeenCalledTimes(2)
      expect(t.pendingRequestIds()).toEqual([reqA])
      expect(t.sessionRow(t.keyA)?.state).toBe('awaiting_approval')
    } finally {
      await pod.shutdown()
    }
  })

  it.each([
    ['sender whose email matches no user'],
    ['matched user without access to the receiving channel'],
    ['bot token without the email lookup scope'],
    ['slack lookup provider failure'],
  ] as const)(
    'a cold resume whose caller resolve answers a recorded "%s" refusal completes the task with the workflow access denial',
    async caseName => {
      const memberU = recordedResolvedUserId('first email match')
      const keyA = 'S46R:slack:C46R|cc=channels/slack-bot:default'
      const t1 = recordedAnswerPod({
        sender: 'S46R',
        channelId: 'C46R',
        linkedUserId: memberU,
        afterToolContent: 'The workflow was triggered and queued.',
      })
      let requestId: string
      try {
        const suspended = await t1.pod.send(
          t1.message('m-46r-1', 'GATE before the restart', t1.identityA)
        )
        expect(suspended.status).toBe('waiting_approval')
        requestId = suspended.approval!.requestId
      } finally {
        await t1.pod.coldCrash()
      }

      const t2 = recordedAnswerPod({
        sender: 'S46R',
        channelId: 'C46R',
        linkedUserId: memberU,
        afterToolContent: 'The workflow was triggered and queued.',
      })
      const { pod } = t2
      try {
        await pod.agent.bootstrap()
        expect(t2.pendingRequestIds()).toEqual([requestId])
        pod.resolverSpy.mockRejectedValue(recordedResolveRefusal(caseName))

        const decision = await pod.agent.handleApproval('S46R', requestId, false, 'slack', 'C46R')
        expect(decision.success).toBe(true)
        await vi.waitFor(() => expect(pod.mcpCallTool).toHaveBeenCalledTimes(1))
        await vi.waitFor(() => expect(t2.sessionRow(keyA)?.state).toBe('idle'))
        // Witness: the resumed task asked for its caller context and got the refusal.
        expect(pod.resolverSpy).toHaveBeenCalled()
        const lastAssistant = pod.storeHandle.worker.db
          .prepare(
            "SELECT m.content FROM messages m JOIN sessions s ON s.id = m.session_id WHERE s.session_key = ? AND m.role = 'assistant' ORDER BY m.ordinal DESC LIMIT 1"
          )
          .get(keyA) as { content: string } | undefined
        expect(lastAssistant?.content).toContain(SLACK_WORKFLOW_ACCESS_DENIED)
      } finally {
        await pod.shutdown()
      }
    }
  )

  it('one task of CC A reads its attachment, suspends, is decided, releases its session, and the next message through A runs', async () => {
    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg => ({
        targetUserId: 'linked-user-a',
        conversationId: msg.channelId,
      }),
      llmResponder: async messages => {
        const last = messages[messages.length - 1]
        if (last?.role === 'user' && last.content.includes('GATE')) {
          return {
            content: null,
            tool_calls: [{ id: `tc-${randomUUID()}`, name: 'srv__gated_action', arguments: {} }],
            finish_reason: FinishReason.ToolUse,
          }
        }
        return { content: 'done-47' }
      },
    })
    const identityA = makeIdentity('slack', 'S47', 'C47', 'W47')
    const keyA = 'S47:slack:C47|cc=channels/slack-bot:default'
    const hydrations: Array<{ key: string; ids: string[] }> = []
    const listActive = pod.storeHandle.store.listActiveChannelAttachments!.bind(
      pod.storeHandle.store
    )
    pod.storeHandle.store.listActiveChannelAttachments = async (key, linkedUserId, limit, now) => {
      const rows = await listActive(key, linkedUserId, limit, now)
      hydrations.push({ key, ids: rows.map(row => row.attachment_id) })
      return rows
    }
    const executors = (pod.agent as unknown as { activeExecutors: Map<string, TaskExecutor> })
      .activeExecutors
    try {
      const ingest = createChannelAttachmentIngestHandler({
        store: pod.attachmentStore,
        insertAttachment: row => pod.storeHandle.store.insertChannelAttachment!(row),
        resolveCallerContext: async () => ({ targetUserId: 'linked-user-a' }),
        tracker: new ChannelAttachmentIngestTracker(),
        sessionStoreMode: 'sqlite',
      })
      const ingestRes = await ingest({
        metadata: {
          channelType: 'slack',
          channelId: 'C47',
          sender: 'S47',
          messageId: 'm-47-1',
          providerIdentity: identityA,
          providerAttachmentId: 'slack-att-47',
          filename: 'notes.txt',
          declaredMediaType: 'text/plain',
        },
        stream: Readable.from([Buffer.from('attachment body of the suspended task')]),
        caller: { caller: 'channel-reader', channelType: 'slack', channelId: 'C47', sender: 'S47' },
      })
      expect(ingestRes.status).toBe(200)
      const attachmentId = (ingestRes.body as { attachmentId: string }).attachmentId
      // Ingest key.
      expect(
        pod.storeHandle.worker.db
          .prepare('SELECT session_key FROM conversation_attachments WHERE attachment_id = ?')
          .get(attachmentId)
      ).toEqual({ session_key: keyA })

      const first = pod.sendAsync({
        content: 'GATE read the notes',
        channelType: 'slack',
        channelId: 'C47',
        sender: 'S47',
        timestamp: new Date().toISOString(),
        messageId: 'm-47-1',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: identityA,
        channelAttachmentIds: [attachmentId],
      })
      // Enqueue key: the SessionProcessor holds A's key suspended.
      await waitForSuspendedRun(pod.sessionProcessor, keyA)
      // Executor key.
      expect(executors.get(first.taskId!)?.sessionKey).toBe(keyA)
      // The task read its attachment through its own key.
      expect(hydrations.filter(h => h.ids.includes(attachmentId))).toHaveLength(1)
      expect(hydrations[0]).toEqual({ key: keyA, ids: [attachmentId] })

      const pending = pod.agent.getPendingApprovals()
      expect(pending).toHaveLength(1)
      const decision = await pod.agent.handleApproval(
        'S47',
        pending[0]!.requestId,
        false,
        'slack',
        'C47'
      )
      expect(decision.success).toBe(true)
      await vi.waitFor(() => expect(pod.lifecycle.getStatus(first.taskId!)).toBe('completed'))
      expect(pod.mcpCallTool).toHaveBeenCalledTimes(1)

      const second = pod.sendAsync({
        content: 'plain follow-up',
        channelType: 'slack',
        channelId: 'C47',
        sender: 'S47',
        timestamp: new Date().toISOString(),
        messageId: 'm-47-2',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: identityA,
      })
      await vi.waitFor(() => expect(pod.lifecycle.getStatus(second.taskId!)).toBe('completed'))
    } finally {
      await pod.shutdown()
    }
  })

  it('a cold boot loads the pending approval of a per-CC session, and its decision completes', async () => {
    const responder = async (messages: ChatMessage[]) => {
      const last = messages[messages.length - 1]
      if (last?.role === 'user' && last.content.includes('GATE')) {
        return {
          content: null,
          tool_calls: [{ id: `tc-${randomUUID()}`, name: 'srv__gated_action', arguments: {} }],
          finish_reason: FinishReason.ToolUse,
        }
      }
      return { content: 'done-46' }
    }
    const resolveCaller = async (msg: IncomingMessage) => ({
      targetUserId: 'linked-user-a',
      conversationId: msg.channelId,
    })
    const keyA = 'S46:slack:C46|cc=channels/slack-bot:default'
    const pod1 = buildPod({ dbPath, tmpDir, resolveCaller, llmResponder: responder })
    let requestId: string
    try {
      const suspended = await pod1.send({
        content: 'GATE before the restart',
        channelType: 'slack',
        channelId: 'C46',
        sender: 'S46',
        timestamp: new Date().toISOString(),
        messageId: 'm-46-1',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'S46', 'C46', 'W46'),
      })
      expect(suspended.status).toBe('waiting_approval')
      requestId = suspended.approval!.requestId
    } finally {
      await pod1.coldCrash()
    }

    const pod2 = buildPod({ dbPath, tmpDir, resolveCaller, llmResponder: responder })
    try {
      const row = pod2.storeHandle.worker.db
        .prepare('SELECT session_key, channel_id FROM sessions WHERE session_key = ?')
        .get(keyA) as { session_key: string; channel_id: string }
      // The key's channel part equals the channel_id column, so boot does not skip the row.
      expect(row).toEqual({ session_key: keyA, channel_id: 'C46|cc=channels/slack-bot' })
      expect(parseSessionKey(row.session_key)?.channelId).toBe(row.channel_id)

      await pod2.agent.bootstrap()
      expect(pod2.agent.getPendingApprovals().map(p => p.requestId)).toEqual([requestId])

      const decision = await pod2.agent.handleApproval('S46', requestId, false, 'slack', 'C46')
      expect(decision.success).toBe(true)
      await vi.waitFor(() => expect(pod2.mcpCallTool).toHaveBeenCalledTimes(1))
      await vi.waitFor(() =>
        expect(
          (
            pod2.storeHandle.worker.db
              .prepare('SELECT state FROM sessions WHERE session_key = ?')
              .get(keyA) as { state: string }
          ).state
        ).toBe('idle')
      )
    } finally {
      await pod2.shutdown()
    }
  })

  it('a decision after a cold boot stores its reply in the open turn, and the next turn matches RAM', async () => {
    const responder = async (messages: ChatMessage[]) => {
      const last = messages[messages.length - 1]
      if (last?.role === 'user' && last.content.includes('GATE')) {
        return {
          content: null,
          tool_calls: [{ id: `tc-${randomUUID()}`, name: 'srv__gated_action', arguments: {} }],
          finish_reason: FinishReason.ToolUse,
        }
      }
      if (last?.role === 'tool') return { content: 'resumed-reply-48' }
      if (last?.content.includes('third message')) return { content: 'third-reply-48' }
      return { content: 'first-reply-48' }
    }
    const resolveCaller = async (msg: IncomingMessage) => ({
      targetUserId: 'linked-user-a',
      conversationId: msg.channelId,
    })
    const keyA = 'S48:slack:C48|cc=channels/slack-bot:default'
    const incoming = (content: string, messageId: string): IncomingMessage => ({
      content,
      channelType: 'slack',
      channelId: 'C48',
      sender: 'S48',
      timestamp: new Date().toISOString(),
      messageId,
      hostRef: 'ns/host-appr',
      admittedLinkedUserId: 'linked-user-a',
      providerIdentity: makeIdentity('slack', 'S48', 'C48', 'W48'),
    })
    const pod1 = buildPod({ dbPath, tmpDir, resolveCaller, llmResponder: responder })
    let requestId: string
    try {
      const first = await pod1.send(incoming('first message', 'm-48-1'))
      expect(first.status).toBe('completed')
      const suspended = await pod1.send(incoming('GATE before the restart', 'm-48-2'))
      expect(suspended.status).toBe('waiting_approval')
      requestId = suspended.approval!.requestId
    } finally {
      await pod1.coldCrash()
    }

    const pod2 = buildPod({ dbPath, tmpDir, resolveCaller, llmResponder: responder })
    try {
      const idle = () =>
        (
          pod2.storeHandle.worker.db
            .prepare('SELECT state FROM sessions WHERE session_key = ?')
            .get(keyA) as { state: string }
        ).state
      await pod2.agent.bootstrap()
      expect(pod2.agent.getPendingApprovals().map(p => p.requestId)).toEqual([requestId])

      const decision = await pod2.agent.handleApproval('S48', requestId, true, 'slack', 'C48')
      expect(decision.success).toBe(true)
      await vi.waitFor(() => expect(pod2.mcpCallTool).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(idle()).toBe('idle'))

      const third = pod2.sendAsync(incoming('third message', 'm-48-3'))
      await vi.waitFor(() => expect(pod2.lifecycle.getStatus(third.taskId!)).toBe('completed'))
      await vi.waitFor(() => expect(idle()).toBe('idle'))

      const rows = pod2.storeHandle.worker.db
        .prepare(
          `SELECT m.role AS role, m.content AS content, m.turn_number AS turn
             FROM messages m JOIN sessions s ON s.id = m.session_id
            WHERE s.session_key = ? ORDER BY m.ordinal`
        )
        .all(keyA) as Array<{ role: string; content: string | null; turn: number }>
      const turnOf = (role: string, content: string) =>
        rows.find(r => r.role === role && r.content === content)?.turn
      expect({
        second: {
          user: turnOf('user', 'GATE before the restart'),
          reply: turnOf('assistant', 'resumed-reply-48'),
        },
        third: {
          user: turnOf('user', 'third message'),
          reply: turnOf('assistant', 'third-reply-48'),
        },
      }).toEqual({ second: { user: 2, reply: 2 }, third: { user: 3, reply: 3 } })

      const conversation = await pod2.agent
        .getConversationManager()
        .getSessionByKeyForUserAsync(keyA, 'S48')
      expect(conversation?.turns.map(t => t.number)).toEqual([1, 2, 3])
    } finally {
      await pod2.shutdown()
    }
  })

  it('approval-mode command first: the fixed reply writes no row, the first task through CC A writes the per-CC row, and a cold boot loads its approval', async () => {
    const responder = async (messages: ChatMessage[]) => {
      const last = messages[messages.length - 1]
      if (last?.role === 'user' && last.content.includes('GATE')) {
        return {
          content: null,
          tool_calls: [{ id: `tc-${randomUUID()}`, name: 'srv__gated_action', arguments: {} }],
          finish_reason: FinishReason.ToolUse,
        }
      }
      return { content: 'done-46c' }
    }
    const resolveCaller = async (msg: IncomingMessage) => ({
      targetUserId: 'linked-user-a',
      conversationId: msg.channelId,
    })
    const keyA = 'S46C:slack:C46C|cc=channels/slack-bot:default'
    const viaA = (content: string, messageId: string): IncomingMessage => ({
      content,
      channelType: 'slack',
      channelId: 'C46C',
      sender: 'S46C',
      timestamp: new Date().toISOString(),
      messageId,
      hostRef: 'ns/host-appr',
      admittedLinkedUserId: 'linked-user-a',
      providerIdentity: makeIdentity('slack', 'S46C', 'C46C', 'W46C'),
    })
    const pod1 = buildPod({ dbPath, tmpDir, resolveCaller, llmResponder: responder })
    const dispatchSpy = vi.fn((msg: IncomingMessage) => pod1.send(msg))
    const admit = createIncomingAdmission({
      limits: { maxCount: 10, maxBytes: 16 * 1024 * 1024, maxFileBytes: 11 * 1024 * 1024 },
      queueReady: () => true,
      degradedReason: () => null,
      hostProvider: () => 'openai',
      getConversationByKey: (key, userId) =>
        pod1.agent.getConversationManager().getSessionByKeyForUserAsync(key, userId),
      resolveTaskModel: () => ({ provider: { getProviderType: () => 'openai' }, model: 'gpt-4o' }),
      resolveImageInput: () => undefined,
      applySessionModelSelection: async () => {
        throw new Error('the cold-boot decision sends no model selection')
      },
      dispatch: dispatchSpy,
      fileReferenceGfs: () => ({ status: 'unsupported' }),
      logger: { info: vi.fn(), warn: vi.fn() },
      getConversationManager: () => pod1.agent.getConversationManager(),
      approvalSnapshot: () => pod1.agent.approvalSnapshot(),
    })
    let requestId: string
    try {
      // The command is the conversation's first message through CC A. In Slack
      // the approval mode is fixed: admission answers with the fixed reply,
      // dispatches nothing and writes no session row.
      const command = await admit(viaA('approval-mode manual', 'm-46c-0'))
      expect(command.success).toBe(true)
      expect(command.response).toMatch(/^Approval mode is fixed at allow_all on this channel/)
      expect(dispatchSpy).toHaveBeenCalledTimes(0)
      expect(
        pod1.storeHandle.worker.db
          .prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?')
          .get('S46C')
      ).toEqual({ n: 0 })

      // The first task through CC A creates the row, with the per-CC channel id.
      const suspended = await admit(viaA('GATE after the command', 'm-46c-1'))
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
      expect(suspended.status).toBe('waiting_approval')
      requestId = suspended.approval!.requestId
      expect(
        pod1.storeHandle.worker.db
          .prepare('SELECT session_key, channel_id FROM sessions WHERE user_id = ?')
          .all('S46C')
      ).toEqual([{ session_key: keyA, channel_id: 'C46C|cc=channels/slack-bot' }])
    } finally {
      await pod1.coldCrash()
    }

    const pod2 = buildPod({ dbPath, tmpDir, resolveCaller, llmResponder: responder })
    try {
      await pod2.agent.bootstrap()
      expect(pod2.agent.getPendingApprovals().map(p => p.requestId)).toEqual([requestId])

      const decision = await pod2.agent.handleApproval('S46C', requestId, false, 'slack', 'C46C')
      expect(decision.success).toBe(true)
      await vi.waitFor(() => expect(pod2.mcpCallTool).toHaveBeenCalledTimes(1))
      await vi.waitFor(() =>
        expect(
          (
            pod2.storeHandle.worker.db
              .prepare('SELECT state FROM sessions WHERE session_key = ?')
              .get(keyA) as { state: string }
          ).state
        ).toBe('idle')
      )
    } finally {
      await pod2.shutdown()
    }
  })

  it("pod half: a cron job created through CC A runs in CC A's session, one created through CC B in CC B's, an origin-less job in system:cron, with no identity call on the cron turns", async () => {
    const responder = async (messages: ChatMessage[]) => {
      const last = messages[messages.length - 1]
      const make = last?.role === 'user' ? last.content.match(/MAKE-CRON-(A|B)/) : null
      if (make) {
        return {
          content: null,
          tool_calls: [
            {
              id: `tc-${randomUUID()}`,
              name: 'cron_manage',
              arguments: {
                action: 'create',
                name: `t49-${make[1]}`,
                schedule: '0 * * * *',
                task: `t49-cron-turn-${make[1]}`,
              },
            },
          ],
          finish_reason: FinishReason.ToolUse,
        }
      }
      return { content: 'done-49' }
    }
    const resolveCaller = async (msg: IncomingMessage) => ({
      targetUserId: 'linked-user-a',
      conversationId: msg.channelId,
    })
    const keyA = 'S49:slack:C49|cc=channels/slack-bot:default'
    const keyB = 'S49:slack:C49|cc=channels/slack-bot-b:default'
    const identityB: ProviderIdentity = {
      ...makeIdentity('slack', 'S49', 'C49', 'W49'),
      providerTarget: {
        hostRef: 'ns/host-appr',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-bot-b',
      },
    }
    const pod = buildPod({ dbPath, tmpDir, resolveCaller, llmResponder: responder })
    const scheduler = new CronScheduler(pod.queue)
    pod.agent.setCronScheduler(scheduler)
    const pendingCronResults = new Map<string, PendingCronResult>()
    wireCronDispatch(scheduler, {
      sessionProcessor: pod.sessionProcessor,
      pendingCronResults,
      sanitizeAttachments: attachments => attachments,
    })
    const db = pod.storeHandle.worker.db
    const sessionIdOf = (key: string) =>
      (db.prepare('SELECT id FROM sessions WHERE session_key = ?').get(key) as { id: string }).id
    // A cron turn is stored as the user message `Scheduled task triggered: <job id>`
    // (messageQueue.ts createTaskFromCron).
    const sessionOfTurn = (jobId: string) =>
      db
        .prepare(
          "SELECT s.session_key AS sessionKey, s.id AS sessionId FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.role = 'user' AND m.content = ?"
        )
        .all(`Scheduled task triggered: ${jobId}`) as Array<{
        sessionKey: string
        sessionId: string
      }>
    const waitForSessionState = (key: string, state: string) =>
      vi.waitFor(() =>
        expect(
          (
            db.prepare('SELECT state FROM sessions WHERE session_key = ?').get(key) as {
              state: string
            }
          ).state
        ).toBe(state)
      )
    try {
      const viaA = await pod.send({
        content: 'MAKE-CRON-A',
        channelType: 'slack',
        channelId: 'C49',
        sender: 'S49',
        timestamp: new Date().toISOString(),
        messageId: 'm-49-a',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'S49', 'C49', 'W49'),
      })
      // cron_manage is gated in manual mode (decideApproval.ts C1): approve the card.
      expect(viaA.status).toBe('waiting_approval')
      expect(
        (await pod.agent.handleApproval('S49', viaA.approval!.requestId, false, 'slack', 'C49'))
          .success
      ).toBe(true)
      await vi.waitFor(() => expect(scheduler.getAllJobs().map(job => job.name)).toEqual(['t49-A']))
      await waitForSessionState(keyA, 'idle')
      const viaB = await pod.send({
        content: 'MAKE-CRON-B',
        channelType: 'slack',
        channelId: 'C49',
        sender: 'S49',
        timestamp: new Date().toISOString(),
        messageId: 'm-49-b',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: identityB,
      })
      expect(viaB.status).toBe('waiting_approval')
      expect(
        (await pod.agent.handleApproval('S49', viaB.approval!.requestId, false, 'slack', 'C49'))
          .success
      ).toBe(true)
      await vi.waitFor(() =>
        expect(scheduler.getAllJobs().map(job => job.name)).toEqual(['t49-A', 't49-B'])
      )
      await waitForSessionState(keyB, 'idle')

      const jobs = scheduler.getAllJobs()
      const jobA = jobs.find(job => job.name === 't49-A')!
      const jobB = jobs.find(job => job.name === 't49-B')!
      // cronManage.ts copies the creating message's CommunicationChannel target onto the origin.
      expect(jobA.origin).toEqual({
        channelType: 'slack',
        channelId: 'C49',
        sender: 'S49',
        providerTarget: {
          hostRef: 'ns/host-appr',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'slack-bot',
        },
      })
      expect(jobB.origin?.providerTarget?.communicationChannelName).toBe('slack-bot-b')
      const jobOriginLess = scheduler.createJob('t49-none', '0 * * * *', 't49-cron-turn-none')!
      expect(jobOriginLess.origin).toBeUndefined()

      const sessionA = sessionIdOf(keyA)
      const sessionB = sessionIdOf(keyB)
      expect(sessionA).not.toBe(sessionB)
      const resolverCallsBeforeCron = pod.resolverSpy.mock.calls.length
      // Witness: the two channel turns went through the identity resolver.
      expect(resolverCallsBeforeCron).toBeGreaterThanOrEqual(2)

      for (const job of [jobA, jobB, jobOriginLess]) {
        expect(scheduler.triggerJob(job.id)).not.toBeNull()
        await new Promise(resolve => setTimeout(resolve, 2))
      }
      await vi.waitFor(() => {
        expect(sessionOfTurn(jobA.id)).toHaveLength(1)
        expect(sessionOfTurn(jobB.id)).toHaveLength(1)
        expect(sessionOfTurn(jobOriginLess.id)).toHaveLength(1)
      })
      expect(sessionOfTurn(jobA.id)).toEqual([{ sessionKey: keyA, sessionId: sessionA }])
      expect(sessionOfTurn(jobB.id)).toEqual([{ sessionKey: keyB, sessionId: sessionB }])
      expect(sessionOfTurn(jobOriginLess.id)[0]!.sessionKey).toBe(
        `system:cron:${jobOriginLess.id}:default`
      )
      // The cron turns make no identity call.
      expect(pod.resolverSpy).toHaveBeenCalledTimes(resolverCallsBeforeCron)
      // Liveness: both origin-backed fires produced a result for their origin.
      await vi.waitFor(() => expect(pendingCronResults.size).toBe(2))
    } finally {
      scheduler.stop()
      await pod.shutdown()
    }
  })

  it('a base-key task paused before the deploy resumes from its stored row and releases its own session, while a new message through CC A runs in the per-CC session', async () => {
    const responder = async (messages: ChatMessage[]) => {
      const last = messages[messages.length - 1]
      if (last?.role === 'user' && last.content.includes('GATE')) {
        return {
          content: null,
          tool_calls: [{ id: `tc-${randomUUID()}`, name: 'srv__gated_action', arguments: {} }],
          finish_reason: FinishReason.ToolUse,
        }
      }
      return { content: 'done-52' }
    }
    const resolveCaller = async (msg: IncomingMessage) => ({
      targetUserId: 'linked-user-a',
      conversationId: msg.channelId,
    })
    const baseKey = 'S52:slack:C52:default'
    const keyA = 'S52:slack:C52|cc=channels/slack-bot:default'
    const identityA = makeIdentity('slack', 'S52', 'C52', 'W52')
    const pod1 = buildPod({ dbPath, tmpDir, resolveCaller, llmResponder: responder })
    let requestId: string
    try {
      const suspended = await pod1.send({
        content: 'GATE before the deploy',
        channelType: 'slack',
        channelId: 'C52',
        sender: 'S52',
        timestamp: new Date().toISOString(),
        messageId: 'm-52-old',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: identityA,
      })
      expect(suspended.status).toBe('waiting_approval')
      requestId = suspended.approval!.requestId
    } finally {
      await pod1.coldCrash()
    }

    const pod2 = buildPod({ dbPath, tmpDir, resolveCaller, llmResponder: responder })
    const db = pod2.storeHandle.worker.db
    const oldRow = () =>
      db
        .prepare(
          'SELECT id, session_key, user_id, channel_type, channel_id, linked_user_id, state FROM sessions WHERE session_key = ?'
        )
        .get(baseKey)
    try {
      // Before the deploy mcp-host keyed this message without its providerTarget: the
      // stored message carries the target, and the row holds the base key and base
      // columns the earlier writer wrote.
      expect(
        db
          .prepare('UPDATE sessions SET session_key = ?, channel_id = ? WHERE session_key = ?')
          .run(baseKey, 'C52', keyA).changes
      ).toBe(1)
      const before = oldRow()
      expect(before).toMatchObject({
        session_key: baseKey,
        channel_id: 'C52',
        state: 'awaiting_approval',
      })
      await pod2.agent.bootstrap()
      expect(pod2.agent.getPendingApprovals().map(p => p.requestId)).toEqual([requestId])

      // A new message through CC A runs in its own session without waiting on the old one.
      const fresh = pod2.sendAsync({
        content: 'plain after the deploy',
        channelType: 'slack',
        channelId: 'C52',
        sender: 'S52',
        timestamp: new Date().toISOString(),
        messageId: 'm-52-new',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: identityA,
      })
      await vi.waitFor(() => expect(pod2.lifecycle.getStatus(fresh.taskId!)).toBe('completed'))
      expect(pod2.mcpCallTool).toHaveBeenCalledTimes(0)
      expect(
        db.prepare('SELECT session_key FROM sessions WHERE session_key = ?').get(keyA)
      ).toEqual({ session_key: keyA })
      // Boot and rehydration did not rewrite the stored row.
      expect(oldRow()).toEqual(before)

      const decision = await pod2.agent.handleApproval('S52', requestId, false, 'slack', 'C52')
      expect(decision.success).toBe(true)
      await vi.waitFor(() => expect(pod2.mcpCallTool).toHaveBeenCalledTimes(1))
      // Resume and release use the stored key: the old session is released and idle.
      await vi.waitFor(() => expect((oldRow() as { state: string }).state).toBe('idle'))
      expect(
        (pod2.sessionProcessor as unknown as { suspendedSessions: Set<string> }).suspendedSessions
          .size
      ).toBe(0)
    } finally {
      await pod2.shutdown()
    }
  })

  it('the first messages after the deploy open one new session per CC; the base-key session and its attachment stay with the old key', async () => {
    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg => ({
        targetUserId: 'linked-user-a',
        conversationId: msg.channelId,
      }),
    })
    const baseKey = 'S51:slack:C51:default'
    const keyA = 'S51:slack:C51|cc=channels/slack-bot:default'
    const keyB = 'S51:slack:C51|cc=channels/slack-bot-b:default'
    const identityA = makeIdentity('slack', 'S51', 'C51', 'W51')
    const identityB: ProviderIdentity = {
      ...identityA,
      providerTarget: { ...identityA.providerTarget!, communicationChannelName: 'slack-bot-b' },
    }
    const { providerTarget: _target, ...identityBeforeDeploy } = identityA
    const db = pod.storeHandle.worker.db
    const sessionKeys = () =>
      (
        db.prepare('SELECT session_key FROM sessions ORDER BY session_key').all() as Array<{
          session_key: string
        }>
      ).map(row => row.session_key)
    const message = (messageId: string, providerIdentity: ProviderIdentity): IncomingMessage => ({
      content: `plain ${messageId}`,
      channelType: 'slack',
      channelId: 'C51',
      sender: 'S51',
      timestamp: new Date().toISOString(),
      messageId,
      hostRef: 'ns/host-appr',
      admittedLinkedUserId: 'linked-user-a',
      providerIdentity,
    })
    try {
      // Before the deploy: a base-key session that owns a channel attachment.
      const old = await pod.send(message('m-51-old', identityBeforeDeploy))
      expect(old.success).toBe(true)
      const { attachmentId } = await seedAttachment({
        store: pod.attachmentStore,
        storeHandle: pod.storeHandle,
        bytes: Buffer.from('attachment of the base-key session'),
        filename: 'old.txt',
        declaredMediaType: 'text/plain',
        sender: 'S51',
        channelId: 'C51',
        sessionKey: baseKey,
      })
      expect(sessionKeys()).toEqual([baseKey])
      const baseSessionId = (
        db.prepare('SELECT id FROM sessions WHERE session_key = ?').get(baseKey) as { id: string }
      ).id

      const viaA = await pod.send(message('m-51-a', identityA))
      const viaB = await pod.send(message('m-51-b', identityB))
      expect(viaA.success).toBe(true)
      expect(viaB.success).toBe(true)
      // +2 rows; the base-key row is still there and was not reused.
      expect(sessionKeys()).toEqual([baseKey, keyA, keyB].sort())
      expect(
        (db.prepare('SELECT id FROM sessions WHERE session_key = ?').get(baseKey) as { id: string })
          .id
      ).toBe(baseSessionId)

      const store = pod.storeHandle.store
      const now = Date.now() / 1000
      // Positive: the old key still reads its attachment.
      expect(
        (await store.listActiveChannelAttachments!(baseKey, 'linked-user-a', 20, now)).map(
          row => row.attachment_id
        )
      ).toEqual([attachmentId])
      // The new sessions do not.
      expect(await store.listActiveChannelAttachments!(keyA, 'linked-user-a', 20, now)).toEqual([])
      expect(
        await store.getChannelAttachmentForOwner!(attachmentId, keyA, 'linked-user-a', now)
      ).toBeNull()
    } finally {
      await pod.shutdown()
    }
  })

  it('one provider event delivered through CC A and CC B admits one task in each CC session, and a 403 for A ends only the task of A', async () => {
    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg => ({
        targetUserId: 'linked-user-a',
        conversationId: msg.channelId,
      }),
      llmResponder: async messages => {
        const last = messages[messages.length - 1]
        if (last?.role === 'user' && last.content.includes('GATE')) {
          return {
            content: null,
            tool_calls: [{ id: `tc-${randomUUID()}`, name: 'srv__gated_action', arguments: {} }],
            finish_reason: FinishReason.ToolUse,
          }
        }
        return { content: 'done-54' }
      },
    })
    mainRpcTestSeams.setAgent(pod.agent)
    const identityA = makeIdentity('slack', 'S54', 'C54', 'W54')
    const identityB: ProviderIdentity = {
      ...identityA,
      providerTarget: { ...identityA.providerTarget!, communicationChannelName: 'slack-bot-b' },
    }
    const keyA = 'S54:slack:C54|cc=channels/slack-bot:default'
    const keyB = 'S54:slack:C54|cc=channels/slack-bot-b:default'
    const event = (providerIdentity: ProviderIdentity): IncomingMessage => ({
      content: 'GATE one event',
      channelType: 'slack',
      channelId: 'C54',
      sender: 'S54',
      timestamp: new Date().toISOString(),
      messageId: 'evt-54',
      hostRef: 'ns/host-appr',
      admittedLinkedUserId: 'linked-user-a',
      providerIdentity,
    })
    const db = pod.storeHandle.worker.db
    try {
      const first = pod.sendAsync(event(identityA))
      await waitForSuspendedRun(pod.sessionProcessor, keyA)
      // The delivery key names the receiving CC, so the delivery through CC B
      // is its own run in CC B's session, not a join to CC A's task.
      const second = pod.sendAsync(event(identityB))
      expect(second).toMatchObject({ status: 'pending' })
      expect(second.taskId).toEqual(expect.any(String))
      expect(second.taskId).not.toBe(first.taskId)
      await waitForSuspendedRun(pod.sessionProcessor, keyB)
      expect(pod.lifecycle.get(first.taskId!)).not.toBeNull()
      expect(pod.lifecycle.get(second.taskId!)).not.toBeNull()
      expect(pod.agent.getPendingApprovals()).toHaveLength(2)
      expect(
        db.prepare('SELECT session_key FROM sessions WHERE session_key = ?').get(keyB)
      ).toEqual({ session_key: keyB })

      vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
        new WorkflowBrokerRequestError(403, 'communication_channel_access_denied', 'denied A')
      )
      expect(await handleProviderMessageAuthorization({ providerIdentity: identityA })).toEqual({
        authorized: false,
        reason: 'unresolved',
        noticeReason: 'missing_channel_grant',
      })
      expect(pod.agent.getPendingApprovals()).toHaveLength(1)
      expect(pod.lifecycle.get(first.taskId!)).toBeNull()
      expect(
        (
          db.prepare('SELECT state FROM sessions WHERE session_key = ?').get(keyA) as {
            state: string
          }
        ).state
      ).toBe('ended')
      // Positive witness: the task of CC B is still alive and waiting.
      expect(pod.lifecycle.get(second.taskId!)).not.toBeNull()
      expect(
        (
          db.prepare('SELECT state FROM sessions WHERE session_key = ?').get(keyB) as {
            state: string
          }
        ).state
      ).not.toBe('ended')
    } finally {
      await pod.shutdown()
    }
  })

  it('S76: TaskExecutor.run fails closed via completeWithoutSession on revoked non-workflow channel message (0 LLM calls, 0 DB writes) and fails retryably on transient 5xx', async () => {
    let mode: 'revoked' | 'error500' | 'ok' = 'revoked'
    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg => {
        if (mode === 'revoked') {
          throw new WorkflowBrokerRequestError(404, 'medium_account_not_found', 'unlinked')
        }
        if (mode === 'error500') {
          throw new WorkflowBrokerRequestError(503, 'upstream_down', '503')
        }
        return { targetUserId: 'linked-user-a', conversationId: msg.channelId }
      },
      llmResponder: async () => ({ content: 'Authorized reply 76' }),
    })

    try {
      // 1) Revoked non-workflow follow-up -> 0 LLM calls, 0 DB writes.
      const resRevoked = await pod.send({
        content: 'Summarize key terms of the contract',
        channelType: 'telegram',
        channelId: 'chat-76',
        sender: 'u-76',
        timestamp: new Date().toISOString(),
        messageId: 'm-76-revoked',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('telegram', 'u-76', 'chat-76'),
      })
      expect(resRevoked.success).toBe(true)
      expect(pod.llmMock).toHaveBeenCalledTimes(0)
      expect(
        (
          pod.storeHandle.worker.db.prepare('SELECT count(*) AS cnt FROM messages').get() as {
            cnt: number
          }
        ).cnt
      ).toBe(0)

      // 2) Transient 5xx -> retryable failure, 0 LLM calls, 0 DB writes.
      mode = 'error500'
      const res500 = await pod.send({
        content: 'Summarize key terms during outage',
        channelType: 'telegram',
        channelId: 'chat-76',
        sender: 'u-76',
        timestamp: new Date().toISOString(),
        messageId: 'm-76-500',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('telegram', 'u-76', 'chat-76'),
      })
      expect(res500.success).toBe(false)
      expect(res500.error?.retryable).toBe(true)
      expect(pod.llmMock).toHaveBeenCalledTimes(0)
      expect(
        (
          pod.storeHandle.worker.db.prepare('SELECT count(*) AS cnt FROM messages').get() as {
            cnt: number
          }
        ).cnt
      ).toBe(0)

      // Liveness witness: linked user executes runAgentLoop normally!
      mode = 'ok'
      const resOk = await pod.send({
        content: 'Summarize key terms now linked',
        channelType: 'telegram',
        channelId: 'chat-76',
        sender: 'u-76',
        timestamp: new Date().toISOString(),
        messageId: 'm-76-ok',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('telegram', 'u-76', 'chat-76'),
      })
      expect(resOk.success).toBe(true)
      expect(resOk.response).toBe('Authorized reply 76')
      expect(pod.llmMock).toHaveBeenCalledTimes(1)
    } finally {
      await pod.shutdown()
    }
  })

  it('S79: handleTaskResult (via main.ts RPCServer) re-verifies live linkedUserId across completed/waiting_approval/failed results and returns pending on transient 5xx without disclosing response', async () => {
    config.enableApproval = false
    config.serverPort = 0

    const storeHandle = makeSqliteStore({ dbPath })
    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    const agent = mainRpcTestSeams.createAgent(queue, lifecycle)
    agent.setConversationStore(storeHandle.store)
    agent.setLLMProvider(
      {
        completeSingleTurn: vi.fn(),
        completeSingleTurnWithTools: vi.fn(async () => ({
          content: 'TOP-SECRET-PDF-SUMMARY-7900',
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
    const rawServer = (rpcServer as unknown as { server: http.Server }).server
    const addr = rawServer.address()
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const identity = makeIdentity('telegram', 'u-79', 'chat-79')
    const edgeHeaders = {
      'content-type': 'application/json',
      'x-clerum-edge-caller': 'channel-reader',
      'x-clerum-edge-host-ref': config.hostName,
      'x-clerum-edge-channel-type': 'telegram',
      'x-clerum-edge-channel-id': 'chat-79',
      'x-clerum-edge-sender': 'u-79',
    }

    try {
      // 1) Submit async message as User A -> completes into main.ts pendingTaskResults!
      vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValue({
        callerContext: {
          targetUserId: 'linked-user-a',
          conversationId: 'chat-79',
        } as never,
      })

      const submitRes = await fetch(`${baseUrl}/v1/runtime/messages?async=true`, {
        method: 'POST',
        headers: edgeHeaders,
        body: JSON.stringify({
          content: 'Read secret PDF',
          channelType: 'telegram',
          channelId: 'chat-79',
          sender: 'u-79',
          timestamp: new Date().toISOString(),
          messageId: 'm-79-1',
          hostRef: config.hostName,
          providerIdentity: identity,
        }),
      })
      expect(submitRes.status).toBe(200)
      const submitted = (await submitRes.json()) as { success: boolean; taskId?: string }
      expect(submitted.success).toBe(true)
      const taskId = submitted.taskId!

      // mainRpcTestSeams does not wire main.ts's internal sessionProcessor, so
      // dispatch the admitted task into our local sessionProcessor to populate
      // main.ts's real pendingTaskResults.
      const admittedTask = queue.getTask(taskId)!
      expect(admittedTask).toBeDefined()
      sessionProcessor.enqueue(
        'u-79:telegram:chat-79|cc=channels/telegram-bot:default',
        admittedTask
      )

      // Wait for task completion in lifecycle
      await vi.waitFor(() => {
        expect(lifecycle.getStatus(taskId)).toBe('completed')
      })

      // 2) Transient broker 5xx during poll -> returns { success: true, status: 'pending' } with ZERO response disclosure!
      vi.mocked(resolveProviderWorkflowCallerContext).mockRejectedValueOnce(
        new WorkflowBrokerRequestError(503, 'upstream_down', '503')
      )
      const poll503 = await fetch(`${baseUrl}/v1/runtime/tasks/${taskId}/result`, {
        headers: edgeHeaders,
      })
      expect(poll503.status).toBe(200)
      const body503 = (await poll503.json()) as Record<string, unknown>
      expect(body503).toEqual({ success: true, status: 'pending' })
      expect(JSON.stringify(body503)).not.toContain('TOP-SECRET-PDF-SUMMARY-7900')

      // 3) Admin relinks u-79 to User B -> poll returns terminal approval_identity_mismatch with ZERO response/attachments!
      vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValueOnce({
        callerContext: {
          targetUserId: 'linked-user-b',
          conversationId: 'chat-79',
        } as never,
      })
      const pollMismatch = await fetch(`${baseUrl}/v1/runtime/tasks/${taskId}/result`, {
        headers: edgeHeaders,
      })
      expect(pollMismatch.status).toBe(200)
      const bodyMismatch = (await pollMismatch.json()) as {
        success: boolean
        status: string
        response?: string
        error?: { code: string; retryable: boolean }
      }
      expect(bodyMismatch.success).toBe(false)
      expect(bodyMismatch.error?.code).toBe('approval_identity_mismatch')
      expect(bodyMismatch.response).toBeUndefined()
      expect(JSON.stringify(bodyMismatch)).not.toContain('TOP-SECRET-PDF-SUMMARY-7900')
    } finally {
      await rpcServer.stop()
      await agent.stop()
      await storeHandle.shutdown()
    }
  })

  it('S85: identity abort during run() and resumeAfterApproval() skips cancelTurn, awaits unwind, clears activeExecutors, keeps S_A ended, and User B m2 completes cleanly', async () => {
    let liveUser: string | null = 'linked-user-a'
    let releaseSlowLlm!: () => void
    let slowLlmEntered!: () => void
    let slowGate = new Promise<void>(resolve => {
      releaseSlowLlm = resolve
    })
    let slowEnteredPromise = new Promise<void>(resolve => {
      slowLlmEntered = resolve
    })

    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg =>
        liveUser ? { targetUserId: liveUser, conversationId: msg.channelId } : null,
      llmResponder: async (_messages, idx) => {
        if (idx === 0) {
          // Variant (a): slow run() processing
          slowLlmEntered()
          await slowGate
          return { content: 'SHOULD-BE-SUPPRESSED-A' }
        }
        if (idx === 1) {
          // User B's m2 after Variant (a)
          return { content: 'User B m2 clean after run abort' }
        }
        if (idx === 2) {
          // Variant (b): suspend for approval first
          return {
            content: null,
            tool_calls: [{ id: 'tc-85b', name: 'srv__gated_action', arguments: { note: '85b' } }],
            finish_reason: FinishReason.ToolUse,
          }
        }
        if (idx === 3) {
          // Inside resumeAfterApproval() LLM continuation — pause so reconcileChannelIdentity aborts it!
          slowLlmEntered()
          await slowGate
          return { content: 'SHOULD-BE-SUPPRESSED-RESUME' }
        }
        return { content: 'User B m2 clean after resume abort' }
      },
    })

    try {
      // Variant (a): abort during TaskExecutor.run()
      const keyA = 'u-85a:slack:D_85A|cc=channels/slack-bot:default'
      const runPromiseA = pod.send({
        content: 'Long processing User A turn',
        channelType: 'slack',
        channelId: 'D_85A',
        sender: 'u-85a',
        timestamp: new Date().toISOString(),
        messageId: 'm-85a-1',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-85a', 'D_85A', 'W85'),
      })
      await slowEnteredPromise

      const sessionA = pod.storeHandle.worker.db
        .prepare('SELECT id FROM sessions WHERE session_key = ?')
        .get(keyA) as { id: string }

      // Relink to User B and reconcile while User A is processing!
      liveUser = 'linked-user-b'
      const reconcileA = pod.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'W85',
        providerUserId: 'u-85a',
        channelScope: null,
        liveLinkedUserId: 'linked-user-b',
      })
      releaseSlowLlm()
      await reconcileA
      await runPromiseA.catch(() => undefined)

      const stateA = pod.storeHandle.worker.db
        .prepare('SELECT state FROM sessions WHERE id = ?')
        .get(sessionA.id) as { state: string }
      expect(stateA.state).toBe('ended')

      // User B sends m2 on exact same sessionKey -> inserts S_B with 0 UNIQUE constraint error!
      const userB_A = await pod.send({
        content: 'User B m2 on D_85A',
        channelType: 'slack',
        channelId: 'D_85A',
        sender: 'u-85a',
        timestamp: new Date().toISOString(),
        messageId: 'm-85a-b',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-b',
        providerIdentity: makeIdentity('slack', 'u-85a', 'D_85A', 'W85'),
      })
      expect(userB_A.success).toBe(true)
      expect(userB_A.response).toBe('User B m2 clean after run abort')

      // Variant (b): abort during resumeAfterApproval()
      liveUser = 'linked-user-a'
      slowGate = new Promise<void>(resolve => {
        releaseSlowLlm = resolve
      })
      slowEnteredPromise = new Promise<void>(resolve => {
        slowLlmEntered = resolve
      })
      const keyB = 'u-85b:slack:D_85B|cc=channels/slack-bot:default'
      const susp = await pod.send({
        content: 'Suspend for 85b',
        channelType: 'slack',
        channelId: 'D_85B',
        sender: 'u-85b',
        timestamp: new Date().toISOString(),
        messageId: 'm-85b-1',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-85b', 'D_85B', 'W85'),
      })
      expect(susp.status).toBe('waiting_approval')
      await waitForSuspendedRun(pod.sessionProcessor, keyB)
      const session85B = pod.storeHandle.worker.db
        .prepare('SELECT id FROM sessions WHERE session_key = ?')
        .get(keyB) as { id: string }

      // Approve as User A -> enters resumeAfterApproval() LLM continuation and pauses at slowGate
      const appr = await pod.agent.handleApproval(
        'u-85b',
        susp.approval!.requestId,
        false,
        'slack',
        'D_85B'
      )
      expect(appr.success).toBe(true)
      await slowEnteredPromise

      // Relink to User B and reconcile mid-resumeAfterApproval!
      liveUser = 'linked-user-b'
      const reconcileB = pod.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'W85',
        providerUserId: 'u-85b',
        channelScope: null,
        liveLinkedUserId: 'linked-user-b',
      })
      releaseSlowLlm()
      await reconcileB

      const state85B = pod.storeHandle.worker.db
        .prepare('SELECT state FROM sessions WHERE id = ?')
        .get(session85B.id) as { state: string }
      expect(state85B.state).toBe('ended')

      // User B sends m2 -> suspendedSessions was released and S_B completes cleanly!
      const userB_B = await pod.send({
        content: 'User B m2 on D_85B',
        channelType: 'slack',
        channelId: 'D_85B',
        sender: 'u-85b',
        timestamp: new Date().toISOString(),
        messageId: 'm-85b-b',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-b',
        providerIdentity: makeIdentity('slack', 'u-85b', 'D_85B', 'W85'),
      })
      expect(userB_B.success).toBe(true)
      expect(userB_B.response).toBe('User B m2 clean after resume abort')
    } finally {
      await pod.shutdown()
    }
  })

  it('S87: approved resume past attachment TTL reads pinned attachment while sessions.state = processing after approve() deletes pending_approvals, and rejects once idle', async () => {
    const toolOutputs: Record<string, string> = {}
    let attId = ''

    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg => ({
        targetUserId: 'linked-user-a',
        conversationId: msg.channelId,
      }),
      llmResponder: async (messages, idx) => {
        for (const m of messages) {
          if (m.role === 'tool' && m.tool_call_id) toolOutputs[m.tool_call_id] = m.content
        }
        if (idx === 0) {
          // Suspend on gated tool first
          return {
            content: null,
            tool_calls: [
              { id: 'tc-87-gate', name: 'srv__gated_action', arguments: { note: 'pin' } },
            ],
            finish_reason: FinishReason.ToolUse,
          }
        }
        if (idx === 1) {
          // After approval resumes (pending_approvals is DELETED, sessions.state = 'processing'),
          // read the TTL-expired attachment!
          return {
            content: null,
            tool_calls: [
              {
                id: 'tc-87-read',
                name: 'clerum__attachment_read',
                arguments: { attachmentId: attId },
              },
            ],
            finish_reason: FinishReason.ToolUse,
          }
        }
        return { content: 'Read pinned attachment past TTL cleanly' }
      },
    })

    try {
      const nowEpoch = Math.floor(Date.now() / 1000)
      const seeded = await seedAttachment({
        store: pod.attachmentStore,
        storeHandle: pod.storeHandle,
        bytes: Buffer.from('PINNED-PAST-TTL-SECRET-8787'),
        filename: 'pinned.txt',
        declaredMediaType: 'text/plain',
        channelId: 'chat-87',
        expiresAtEpoch: nowEpoch + 3600,
      })
      attId = seeded.attachmentId

      // 1) Suspend turn for approval
      const t1 = await pod.send({
        content: 'Run gated then read pinned.txt',
        channelType: 'telegram',
        channelId: 'chat-87',
        sender: 'u-prov',
        timestamp: new Date().toISOString(),
        messageId: 'm-87-1',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('telegram', 'u-prov', 'chat-87'),
        channelAttachmentIds: [attId],
      })
      expect(t1.status).toBe('waiting_approval')

      // 2) Push attachment expires_at into the past (simulating clock advancing past TTL) & run TTL sweep -> MUST preserve blob!
      pod.storeHandle.worker.db
        .prepare('UPDATE conversation_attachments SET expires_at = ? WHERE attachment_id = ?')
        .run(nowEpoch - 120, attId)

      const sweepWhileWaiting = await pod.attachmentStore.sweepExpired(
        {
          sweepExpiredChannelAttachments: (now, limit) =>
            pod.storeHandle.store.sweepExpiredChannelAttachments!(now, limit),
        },
        { nowEpoch: nowEpoch + 10 }
      )
      expect(sweepWhileWaiting.sweptRows).toBe(0)

      // 3) Approve -> approve() deletes pending_approvals and transitions sessions.state = 'processing';
      // resumed clerum__attachment_read MUST still read the pinned attachment cleanly!
      const approved = await pod.agent.handleApproval(
        'u-prov',
        t1.approval!.requestId,
        false,
        'telegram',
        'chat-87'
      )
      expect(approved.success).toBe(true)

      await vi.waitFor(() => {
        expect(toolOutputs['tc-87-read']).toContain('PINNED-PAST-TTL-SECRET-8787')
      })

      // 4) Once turn completes and returns to 'idle', direct owner read rejects as expired (attachment_not_found)!
      await vi.waitFor(() => {
        const row = pod.storeHandle.worker.db
          .prepare('SELECT state FROM sessions WHERE session_key = ?')
          .get(seeded.sessionKey) as { state: string }
        expect(row.state).toBe('idle')
      })

      const rowAfterIdle = await pod.storeHandle.store.getChannelAttachmentForOwner!(
        attId,
        seeded.sessionKey,
        'linked-user-a',
        nowEpoch + 10
      )
      expect(rowAfterIdle).toBeNull()
    } finally {
      await pod.shutdown()
    }
  })

  it('BR-T1 & T-BR01-d: real HTTP /v1/runtime/tasks/:id/result serves 200 completed/waiting_approval/failed for owner, cancelled pre-purge, 404 post-purge, and 403 wrong edge caller', async () => {
    config.enableApproval = true
    config.serverPort = 0

    const storeHandle = makeSqliteStore({ dbPath })
    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    let llmMode: 'complete' | 'suspend' | 'fail' = 'complete'

    const agent = mainRpcTestSeams.createAgent(queue, lifecycle)
    agent.setConversationStore(storeHandle.store)
    agent.setApprovalConfig(
      {
        defaultPolicy: 'allow_all',
        tools: { srv__gated_action: true },
      } as never,
      undefined,
      false
    )
    agent.setLLMProvider(
      {
        completeSingleTurn: vi.fn(),
        completeSingleTurnWithTools: vi.fn(async () => {
          if (llmMode === 'fail') {
            throw new Error('simulated-llm-failure-brt1')
          }
          if (llmMode === 'suspend') {
            return {
              content: null,
              tool_calls: [
                { id: 'tc-brt1', name: 'srv__gated_action', arguments: { note: 'brt1' } },
              ],
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
              finish_reason: FinishReason.ToolUse,
            }
          }
          return {
            content: 'OWNER-COMPLETED-WITNESS-BRT1',
            tool_calls: null,
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            finish_reason: FinishReason.Stop,
          }
        }),
        getProviderType: () => 'openai' as const,
        classifyError: (err: unknown) => ({
          code: 'LLM_API_CALL_FAILED',
          retryable: false,
          message: err instanceof Error ? err.message : String(err),
        }),
      } as never,
      'gpt-4o'
    )
    agent.setMcpManager({
      configuredConnectors: () => [],
      getAllTools: () => [
        {
          name: 'srv__gated_action',
          description: 'Gated tool for BR-T1',
          inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
          serverName: 'srv',
        },
      ],
      callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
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
    const addr = (rpcServer as unknown as { server: http.Server }).server.address()
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const edgeHeaders = {
      'content-type': 'application/json',
      'x-clerum-edge-caller': 'channel-reader',
      'x-clerum-edge-host-ref': config.hostName,
      'x-clerum-edge-channel-type': 'telegram',
      'x-clerum-edge-channel-id': 'chat-brt1',
      'x-clerum-edge-sender': 'u-brt1',
    }

    const submitAndDispatch = async (msgId: string, channelId = 'chat-brt1') => {
      const headers = { ...edgeHeaders, 'x-clerum-edge-channel-id': channelId }
      const res = await fetch(`${baseUrl}/v1/runtime/messages?async=true`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          content: `turn ${msgId}`,
          channelType: 'telegram',
          channelId,
          sender: 'u-brt1',
          timestamp: new Date().toISOString(),
          messageId: msgId,
          hostRef: config.hostName,
          providerIdentity: makeIdentity('telegram', 'u-brt1', channelId),
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { success: boolean; taskId?: string }
      expect(body.success).toBe(true)
      const taskId = body.taskId!
      const admitted = queue.getTask(taskId)!
      sessionProcessor.enqueue(
        `u-brt1:telegram:${channelId}|cc=channels/telegram-bot:default`,
        admitted
      )
      return taskId
    }

    try {
      vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValue({
        callerContext: {
          targetUserId: 'linked-user-a',
          conversationId: 'chat-brt1',
        } as never,
      })

      // 1) Positive 200 witness: completed task
      llmMode = 'complete'
      const completedId = await submitAndDispatch('m-brt1-completed')
      await vi.waitFor(() => expect(lifecycle.getStatus(completedId)).toBe('completed'))
      const pollCompleted = await fetch(`${baseUrl}/v1/runtime/tasks/${completedId}/result`, {
        headers: edgeHeaders,
      })
      expect(pollCompleted.status).toBe(200)
      expect(await pollCompleted.json()).toMatchObject({
        success: true,
        status: 'completed',
        response: 'OWNER-COMPLETED-WITNESS-BRT1',
      })

      // 2) Unauthorized edge caller -> 401; wrong sender -> 404 (ownership mismatch)
      const wrongCaller = await fetch(`${baseUrl}/v1/runtime/tasks/${completedId}/result`, {
        headers: {
          ...edgeHeaders,
          'x-clerum-edge-caller': 'unauthorized-caller',
        },
      })
      expect(wrongCaller.status).toBe(401)
      const wrongSender = await fetch(`${baseUrl}/v1/runtime/tasks/${completedId}/result`, {
        headers: {
          ...edgeHeaders,
          'x-clerum-edge-sender': 'u-other-caller',
        },
      })
      expect(wrongSender.status).toBe(404)

      // 3) Positive 200 witness: failed task
      llmMode = 'fail'
      const failedId = await submitAndDispatch('m-brt1-failed', 'chat-brt1-fail')
      await vi.waitFor(() => expect(lifecycle.getStatus(failedId)).toBe('failed'))
      const pollFailed = await fetch(`${baseUrl}/v1/runtime/tasks/${failedId}/result`, {
        headers: { ...edgeHeaders, 'x-clerum-edge-channel-id': 'chat-brt1-fail' },
      })
      expect(pollFailed.status).toBe(200)
      expect(await pollFailed.json()).toMatchObject({
        success: false,
        status: 'completed',
        error: expect.objectContaining({
          message: expect.stringContaining('simulated-llm-failure-brt1'),
        }),
      })

      // 4) Positive 200 witness: waiting_approval task, then revoked/purged -> 404
      llmMode = 'suspend'
      const waitingId = await submitAndDispatch('m-brt1-wait', 'chat-brt1-wait')
      await vi.waitFor(() => expect(agent.getPendingApprovals()).toHaveLength(1))
      const pollWaiting = await fetch(`${baseUrl}/v1/runtime/tasks/${waitingId}/result`, {
        headers: { ...edgeHeaders, 'x-clerum-edge-channel-id': 'chat-brt1-wait' },
      })
      expect(pollWaiting.status).toBe(200)
      expect(await pollWaiting.json()).toMatchObject({
        success: true,
        status: 'waiting_approval',
        approval: expect.objectContaining({ taskId: waitingId }),
      })

      // Revoke and purge waiting task via reconcileChannelIdentity -> poll returns 404!
      await agent.reconcileChannelIdentity({
        medium: 'telegram',
        workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(
          makeIdentity('telegram', 'u-brt1', 'chat-brt1-wait')
        ),
        providerUserId: 'u-brt1',
        channelScope: 'chat-brt1-wait',
        liveLinkedUserId: null,
      })
      const pollAfterRevoke = await fetch(`${baseUrl}/v1/runtime/tasks/${waitingId}/result`, {
        headers: { ...edgeHeaders, 'x-clerum-edge-channel-id': 'chat-brt1-wait' },
      })
      expect(pollAfterRevoke.status).toBe(404)

      // 5) T-BR01-d: pre-purge cancelled task returns 200 { success: false, status: 'cancelled' }!
      const cancelledTask = queue.createTaskFromMessage(
        {
          content: 'cancel me',
          channelType: 'telegram',
          channelId: 'chat-brt1-cancel',
          sender: 'u-brt1',
          timestamp: new Date().toISOString(),
          messageId: 'm-brt1-cancel',
          hostRef: config.hostName,
          admittedLinkedUserId: 'linked-user-a',
          providerIdentity: makeIdentity('telegram', 'u-brt1', 'chat-brt1-cancel'),
        },
        async () => undefined,
        'normal'
      )
      lifecycle.register(cancelledTask)
      lifecycle.transition(cancelledTask.id, 'cancelled', 'user_requested')

      const pollCancelled = await fetch(`${baseUrl}/v1/runtime/tasks/${cancelledTask.id}/result`, {
        headers: { ...edgeHeaders, 'x-clerum-edge-channel-id': 'chat-brt1-cancel' },
      })
      expect(pollCancelled.status).toBe(200)
      expect(await pollCancelled.json()).toEqual({
        success: false,
        status: 'cancelled',
      })
    } finally {
      await rpcServer.stop()
      await agent.stop()
      await storeHandle.shutdown()
    }
  })

  it('T-BR07-a, T-BR07-b & T-BR07-c: identity abort suppresses need_approval (pre & post suspendForApproval), TaskLimitError/failTurn catch writes, and Step 4 purges approvalMap', async () => {
    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg => ({
        targetUserId: 'linked-user-a',
        conversationId: msg.channelId,
      }),
      llmResponder: async () => ({
        content: null,
        tool_calls: [{ id: 'tc-br07', name: 'srv__gated_action', arguments: { note: 'br07' } }],
        finish_reason: FinishReason.ToolUse,
      }),
    })

    try {
      const cm = pod.agent.getConversationManager()
      const origSuspend = cm.suspendForApproval.bind(cm)
      const origComplete = cm.completeTurn.bind(cm)
      const failTurnSpy = vi.spyOn(cm, 'failTurn')

      // --- T-BR07-a (1): Liveness witness — without abort, onApprovalNeeded IS called & DB state === awaiting_approval ---
      const witnessRes = await pod.send({
        content: 'Witness suspend',
        channelType: 'slack',
        channelId: 'D_BR07_WITNESS',
        sender: 'u-br07',
        timestamp: new Date().toISOString(),
        messageId: 'm-br07-witness',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-br07', 'D_BR07_WITNESS', 'W07'),
      })
      expect(witnessRes.status).toBe('waiting_approval')
      const witnessKey = 'u-br07:slack:D_BR07_WITNESS|cc=channels/slack-bot:default'
      const witnessRow = pod.storeHandle.worker.db
        .prepare('SELECT state FROM sessions WHERE session_key = ?')
        .get(witnessKey) as { state: string }
      expect(witnessRow.state).toBe('awaiting_approval')

      // --- T-BR07-a (2): Abort during await suspendForApproval -> emitSuspended & onApprovalNeeded NOT called ---
      let suspendEntered!: () => void
      const suspendEnteredPromise = new Promise<void>(resolve => {
        suspendEntered = resolve
      })
      let releaseSuspend!: () => void
      const suspendGate = new Promise<void>(resolve => {
        releaseSuspend = resolve
      })
      const suspendSpy = vi.spyOn(cm, 'suspendForApproval').mockImplementationOnce(async (c, a) => {
        suspendEntered()
        await suspendGate
        return origSuspend(c, a)
      })
      const approvalNeededEvents: unknown[] = []
      pod.agent.on('tool:approval_needed', e => approvalNeededEvents.push(e))

      const racePromise = pod.send({
        content: 'Suspend raced by identity abort',
        channelType: 'slack',
        channelId: 'D_BR07_A',
        sender: 'u-br07-a',
        timestamp: new Date().toISOString(),
        messageId: 'm-br07-a',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-br07-a', 'D_BR07_A', 'W07'),
      })
      await suspendEnteredPromise

      // Register a spy reporter for this taskId to verify emitSuspended is NOT called.
      const activeExecutors = (
        pod.agent as unknown as {
          activeExecutors: Map<
            string,
            { abortForIdentity: (r: 'identity_changed' | 'identity_revoked') => void }
          >
          approvalMap: Map<
            string,
            {
              taskId: string
              timerId?: ReturnType<typeof setTimeout>
              registeredAt: Date
              binding: Record<string, unknown>
            }
          >
        }
      ).activeExecutors
      const racedTaskId = Array.from(activeExecutors.keys()).find(
        id => id !== witnessRes.approval!.taskId
      )!
      const emitSuspendedSpy = vi.fn()
      progressReporterRegistry.set(racedTaskId, { emitSuspended: emitSuspendedSpy } as never)

      const reconcilePromise = pod.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'W07',
        providerUserId: 'u-br07-a',
        channelScope: null,
        liveLinkedUserId: 'linked-user-b',
      })
      releaseSuspend()
      await reconcilePromise
      await racePromise.catch(() => undefined)
      progressReporterRegistry.delete(racedTaskId)

      expect(suspendSpy).toHaveBeenCalledTimes(1)
      expect(emitSuspendedSpy).toHaveBeenCalledTimes(0)
      expect(approvalNeededEvents).toHaveLength(0)
      const racedKey = 'u-br07-a:slack:D_BR07_A|cc=channels/slack-bot:default'
      const racedRow = pod.storeHandle.worker.db
        .prepare('SELECT state FROM sessions WHERE session_key = ?')
        .get(racedKey) as { state: string }
      expect(racedRow.state).toBe('ended')

      // --- T-BR07-a (3): Pre-suspendForApproval guard — if identityAbortReason is already set
      // when case 'need_approval' enters, suspendForApproval MUST NOT be called at all.
      suspendSpy.mockClear()
      approvalNeededEvents.length = 0
      const preGuardTurn = await pod.send({
        content: 'Seed conversation for pre-suspend guard',
        channelType: 'slack',
        channelId: 'D_BR07_PRE',
        sender: 'u-br07-pre',
        timestamp: new Date().toISOString(),
        messageId: 'm-br07-pre',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-br07-pre', 'D_BR07_PRE', 'W07'),
      })
      expect(preGuardTurn.status).toBe('waiting_approval')
      const preExec = activeExecutors.get(preGuardTurn.approval!.taskId)! as unknown as {
        abortForIdentity: (r: 'identity_changed' | 'identity_revoked') => void
        handleLoopResult: (result: unknown) => Promise<void>
      }
      suspendSpy.mockClear()
      approvalNeededEvents.length = 0
      preExec.abortForIdentity('identity_changed')
      await preExec.handleLoopResult({
        type: 'need_approval',
        approval: {
          request_id: 'req-br07-pre-suppressed',
          tool_name: 'clerum__gfs_save_attachment',
          parameters: {},
          description: 'Save file',
        },
      })
      expect(suspendSpy).toHaveBeenCalledTimes(0)
      expect(approvalNeededEvents).toHaveLength(0)

      // --- T-BR07-b: TaskLimitError + abortForIdentity in run() AND suspendForApproval throwing while identityAbortReason !== null ---
      failTurnSpy.mockClear()
      let limitThrowEntered!: () => void
      const limitThrowEnteredPromise = new Promise<void>(resolve => {
        limitThrowEntered = resolve
      })
      let releaseLimitThrow!: () => void
      const limitThrowGate = new Promise<void>(resolve => {
        releaseLimitThrow = resolve
      })
      const completeTurnSpy = vi
        .spyOn(cm, 'completeTurn')
        .mockImplementation(async (c, r) => origComplete(c, r))
      vi.spyOn(cm, 'suspendForApproval').mockImplementationOnce(async () => {
        limitThrowEntered()
        await limitThrowGate
        throw new TaskLimitError('TASK_DURATION_LIMIT', 'duration hit during abort')
      })

      const failSpyEvents: unknown[] = []
      pod.agent.on('task:failed', e => failSpyEvents.push(e))

      const limitRace = pod.send({
        content: 'TaskLimitError during identity abort',
        channelType: 'slack',
        channelId: 'D_BR07_B',
        sender: 'u-br07-b',
        timestamp: new Date().toISOString(),
        messageId: 'm-br07-b',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-br07-b', 'D_BR07_B', 'W07'),
      })
      await limitThrowEnteredPromise
      const reconcileB = pod.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'W07',
        providerUserId: 'u-br07-b',
        channelScope: null,
        liveLinkedUserId: null,
      })
      releaseLimitThrow()
      await reconcileB
      await limitRace.catch(() => undefined)

      expect(failTurnSpy).toHaveBeenCalledTimes(0)
      expect(completeTurnSpy).toHaveBeenCalledTimes(0)
      expect(failSpyEvents).toHaveLength(0)

      // Liveness witness for T-BR07-b: without abortForIdentity, TaskLimitError DOES call failTurn and emit task:failed!
      vi.spyOn(cm, 'suspendForApproval').mockRejectedValueOnce(
        new TaskLimitError('TASK_DURATION_LIMIT', 'normal duration limit')
      )
      const normalLimitRes = await pod.send({
        content: 'Normal TaskLimitError',
        channelType: 'slack',
        channelId: 'D_BR07_B_WITNESS',
        sender: 'u-br07-bw',
        timestamp: new Date().toISOString(),
        messageId: 'm-br07-bw',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-br07-bw', 'D_BR07_B_WITNESS', 'W07'),
      })
      expect(normalLimitRes.success).toBe(false)
      expect(failTurnSpy).toHaveBeenCalled()
      expect(failSpyEvents.length).toBeGreaterThan(0)

      // --- T-BR07-c: Step 4 purges any approvalMap entry matching the aborted processing taskId ---
      let step4Entered!: () => void
      const step4EnteredPromise = new Promise<void>(resolve => {
        step4Entered = resolve
      })
      let releaseStep4!: () => void
      const step4Gate = new Promise<void>(resolve => {
        releaseStep4 = resolve
      })
      pod.llmMock.mockImplementationOnce(async () => {
        step4Entered()
        await step4Gate
        return {
          content: 'late reply',
          tool_calls: null,
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          finish_reason: FinishReason.Stop,
        }
      })

      const step4Turn = pod.send({
        content: 'Processing with stray approvalMap entry',
        channelType: 'slack',
        channelId: 'D_BR07_C',
        sender: 'u-br07-c',
        timestamp: new Date().toISOString(),
        messageId: 'm-br07-c',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-br07-c', 'D_BR07_C', 'W07'),
      })
      await step4EnteredPromise

      const step4TaskId = Array.from(activeExecutors.keys()).find(
        id => id !== witnessRes.approval!.taskId
      )!
      const approvalMap = (
        pod.agent as unknown as {
          approvalMap: Map<
            string,
            {
              taskId: string
              timerId?: ReturnType<typeof setTimeout>
              registeredAt: Date
              binding: Record<string, unknown>
            }
          >
        }
      ).approvalMap
      approvalMap.set('req-stray-step4', {
        taskId: step4TaskId,
        registeredAt: new Date(),
        binding: { channelType: 'slack', userId: 'u-br07-c', channelId: 'D_BR07_C' },
      })
      expect(approvalMap.has('req-stray-step4')).toBe(true)

      const reconcileC = pod.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'W07',
        providerUserId: 'u-br07-c',
        channelScope: null,
        liveLinkedUserId: 'linked-user-b',
      })
      releaseStep4()
      await reconcileC
      await step4Turn.catch(() => undefined)

      expect(approvalMap.has('req-stray-step4')).toBe(false)
    } finally {
      await pod.coldCrash()
    }
  })

  it('T-BR08-b: parseSessionKey handles Teams and colon-bearing threadIds', () => {
    expect(parseSessionKey('29:aad:teams:19:room@thread.tacv2:default')).toEqual({
      userId: '29:aad',
      channelType: 'teams',
      channelId: '19:room@thread.tacv2',
      threadId: undefined,
    })
    expect(parseSessionKey('u1:teams:19:room@thread.tacv2:default')).toEqual({
      userId: 'u1',
      channelType: 'teams',
      channelId: '19:room@thread.tacv2',
      threadId: undefined,
    })
    expect(parseSessionKey('29:aad:teams:19:room@thread.tacv2:170001')).toEqual({
      userId: '29:aad',
      channelType: 'teams',
      channelId: '19:room@thread.tacv2',
      threadId: '170001',
    })
    expect(parseSessionKey('u1:slack:C1:t:1')).toEqual({
      userId: 'u1',
      channelType: 'slack',
      channelId: 'C1',
      threadId: 't:1',
    })
    expect(parseSessionKey('foo:bar')).toBeNull()
  })

  it('T-R2A-01, T-R2A-02 & T-R2A-03: reconcile aborts processing tasks before its first await, completeWithStaticResponse guards identity abort, and SQLite updateSessionState refuses ended-session resurrection', async () => {
    const pod = buildPod({
      dbPath,
      tmpDir,
      resolveCaller: async msg => ({
        targetUserId: 'linked-user-a',
        conversationId: msg.channelId,
      }),
      llmResponder: async (_messages, callIndex) => ({
        content: null,
        tool_calls: [
          {
            id: `tc-r2a-${callIndex}`,
            name: 'srv__gated_action',
            arguments: { step: callIndex },
          },
        ],
        finish_reason: FinishReason.ToolUse,
      }),
    })

    try {
      const db = pod.storeHandle.worker.db
      const cm = (
        pod.agent as unknown as {
          conversationManager: {
            suspendForApproval: (...args: unknown[]) => Promise<void>
            completeTurn: (...args: unknown[]) => Promise<void>
            failTurn: (...args: unknown[]) => Promise<void>
            getStore: () => {
              endObsoleteApprovalSession?: (...args: unknown[]) => Promise<unknown>
            }
          }
        }
      ).conversationManager

      // --- T-R2A-01: a chat that suspends while the reconcile awaits, across two chats of the same user ---
      // Chat 1 enters waiting_approval (liveness witness: approval registered).
      const chat1Res = await pod.send({
        content: 'Run approval tool on chat 1',
        channelType: 'slack',
        channelId: 'C_R2A_1',
        sender: 'u-r2a-1',
        timestamp: new Date().toISOString(),
        messageId: 'm-r2a-1',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-r2a-1', 'C_R2A_1', 'W_R2A'),
      })
      expect(chat1Res.status).toBe('waiting_approval')
      expect(pod.agent.getPendingApprovals()).toHaveLength(1)

      // Chat 2 enters suspendForApproval and pauses on suspendGate.
      const origSuspend = cm.suspendForApproval.bind(cm)
      let chat2InSuspend!: () => void
      const chat2InSuspendPromise = new Promise<void>(r => {
        chat2InSuspend = r
      })
      let releaseChat2Suspend!: () => void
      const chat2SuspendGate = new Promise<void>(r => {
        releaseChat2Suspend = r
      })
      const suspendSpy = vi.spyOn(cm, 'suspendForApproval').mockImplementationOnce(async (...a) => {
        chat2InSuspend()
        await chat2SuspendGate
        return origSuspend(...a)
      })

      const chat2Promise = pod.send({
        content: 'Run approval tool on chat 2',
        channelType: 'slack',
        channelId: 'C_R2A_2',
        sender: 'u-r2a-1',
        timestamp: new Date().toISOString(),
        messageId: 'm-r2a-2',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-r2a-1', 'C_R2A_2', 'W_R2A'),
      })
      await chat2InSuspendPromise

      // Gate the reconcile's first endObsoleteApprovalSession (Chat 1, a waiting
      // approval, so no bounded wait comes before it) so Chat 2 finishes
      // suspendForApproval WHILE the reconcile is mid-await.
      const store = cm.getStore()
      const origEndObsolete = store.endObsoleteApprovalSession!.bind(store)
      let endOpEntered!: () => void
      const endOpEnteredPromise = new Promise<void>(r => {
        endOpEntered = r
      })
      let releaseEndOp!: () => void
      const endOpGate = new Promise<void>(r => {
        releaseEndOp = r
      })
      vi.spyOn(store, 'endObsoleteApprovalSession').mockImplementationOnce(async (...a) => {
        endOpEntered()
        await endOpGate
        return origEndObsolete(...a)
      })

      const chat2ApprovalEvents: unknown[] = []
      pod.agent.on('tool:approval_needed', e => chat2ApprovalEvents.push(e))

      const reconcilePromise = pod.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'W_R2A',
        providerUserId: 'u-r2a-1',
        channelScope: null,
        liveLinkedUserId: 'linked-user-b',
      })
      await endOpEnteredPromise

      // Release Chat 2's suspendForApproval BEFORE the end op finishes!
      // The reconcile already aborted Chat 2 synchronously, so Chat 2 MUST NOT register an approval.
      releaseChat2Suspend()
      await new Promise(r => setTimeout(r, 25))
      releaseEndOp()

      await reconcilePromise
      await chat2Promise.catch(() => undefined)
      suspendSpy.mockRestore()

      expect(chat2ApprovalEvents).toHaveLength(0)
      expect(pod.agent.getPendingApprovals()).toHaveLength(0)
      const chat1Key = 'u-r2a-1:slack:C_R2A_1|cc=channels/slack-bot:default'
      const chat2Key = 'u-r2a-1:slack:C_R2A_2|cc=channels/slack-bot:default'
      expect(
        (
          db.prepare('SELECT state FROM sessions WHERE session_key = ?').get(chat1Key) as {
            state: string
          }
        ).state
      ).toBe('ended')
      expect(
        (
          db.prepare('SELECT state FROM sessions WHERE session_key = ?').get(chat2Key) as {
            state: string
          }
        ).state
      ).toBe('ended')

      // --- T-R2A-02: completeWithStaticResponse guards identity abort before/after completeTurn & on failTurn ---
      // Liveness witness: attachment-only turn WITHOUT abort completes, emits task:completed, and delivers static reply.
      const completedStaticEvents: unknown[] = []
      pod.agent.on('task:completed', e => completedStaticEvents.push(e))
      const witnessStatic = await pod.send({
        content: '',
        channelType: 'slack',
        channelId: 'C_R2A_STATIC_OK',
        sender: 'u-r2a-2',
        timestamp: new Date().toISOString(),
        messageId: 'm-r2a-static-ok',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-r2a-2', 'C_R2A_STATIC_OK', 'W_R2A'),
        attachmentIngestErrors: [
          { filename: 'big.pdf', code: 'file_too_large', message: 'Too large' },
        ],
      })
      expect(witnessStatic.success).toBe(true)
      expect(witnessStatic.response).toContain('big.pdf')
      // `responseCallback` resolves `pod.send()` one microtask before `onComplete` emits `task:completed`.
      await new Promise(r => setImmediate(r))
      expect(completedStaticEvents).toHaveLength(1)
      completedStaticEvents.length = 0

      // Abort during completeTurn in completeWithStaticResponse -> responseCallback NOT called, onComplete NOT called.
      const origCompleteTurn = cm.completeTurn.bind(cm)
      const failTurnSpy = vi.spyOn(cm, 'failTurn')
      let enteredComplete!: () => void
      const enteredCompletePromise = new Promise<void>(r => {
        enteredComplete = r
      })
      let releaseComplete!: () => void
      const completeGate = new Promise<void>(r => {
        releaseComplete = r
      })
      vi.spyOn(cm, 'completeTurn').mockImplementationOnce(async (...a) => {
        enteredComplete()
        await completeGate
        return origCompleteTurn(...a)
      })

      const staticRacePromise = pod.send({
        content: '',
        channelType: 'slack',
        channelId: 'C_R2A_STATIC_RACE',
        sender: 'u-r2a-3',
        timestamp: new Date().toISOString(),
        messageId: 'm-r2a-static-race',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-r2a-3', 'C_R2A_STATIC_RACE', 'W_R2A'),
        attachmentIngestErrors: [
          { filename: 'secret-name.pdf', code: 'file_too_large', message: 'Too large' },
        ],
      })
      await enteredCompletePromise
      const reconcileStatic = pod.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'W_R2A',
        providerUserId: 'u-r2a-3',
        channelScope: null,
        liveLinkedUserId: null,
      })
      releaseComplete()
      await reconcileStatic
      await staticRacePromise.catch(() => undefined)
      await new Promise(r => setImmediate(r))
      expect(completedStaticEvents).toHaveLength(0)

      // Also verify failTurn skipped when completeTurn throws after identity abort.
      failTurnSpy.mockClear()
      let enteredThrowComplete!: () => void
      const enteredThrowCompletePromise = new Promise<void>(r => {
        enteredThrowComplete = r
      })
      let releaseThrowComplete!: () => void
      const throwCompleteGate = new Promise<void>(r => {
        releaseThrowComplete = r
      })
      vi.spyOn(cm, 'completeTurn').mockImplementationOnce(async () => {
        enteredThrowComplete()
        await throwCompleteGate
        throw new Error('simulated sqlite write failure')
      })
      const staticThrowPromise = pod.send({
        content: '',
        channelType: 'slack',
        channelId: 'C_R2A_STATIC_THROW',
        sender: 'u-r2a-4',
        timestamp: new Date().toISOString(),
        messageId: 'm-r2a-static-throw',
        hostRef: 'ns/host-appr',
        admittedLinkedUserId: 'linked-user-a',
        providerIdentity: makeIdentity('slack', 'u-r2a-4', 'C_R2A_STATIC_THROW', 'W_R2A'),
        attachmentIngestErrors: [
          { filename: 'fail.pdf', code: 'file_too_large', message: 'Too large' },
        ],
      })
      await enteredThrowCompletePromise
      const reconcileThrow = pod.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: 'W_R2A',
        providerUserId: 'u-r2a-4',
        channelScope: null,
        liveLinkedUserId: null,
      })
      releaseThrowComplete()
      await reconcileThrow
      await staticThrowPromise.catch(() => undefined)
      expect(failTurnSpy).not.toHaveBeenCalled()
      failTurnSpy.mockRestore()

      // --- T-R2A-03: SQLite updateSessionState never resurrects ended sessions ---
      const nowSec = Math.floor(Date.now() / 1000)
      db.prepare(
        `INSERT INTO sessions (
          id, session_key, source, user_id, channel_type, channel_id, started_at, last_activity_at,
          turn_count, message_count, tool_call_count, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, cache_tokens_reported, state, end_reason, approval_mode, linked_user_id
        ) VALUES ('sess-ended-r2a03', 'u-r2a03:slack:C_R2A03:default', 'slack', 'u-r2a03', 'slack', 'C_R2A03', ?, ?, 1, 1, 0, 0, 0, 0, 0, 0, 'ended', 'identity_changed', 'manual', 'linked-user-a')`
      ).run(nowSec - 10, nowSec - 10)
      db.prepare(
        `INSERT INTO sessions (
          id, session_key, source, user_id, channel_type, channel_id, started_at, last_activity_at,
          turn_count, message_count, tool_call_count, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, cache_tokens_reported, state, approval_mode, linked_user_id
        ) VALUES ('sess-live-r2a03', 'u-r2a03:slack:C_R2A03:default', 'slack', 'u-r2a03', 'slack', 'C_R2A03', ?, ?, 1, 1, 0, 0, 0, 0, 0, 0, 'processing', 'manual', 'linked-user-b')`
      ).run(nowSec, nowSec)

      const dispatcher = createDispatcher(db)
      await expect(
        dispatch(
          {
            kind: 'update_session_state',
            sessionId: 'sess-ended-r2a03',
            state: 'idle',
          },
          dispatcher
        )
      ).resolves.toEqual({ ok: true })
      await dispatch(
        {
          kind: 'update_session_state',
          sessionId: 'sess-live-r2a03',
          state: 'idle',
        },
        dispatcher
      )
      expect(
        (
          db.prepare('SELECT state FROM sessions WHERE id = ?').get('sess-ended-r2a03') as {
            state: string
          }
        ).state
      ).toBe('ended')
      // Liveness witness: live session transitioned to idle
      expect(
        (
          db.prepare('SELECT state FROM sessions WHERE id = ?').get('sess-live-r2a03') as {
            state: string
          }
        ).state
      ).toBe('idle')
    } finally {
      await pod.coldCrash()
    }
  })
})
