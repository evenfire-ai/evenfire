import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  buildAttachmentFileReference,
  classifyBytes,
  resourceNameProblem,
} from '@clerum/gfs-interaction-policy'
import { AgentStateMachine } from '../agent/stateMachine'
import { config } from '../config'
import { LlmPortAdapter } from '../core/adapters/llmPortAdapter'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../core/conversation/persistence/__tests__/testHelpers'
import { SqliteColdStartLoader } from '../core/conversation/persistence/sqliteColdStartLoader'
import { LlmErrorCode } from '../core/errors'
import { type ChatMessage, ConversationState, FinishReason } from '../core/types'
import type { RetainedChannelAttachmentRow } from '../db/worker/protocol'
import {
  ChannelAttachmentStore,
  normalizeChannelFilename,
  prepareChannelAttachmentStoreAtBoot,
  validateStrictChannelImageContainer,
} from '../internalTools/channelAttachmentStore'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { JPEG_2X2_BASE64, PNG_2X2_BASE64 } from '../llm/__tests__/codexImageFixtures'
import { PromptCache } from '../llm/promptCache'
import { logger } from '../logger'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import { ResultStore } from '../resultStore'
import type { IncomingMessage, ProviderIdentity } from '../server/types'
import { SessionProcessor } from '../session'
import { resolveVisualDeliveryLimits } from '../visualInput/deliveryLimits'
import { channelAttachmentStoreDir, putTestBuffer } from './channelAttachmentTestHelpers'

// D13 store model: `readdir` is the directory read of the store
// initialization, which `fc.scheduler()` must order against concurrent puts
// and sweeps. It calls the real implementation unless a D13 `Restart` arms a
// one-shot gate on the store directory; the gate only delays the real read.
const d13FsHooks = vi.hoisted(() => ({
  readdirGate: null as null | {
    dir: string
    beforeRead: () => Promise<void>
    afterRead: () => void
  },
}))
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>()
  const realReaddir = actual.readdir as (...args: unknown[]) => Promise<unknown>
  return {
    ...actual,
    readdir: async (...args: unknown[]) => {
      const gate = d13FsHooks.readdirGate
      if (gate && String(args[0]) === gate.dir) {
        d13FsHooks.readdirGate = null
        await gate.beforeRead()
        const entries = await realReaddir(...args)
        gate.afterRead()
        return entries
      }
      return realReaddir(...args)
    },
  }
})

const HEALTHY_STATFS = async () => ({
  bsize: 4096n,
  blocks: (100n * 1024n * 1024n * 1024n) / 4096n,
  bavail: (50n * 1024n * 1024n * 1024n) / 4096n,
})

interface ModelAttachment {
  attachmentId: string
  sessionKey: string
  linkedUserId: string
  sha256: string
  expiresAt: number
  isImage: boolean
  visualValid: boolean
  deleted: boolean
}

interface ReferenceModel {
  /** Current live linked user for the provider account (`null` = revoked). */
  liveLinkedUserId: string | null
  /** Whether channel C2 is denied (403) while C1 stays authorized. */
  deniedC2: boolean
  /** Logical clock in epoch seconds. */
  clockEpoch: number
  /** Known attachments keyed by attachmentId. */
  attachments: Map<string, ModelAttachment>
  /** Pending approval currently active on C1 (if any). */
  pendingApproval: {
    requestId: string
    taskId: string
    linkedUserId: string
    sessionKey: string
  } | null
  /** Last completed messageId + linkedUserId for duplicate redelivery checks. */
  lastDelivered: {
    messageId: string
    linkedUserId: string
    response: string
  } | null
  /** Total LLM calls counted by attachment-only checks (SF6). */
  llmCallCount: number
  /** Tracked per-user secret sentinels to verify SF1 zero cross-user leakage. */
  sentinelsByUser: Map<string, string[]>
  /** Number of commands executed. */
  stepCount: number
}

interface RealSystem {
  tmpDir: string
  dbPath: string
  storeHandle: StoreHandle
  attachmentStore: ChannelAttachmentStore
  promptCache: PromptCache
  queue: MessageQueue
  lifecycle: TaskLifecycle
  pendingTaskResults: ResultStore<PendingTaskEntry>
  agent: AgentStateMachine
  sessionProcessor: SessionProcessor
  llmMock: ReturnType<typeof vi.fn>
  capturedPrompts: Array<{ linkedUserAtSend: string | null; messages: ChatMessage[] }>
  nextLlmPlan: 'reply' | 'suspend'
  liveLinkedUserRef: { current: string | null }
  scheduler: fc.Scheduler
  scheduleResolverAwait: { current: boolean }
  restartPod: () => Promise<void>
  cleanup: () => Promise<void>
}

const PROVIDER_USER = 'pbt-u1'
const CHANNEL_C1 = 'C1-pbt'
const CHANNEL_C2 = 'C2-pbt'
const WORKSPACE_W1 = 'W1-pbt'
// The session of pbtIdentity's CommunicationChannel (channels/slack-pbt).
const SESSION_KEY_C1 = `${PROVIDER_USER}:slack:${CHANNEL_C1}|cc=channels/slack-pbt:default`

function pbtIdentity(channelId = CHANNEL_C1): ProviderIdentity {
  return {
    medium: 'slack',
    providerUserId: PROVIDER_USER,
    providerWorkspaceId: WORKSPACE_W1,
    providerChannelId: channelId,
    providerChannelType: 'channel',
    providerTarget: {
      hostRef: 'ns/host-pbt',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-pbt',
    },
  }
}

async function createRealSystem(scheduler: fc.Scheduler): Promise<RealSystem> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-ch-pbt-'))
  const dbPath = path.join(tmpDir, 'state.db')
  const liveLinkedUserRef = { current: 'user-a' as string | null }
  const scheduleResolverAwait = { current: false }
  const capturedPrompts: Array<{ linkedUserAtSend: string | null; messages: ChatMessage[] }> = []

  const sys: Partial<RealSystem> = {
    tmpDir,
    dbPath,
    liveLinkedUserRef,
    scheduleResolverAwait,
    capturedPrompts,
    nextLlmPlan: 'reply',
    scheduler,
  }

  function wireRuntime(): void {
    const storeHandle = makeSqliteStore({ dbPath })
    const attachmentStore = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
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
    const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
    const agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      channelCallerContextResolver: async msg => {
        if (scheduleResolverAwait.current) {
          await scheduler.schedule(Promise.resolve())
        }
        const u = liveLinkedUserRef.current
        if (!u) return null
        return { targetUserId: u, conversationId: msg.channelId }
      },
    })
    agent.setConversationStore(storeHandle.store)
    agent.setChannelAttachmentStore(attachmentStore)
    agent.setPromptCache(promptCache)
    agent.setPendingTaskResults(pendingTaskResults)
    agent.setApprovalConfig(
      {
        defaultPolicy: 'allow_all',
        tools: { srv__pbt_gate: true },
      } as never,
      undefined,
      false
    )

    const llmMock = vi.fn(async (messages: ChatMessage[]) => {
      capturedPrompts.push({
        linkedUserAtSend: liveLinkedUserRef.current,
        messages: messages.map(m => ({ ...m })),
      })
      if (sys.nextLlmPlan === 'suspend') {
        sys.nextLlmPlan = 'reply'
        return {
          content: null,
          tool_calls: [
            { id: `tc-pbt-${randomUUID().slice(0, 6)}`, name: 'srv__pbt_gate', arguments: {} },
          ],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          finish_reason: FinishReason.ToolUse,
        }
      }
      return {
        content: `pbt-reply-for-${liveLinkedUserRef.current ?? 'none'}`,
        tool_calls: null,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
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
    agent.setMcpManager({
      getAllTools: () => [
        {
          name: 'srv__pbt_gate',
          description: 'PBT approval gated tool',
          inputSchema: { type: 'object', properties: {} },
          serverName: 'srv',
        },
      ],
      callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'pbt-gated-ok' }] })),
    } as never)

    const sessionProcessor = new SessionProcessor({
      maxConcurrent: 4,
      lifecycle,
      executor: task => agent.executeTask(task),
    })
    agent.setSessionProcessor(sessionProcessor)
    agent.setColdStartLoader(new SqliteColdStartLoader(storeHandle.store))

    sys.storeHandle = storeHandle
    sys.attachmentStore = attachmentStore
    sys.promptCache = promptCache
    sys.queue = queue
    sys.lifecycle = lifecycle
    sys.pendingTaskResults = pendingTaskResults
    sys.agent = agent
    sys.sessionProcessor = sessionProcessor
    sys.llmMock = llmMock
  }

  wireRuntime()

  sys.restartPod = async () => {
    // Abrupt pod restart: close DB without draining pending_approvals, then re-wire & bootstrap().
    await sys.storeHandle!.shutdown()
    wireRuntime()
    await sys.agent!.bootstrap()
  }

  sys.cleanup = async () => {
    try {
      // Avoid 10s grace-period wait in agent.stop() when a run ends with a
      // cold-rehydrated pending approval still open; close SQLite & temp dir cleanly.
      if (sys.agent!.getPendingApprovals().length === 0) {
        await sys.agent!.stop()
      }
    } catch {
      /* ignore */
    }
    try {
      await sys.storeHandle!.shutdown()
    } catch {
      /* ignore */
    }
    await fs.rm(tmpDir, { recursive: true, force: true })
  }

  return sys as RealSystem
}

/**
 * Verify SF1–SF10 and L1–L3 invariants at rest after every command.
 */
async function assertInvariants(m: ReferenceModel, r: RealSystem): Promise<void> {
  const db = r.storeHandle.worker.db

  // SF9: Zero orphan .partial files at rest.
  const storeDir = channelAttachmentStoreDir(r.tmpDir)
  try {
    const files = await fs.readdir(storeDir)
    expect(files.filter(f => f.endsWith('.partial'))).toHaveLength(0)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  // SF6: pending_approvals.context_snapshot NEVER contains raw PNG/JPEG base64 image parts.
  const pendingRows = db
    .prepare('SELECT request_id, context_snapshot FROM pending_approvals')
    .all() as Array<{ request_id: string; context_snapshot: string }>
  for (const row of pendingRows) {
    expect(row.context_snapshot).not.toContain(PNG_2X2_BASE64)
    expect(row.context_snapshot).not.toContain(JPEG_2X2_BASE64)
  }

  // SF1 / R71: Partial unique index guarantees at most 1 active (state != 'ended') session per session_key.
  const activeSessions = db
    .prepare(
      "SELECT id, state, linked_user_id FROM sessions WHERE session_key = ? AND state != 'ended'"
    )
    .all(SESSION_KEY_C1) as Array<{ id: string; state: string; linked_user_id: string | null }>
  expect(activeSessions.length).toBeLessThanOrEqual(1)

  // SF5 & L1: Every 'ready' row in conversation_attachments has valid NFC name and intact SHA-256 blob on PVC.
  const dbAttachments = db
    .prepare("SELECT * FROM conversation_attachments WHERE status = 'ready'")
    .all() as RetainedChannelAttachmentRow[]
  for (const row of dbAttachments) {
    const parsedRef = JSON.parse(row.file_reference_json) as { name: string }
    expect(resourceNameProblem(parsedRef.name)).toBeNull()
    const verifiedBytes = await r.attachmentStore.readVerified(row.storage_rel_path, row.sha256)
    expect(createHash('sha256').update(verifiedBytes).digest('hex')).toBe(row.sha256)
  }

  // SF10: If a pending approval is active, every attachment owned by that session_key & linkedUserId MUST still exist in SQLite & PVC.
  if (m.pendingApproval) {
    for (const att of m.attachments.values()) {
      if (
        !att.deleted &&
        att.sessionKey === m.pendingApproval.sessionKey &&
        att.linkedUserId === m.pendingApproval.linkedUserId
      ) {
        const existsInDb = db
          .prepare('SELECT 1 FROM conversation_attachments WHERE attachment_id = ?')
          .get(att.attachmentId)
        expect(existsInDb).toBeDefined()
      }
    }
  }

  // SF1: No LLM prompt sent while linked to User X ever contains any secret sentinel written by User Y != X.
  for (const entry of r.capturedPrompts) {
    if (!entry.linkedUserAtSend) continue
    const serialized = JSON.stringify(entry.messages)
    for (const [otherUser, sentinels] of m.sentinelsByUser.entries()) {
      if (otherUser === entry.linkedUserAtSend) continue
      for (const s of sentinels) {
        expect(serialized).not.toContain(s)
      }
    }
  }
}

class IngestAndAttachmentOnlyCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  constructor(
    readonly kind: 'text' | 'png' | 'motion_jpeg' | 'binary',
    readonly filename: string | null,
    readonly ttlSeconds: number
  ) {}
  check(m: ReferenceModel): boolean {
    return m.liveLinkedUserId !== null && m.pendingApproval === null
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    const linkedUser = m.liveLinkedUserId!
    const bytes =
      this.kind === 'png'
        ? Buffer.from(PNG_2X2_BASE64, 'base64')
        : this.kind === 'motion_jpeg'
          ? Buffer.concat([Buffer.from(JPEG_2X2_BASE64, 'base64'), Buffer.from('mp4-tail')])
          : this.kind === 'binary'
            ? Buffer.from([0x00, 0x01, 0xde, 0xad, 0xbe, 0xef])
            : Buffer.from(`PBT-TEXT-${linkedUser}-${m.stepCount}`)
    const declaredMediaType =
      this.kind === 'png'
        ? 'image/png'
        : this.kind === 'motion_jpeg'
          ? 'image/jpeg'
          : this.kind === 'binary'
            ? 'application/octet-stream'
            : 'text/plain'

    const put = await putTestBuffer(r.attachmentStore, { bytes, linkedUserId: linkedUser })
    const classification = classifyBytes({
      bytes,
      totalByteLength: bytes.length,
      declaredMediaType,
      filename: this.filename,
    })
    const normalizedName = normalizeChannelFilename(
      this.filename,
      classification.class,
      put.attachmentId.slice(0, 8)
    )
    const ref = buildAttachmentFileReference({
      attachmentId: put.attachmentId,
      messageId: `m-ing-${m.stepCount}`,
      name: normalizedName,
      declaredMediaType,
      byteLength: put.byteLength,
      digestHex: put.sha256,
      classification,
    })
    if (!ref.ok) throw new Error(ref.message)

    const isImage = classification.class === 'png' || classification.class === 'jpeg'
    const framing = isImage
      ? validateStrictChannelImageContainer(bytes, classification.class)
      : { width: null, height: null, visualValid: false }
    const expiresAt = m.clockEpoch + this.ttlSeconds

    await r.storeHandle.store.insertChannelAttachment!({
      attachment_id: put.attachmentId,
      session_key: SESSION_KEY_C1,
      linked_user_id: linkedUser,
      provider_event_id: `evt-${m.stepCount}`,
      provider_attachment_id: `patt-${m.stepCount}`,
      storage_rel_path: put.storageRelPath,
      sha256: put.sha256,
      byte_length: put.byteLength,
      file_reference_json: JSON.stringify(ref.value),
      width: framing.width,
      height: framing.height,
      visual_valid: framing.visualValid ? 1 : 0,
      created_at: m.clockEpoch,
      expires_at: expiresAt,
      status: 'ready',
    })

    m.attachments.set(put.attachmentId, {
      attachmentId: put.attachmentId,
      sessionKey: SESSION_KEY_C1,
      linkedUserId: linkedUser,
      sha256: put.sha256,
      expiresAt,
      isImage,
      visualValid: framing.visualValid,
      deleted: false,
    })

    // Attachment-only turn -> L2 & SF6: 0 LLM calls, deterministic reply naming normalized file!
    const llmBefore = r.llmMock.mock.calls.length
    const handler = new IncomingMessageHandler(
      {
        content: '',
        channelType: 'slack',
        channelId: CHANNEL_C1,
        sender: PROVIDER_USER,
        timestamp: new Date().toISOString(),
        messageId: `m-ao-${m.stepCount}`,
        hostRef: 'ns/host-pbt',
        admittedLinkedUserId: linkedUser,
        providerIdentity: pbtIdentity(CHANNEL_C1),
        channelAttachmentIds: [put.attachmentId],
      },
      {
        messageQueue: r.queue,
        agent: r.agent,
        pendingTaskResults: r.pendingTaskResults,
        getModel: () => 'gpt-4o',
        sanitizeAttachments: a => a,
        sessionProcessor: r.sessionProcessor,
        taskLifecycle: r.lifecycle,
      }
    )
    const res = await handler.execute()
    expect(res.success).toBe(true)
    expect(r.llmMock.mock.calls.length).toBe(llmBefore)
    expect(res.response).toContain(normalizedName)
    await assertInvariants(m, r)
  }
  toString(): string {
    return `IngestAndAttachmentOnly(${this.kind}, ${String(this.filename)}, ttl=${this.ttlSeconds})`
  }
}

class FollowUpTextTurnCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  constructor(readonly suspendForApproval: boolean) {}
  check(m: ReferenceModel): boolean {
    return m.pendingApproval === null
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    const currentLinked = m.liveLinkedUserId
    const sentinel = currentLinked ? `SENTINEL_${currentLinked}_${m.stepCount}` : 'REVOKED_PROMPT'
    const messageId = `m-txt-${m.stepCount}`
    r.nextLlmPlan = this.suspendForApproval && currentLinked !== null ? 'suspend' : 'reply'

    const llmBefore = r.llmMock.mock.calls.length
    const handler = new IncomingMessageHandler(
      {
        content: `Turn ${m.stepCount} ${sentinel}`,
        channelType: 'slack',
        channelId: CHANNEL_C1,
        sender: PROVIDER_USER,
        timestamp: new Date().toISOString(),
        messageId,
        hostRef: 'ns/host-pbt',
        ...(currentLinked ? { admittedLinkedUserId: currentLinked } : {}),
        providerIdentity: pbtIdentity(CHANNEL_C1),
      },
      {
        messageQueue: r.queue,
        agent: r.agent,
        pendingTaskResults: r.pendingTaskResults,
        getModel: () => 'gpt-4o',
        sanitizeAttachments: a => a,
        sessionProcessor: r.sessionProcessor,
        taskLifecycle: r.lifecycle,
      }
    )
    const res = await handler.execute()

    if (currentLinked === null) {
      // SF3 / R76: revoked sender MUST make 0 LLM calls!
      expect(r.llmMock.mock.calls.length).toBe(llmBefore)
    } else if (this.suspendForApproval) {
      expect(res.success).toBe(true)
      expect(res.status).toBe('waiting_approval')
      const list = m.sentinelsByUser.get(currentLinked) ?? []
      list.push(sentinel)
      m.sentinelsByUser.set(currentLinked, list)
      m.pendingApproval = {
        requestId: res.approval!.requestId,
        taskId: res.approval!.taskId,
        linkedUserId: currentLinked,
        sessionKey: SESSION_KEY_C1,
      }
    } else {
      expect(res.success).toBe(true)
      const list = m.sentinelsByUser.get(currentLinked) ?? []
      list.push(sentinel)
      m.sentinelsByUser.set(currentLinked, list)
      m.lastDelivered = {
        messageId,
        linkedUserId: currentLinked,
        response: res.response ?? '',
      }
    }
    await assertInvariants(m, r)
  }
  toString(): string {
    return `FollowUpTextTurn(suspend=${this.suspendForApproval})`
  }
}

class DuplicateRedeliveryCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  check(m: ReferenceModel): boolean {
    return m.lastDelivered !== null && m.pendingApproval === null && m.liveLinkedUserId !== null
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    const prev = m.lastDelivered!
    const live = m.liveLinkedUserId!
    const llmBefore = r.llmMock.mock.calls.length
    const handler = new IncomingMessageHandler(
      {
        content: 'Redelivered message',
        channelType: 'slack',
        channelId: CHANNEL_C1,
        sender: PROVIDER_USER,
        timestamp: new Date().toISOString(),
        messageId: prev.messageId,
        hostRef: 'ns/host-pbt',
        admittedLinkedUserId: live,
        providerIdentity: pbtIdentity(CHANNEL_C1),
      },
      {
        messageQueue: r.queue,
        agent: r.agent,
        pendingTaskResults: r.pendingTaskResults,
        getModel: () => 'gpt-4o',
        sanitizeAttachments: a => a,
        sessionProcessor: r.sessionProcessor,
        taskLifecycle: r.lifecycle,
      }
    )
    const res = await handler.execute()
    if (live === prev.linkedUserId) {
      // Same user redelivery deduplicates cleanly (0 new LLM calls)
      expect(res.success).toBe(true)
      expect(r.llmMock.mock.calls.length).toBe(llmBefore)
    } else {
      // SF1 / R82: Different linkedUserId NEVER replays previous user's response!
      expect(res.success).toBe(true)
      expect(res.response).toBe(`pbt-reply-for-${live}`)
      expect(r.llmMock.mock.calls.length).toBe(llmBefore + 1)
    }
    await assertInvariants(m, r)
  }
  toString(): string {
    return 'DuplicateRedelivery'
  }
}

class UnlinkRelinkOrRevokeCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  constructor(
    readonly nextUser: 'user-a' | 'user-b' | null,
    readonly proactiveReconcile: boolean
  ) {}
  check(): boolean {
    return true
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    const prevPending = m.pendingApproval
    m.liveLinkedUserId = this.nextUser
    r.liveLinkedUserRef.current = this.nextUser

    if (this.proactiveReconcile) {
      await r.agent.reconcileChannelIdentity({
        medium: 'slack',
        workspaceOrTargetKey: WORKSPACE_W1,
        providerUserId: PROVIDER_USER,
        providerDirectoryUserId: null,
        channelScope: null,
        liveLinkedUserId: this.nextUser,
      })
      if (prevPending && (this.nextUser === null || prevPending.linkedUserId !== this.nextUser)) {
        m.pendingApproval = null
      }
      if (m.lastDelivered && m.lastDelivered.linkedUserId !== this.nextUser) {
        m.lastDelivered = null
      }
    }
    await assertInvariants(m, r)
  }
  toString(): string {
    return `UnlinkRelinkOrRevoke(next=${String(this.nextUser)}, reconcile=${this.proactiveReconcile})`
  }
}

class DeniedChannel403ReconcileCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  check(): boolean {
    return true
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    // S80: 403 on C2 scopes strictly to C2 and NEVER cancels C1's pending approval!
    await r.agent.reconcileChannelIdentity({
      medium: 'slack',
      workspaceOrTargetKey: WORKSPACE_W1,
      providerUserId: PROVIDER_USER,
      providerDirectoryUserId: null,
      channelScope: CHANNEL_C2,
      liveLinkedUserId: null,
    })
    if (m.pendingApproval) {
      expect(r.agent.getPendingApprovals().map(a => a.requestId)).toContain(
        m.pendingApproval.requestId
      )
    }
    await assertInvariants(m, r)
  }
  toString(): string {
    return 'DeniedChannel403Reconcile(C2)'
  }
}

class ResolvePendingApprovalCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  constructor(readonly action: 'approve' | 'deny' | 'cancel') {}
  check(m: ReferenceModel): boolean {
    return m.pendingApproval !== null
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    const pa = m.pendingApproval!
    if (this.action === 'cancel') {
      r.lifecycle.transition(pa.taskId, 'cancelled', 'user_requested')
      m.pendingApproval = null
      await assertInvariants(m, r)
      return
    }

    const res =
      this.action === 'approve'
        ? await r.agent.handleApproval(PROVIDER_USER, pa.requestId, false, 'slack', CHANNEL_C1)
        : await r.agent.handleDenial(PROVIDER_USER, pa.requestId, 'slack', CHANNEL_C1)

    // As on dev, a decision runs no live identity check: it succeeds whatever
    // the live identity is. A changed identity is retired by the channel
    // reconcile, not at decide time.
    expect(res.success).toBe(true)
    if (this.action === 'approve') {
      await vi.waitFor(() => {
        expect(r.agent.getPendingApprovals()).toHaveLength(0)
        const conv = r.agent.getConversationManager().getSessionByKey(SESSION_KEY_C1)
        expect(conv?.state).toBe(ConversationState.Idle)
      })
    }
    m.pendingApproval = null
    await assertInvariants(m, r)
  }
  toString(): string {
    return `ResolvePendingApproval(${this.action})`
  }
}

class ColdPodRestartCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  check(): boolean {
    return true
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    await r.restartPod()
    m.lastDelivered = null // RAM TaskLifecycle cleared across pod restart
    if (m.pendingApproval) {
      expect(r.agent.getPendingApprovals().map(a => a.requestId)).toEqual([
        m.pendingApproval.requestId,
      ])
    } else {
      expect(r.agent.getPendingApprovals()).toHaveLength(0)
    }
    await assertInvariants(m, r)
  }
  toString(): string {
    return 'ColdPodRestart'
  }
}

class AdvanceClockAndSweepTtlCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  constructor(readonly deltaSeconds: number) {}
  check(): boolean {
    return true
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    m.clockEpoch += this.deltaSeconds
    await r.attachmentStore.sweepExpired(
      {
        sweepExpiredChannelAttachments: (now, limit) =>
          r.storeHandle.store.sweepExpiredChannelAttachments!(now, limit),
      },
      { nowEpoch: m.clockEpoch }
    )
    // Mark swept attachments deleted in model only when NOT pinned by pendingApproval
    for (const att of m.attachments.values()) {
      if (att.deleted) continue
      const pinned = m.pendingApproval !== null && att.sessionKey === m.pendingApproval.sessionKey
      if (!pinned && att.expiresAt < m.clockEpoch) {
        att.deleted = true
      }
    }
    await assertInvariants(m, r)
  }
  toString(): string {
    return `AdvanceClockAndSweepTtl(+${this.deltaSeconds}s)`
  }
}

class VisionFailoverDemotionCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  constructor(readonly target: 'non_vision' | 'codex_oversized') {}
  check(): boolean {
    return true
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    const sendSpy = vi.fn(async (_msgs: ChatMessage[]) => ({
      content: 'demoted-ok',
      tool_calls: null,
      usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
      finish_reason: FinishReason.Stop,
    }))
    const provider = {
      getProviderType: () =>
        this.target === 'non_vision' ? ('openai' as const) : ('codex-subscription' as const),
      getVisualDeliveryLimits: () =>
        this.target === 'non_vision' ? null : resolveVisualDeliveryLimits('codex-subscription'),
      completeSingleTurnWithTools: sendSpy,
      completeSingleTurn: vi.fn(),
      classifyError: vi.fn(() => ({
        code: LlmErrorCode.ApiCallFailed,
        retryable: false,
        message: 'err',
      })),
    }
    const adapter = new LlmPortAdapter(
      provider as never,
      this.target === 'non_vision' ? 'text-only' : 'codex-vision',
      provider.getProviderType(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({
        capability: {
          state: this.target === 'non_vision' ? 'unsupported' : 'supported',
          evidence: {
            source: 'curated',
            reference: 'https://unit.invalid',
            checkedAt: '2026-10-02T00:00:00Z',
          },
        },
      })
    )

    const msg: ChatMessage = {
      role: 'user',
      content: 'Analyze image',
      imageOrigin: 'channel_retained',
      contentParts: [
        { type: 'text', text: 'Analyze image' },
        {
          type: 'image',
          mimeType: 'image/jpeg',
          data: JPEG_2X2_BASE64,
          width: this.target === 'codex_oversized' ? 4032 : 2,
          height: this.target === 'codex_oversized' ? 3024 : 2,
          filename: 'photo.jpg',
          visualValid: true,
          source: { kind: 'attachment', attachmentId: 'pbt-img', messageId: 'pbt-m' },
        },
      ],
    }

    // L4: channel_retained image demotes cleanly without throwing LlmError/VisualInputError!
    const out = await adapter.completeWithTools({ messages: [msg], tools: [] })
    expect(out.content).toBe('demoted-ok')
    const sent = sendSpy.mock.calls[0]![0]!
    expect(sent[0]!.contentParts).toBeUndefined()
    expect(sent[0]!.content).toContain('photo.jpg')
    await assertInvariants(m, r)
  }
  toString(): string {
    return `VisionFailoverDemotion(${this.target})`
  }
}

class QueuedUserATaskAfterRelinkCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  check(m: ReferenceModel): boolean {
    return m.pendingApproval !== null && m.pendingApproval.linkedUserId === 'user-a'
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    const queuedSentinel = `QUEUED_USERA_SECRET_${m.stepCount}`
    // Enqueue a User A task while User A's approval is suspended, then relink to User B + reconcile!
    const queuedHandler = new IncomingMessageHandler(
      {
        content: queuedSentinel,
        channelType: 'slack',
        channelId: CHANNEL_C1,
        sender: PROVIDER_USER,
        timestamp: new Date().toISOString(),
        messageId: `m-queued-${m.stepCount}`,
        hostRef: 'ns/host-pbt',
        admittedLinkedUserId: 'user-a',
        providerIdentity: pbtIdentity(CHANNEL_C1),
      },
      {
        messageQueue: r.queue,
        agent: r.agent,
        pendingTaskResults: r.pendingTaskResults,
        getModel: () => 'gpt-4o',
        sanitizeAttachments: a => a,
        sessionProcessor: r.sessionProcessor,
        taskLifecycle: r.lifecycle,
      }
    )
    const queuedPromise = queuedHandler.execute()

    m.liveLinkedUserId = 'user-b'
    r.liveLinkedUserRef.current = 'user-b'
    await r.agent.reconcileChannelIdentity({
      medium: 'slack',
      workspaceOrTargetKey: WORKSPACE_W1,
      providerUserId: PROVIDER_USER,
      providerDirectoryUserId: null,
      channelScope: null,
      liveLinkedUserId: 'user-b',
    })
    m.pendingApproval = null
    m.lastDelivered = null

    const queuedRes = await queuedPromise
    expect(queuedRes.success).toBe(false)
    const leakedCount = (
      r.storeHandle.worker.db
        .prepare('SELECT count(*) AS cnt FROM messages WHERE content LIKE ?')
        .get(`%${queuedSentinel}%`) as { cnt: number }
    ).cnt
    expect(leakedCount).toBe(0)
    await assertInvariants(m, r)
  }
  toString(): string {
    return 'QueuedUserATaskAfterRelink'
  }
}

class ConcurrentApprovalRaceCmd implements fc.AsyncCommand<ReferenceModel, RealSystem> {
  constructor(readonly rival: 'double_click' | 'cancel' | 'reconcile_relink') {}
  check(m: ReferenceModel): boolean {
    return m.pendingApproval !== null
  }
  async run(m: ReferenceModel, r: RealSystem): Promise<void> {
    m.stepCount++
    const pa = m.pendingApproval!
    r.scheduleResolverAwait.current = true
    try {
      let decision1!: Awaited<ReturnType<AgentStateMachine['handleApproval']>>
      let decision2: Awaited<ReturnType<AgentStateMachine['handleApproval']>> | undefined

      const p1 = r.agent
        .handleApproval(PROVIDER_USER, pa.requestId, false, 'slack', CHANNEL_C1)
        .then(res => {
          decision1 = res
        })

      const p2 = r.scheduler.schedule(Promise.resolve()).then(async () => {
        if (this.rival === 'double_click') {
          decision2 = await r.agent.handleApproval(
            PROVIDER_USER,
            pa.requestId,
            false,
            'slack',
            CHANNEL_C1
          )
        } else if (this.rival === 'cancel') {
          r.lifecycle.transition(pa.taskId, 'cancelled', 'user_requested')
        } else {
          const nextUser = pa.linkedUserId === 'user-a' ? 'user-b' : 'user-a'
          m.liveLinkedUserId = nextUser
          r.liveLinkedUserRef.current = nextUser
          await r.agent.reconcileChannelIdentity({
            medium: 'slack',
            workspaceOrTargetKey: WORKSPACE_W1,
            providerUserId: PROVIDER_USER,
            providerDirectoryUserId: null,
            channelScope: null,
            liveLinkedUserId: nextUser,
          })
          m.lastDelivered = null
        }
      })

      await r.scheduler.waitAll()
      await Promise.all([p1, p2])

      if (this.rival === 'double_click' && decision2) {
        // At most one of two concurrent clicks can succeed; the other returns { success: false } (no pending approval, or the task is no longer awaiting approval).
        expect(decision1.success && decision2.success).toBe(false)
      }
      if (this.rival === 'cancel' || this.rival === 'reconcile_relink') {
        // No stale approval may remain pending after race settles.
        await vi.waitFor(() => {
          expect(r.agent.getPendingApprovals()).toHaveLength(0)
        })
      }
      if (decision1.success) {
        await vi.waitFor(() => {
          const conv = r.agent.getConversationManager().getSessionByKey(SESSION_KEY_C1)
          expect(!conv || conv.state === ConversationState.Idle).toBe(true)
        })
      }
      m.pendingApproval = null
    } finally {
      r.scheduleResolverAwait.current = false
    }
    await assertInvariants(m, r)
  }
  toString(): string {
    return `ConcurrentApprovalRace(${this.rival})`
  }
}

describe('Stateful fast-check PBT — Channel attachments, identity isolation, approval resume & TTL (SF1-SF10, L1-L3)', () => {
  const origEnableApproval = config.enableApproval

  beforeEach(() => {
    config.enableApproval = true
  })

  afterEach(() => {
    config.enableApproval = origEnableApproval
  })

  it(
    'preserves SF1-SF10 and L1-L3 across arbitrary concurrent command schedules on real SQLite & ChannelAttachmentStore',
    { timeout: 30_000 },
    async () => {
      const commandArb = fc.commands(
        [
          fc
            .record({
              kind: fc.constantFrom<'text' | 'png' | 'motion_jpeg' | 'binary'>(
                'text',
                'png',
                'motion_jpeg',
                'binary'
              ),
              filename: fc.constantFrom<string | null>(
                null,
                'report.txt',
                'Q1/2026\x00bad.pdf',
                '..',
                'photo.png'
              ),
              ttlSeconds: fc.constantFrom(60, 3600),
            })
            .map(x => new IngestAndAttachmentOnlyCmd(x.kind, x.filename, x.ttlSeconds)),
          fc.boolean().map(suspend => new FollowUpTextTurnCmd(suspend)),
          fc.constant(new DuplicateRedeliveryCmd()),
          fc
            .record({
              nextUser: fc.constantFrom<'user-a' | 'user-b' | null>('user-a', 'user-b', null),
              reconcile: fc.boolean(),
            })
            .map(x => new UnlinkRelinkOrRevokeCmd(x.nextUser, x.reconcile)),
          fc.constant(new DeniedChannel403ReconcileCmd()),
          fc
            .constantFrom<'approve' | 'deny' | 'cancel'>('approve', 'deny', 'cancel')
            .map(action => new ResolvePendingApprovalCmd(action)),
          fc.constant(new ColdPodRestartCmd()),
          fc.constantFrom(30, 120, 7200).map(delta => new AdvanceClockAndSweepTtlCmd(delta)),
          fc
            .constantFrom<'non_vision' | 'codex_oversized'>('non_vision', 'codex_oversized')
            .map(target => new VisionFailoverDemotionCmd(target)),
          fc.constant(new QueuedUserATaskAfterRelinkCmd()),
          fc
            .constantFrom<
              'double_click' | 'cancel' | 'reconcile_relink'
            >('double_click', 'cancel', 'reconcile_relink')
            .map(rival => new ConcurrentApprovalRaceCmd(rival)),
        ],
        { maxCommands: 10 }
      )

      await fc.assert(
        fc.asyncProperty(fc.scheduler(), commandArb, async (scheduler, cmds) => {
          const real = await createRealSystem(scheduler)
          const model: ReferenceModel = {
            liveLinkedUserId: 'user-a',
            deniedC2: false,
            clockEpoch: Math.floor(Date.now() / 1000),
            attachments: new Map(),
            pendingApproval: null,
            lastDelivered: null,
            llmCallCount: 0,
            sentinelsByUser: new Map(),
            stepCount: 0,
          }
          try {
            await fc.asyncModelRun(() => ({ model, real }), cmds)
            await assertInvariants(model, real)
          } finally {
            await real.cleanup()
          }
        }),
        { numRuns: 30, seed: 20261640 }
      )
    }
  )
})

// ---------------------------------------------------------------------------
// D13 store model (X700-X702, X704; S700, S701, S702, S704, S705, S707).
//
// A real `ChannelAttachmentStore` on a `mkdtemp` root and the real SQLite
// conversation store (its `listChannelAttachmentInventory` op). The only mock
// is the clock (the store's `now` option); the `readdir` gate above and the
// inventory wrapper only delay real reads so `fc.scheduler()` decides where
// puts and sweeps issued during initialization land: before the inventory
// read resolves, between the inventory and the directory read, or after the
// directory read.
//
// Quotas are sized so ordinary puts never reach them: the model's per-user
// total stays below D13_USER_QUOTA and its host total below
// D13_HOST_QUOTA - D13_USER_QUOTA, so every concurrent put must succeed. The
// totals are read at rest through boundary puts: the host check runs before
// the user check (`putStream`), so the refusal message says which total was
// exceeded.
// ---------------------------------------------------------------------------

const D13_USER_QUOTA = 10_000
const D13_HOST_QUOTA = 20_000
const D13_MAX_PUT_BYTES = 200
const D13_USERS = ['d13-user-1', 'd13-user-2'] as const
const D13_HOST_PROBE_USER = 'd13-host-probe'
const D13_SESSION_KEY = 'd13-session'
const D13_CLOCK_START_MS = 1_800_000_000_000
/** Real time given to the I/O of a task the scheduler just released. */
const D13_SETTLE_MS = 3
const D13_WAIT_DEADLINE_MS = 10_000

type D13User = (typeof D13_USERS)[number]
type D13Land = 'start' | 'inventory' | 'directory'
type D13RestartOp =
  | { kind: 'put'; user: D13User; bytes: number; ttlSec: number; landAfter: D13Land }
  | { kind: 'sweep'; landAfter: D13Land }
type D13CrashPhase =
  | { phase: 'put-before-insert'; user: D13User; bytes: number }
  | { phase: 'stray-bin'; bytes: number }
  | { phase: 'blob-unlinked'; pick: number }

interface D13Model {
  /** Attachment rows by blob name. */
  rows: Map<string, { user: string; bytes: number; expiresAt: number }>
  /** `.bin` files on disk. */
  files: Set<string>
  /**
   * What the live process counts (S700): the rows whose blob was present at
   * its initialization, plus its commits, minus its removals. A Restart resets
   * it to rows ∩ files.
   */
  counted: Map<string, { user: string; bytes: number }>
  /** Blobs counted by the current process's initialization (S705 witness). */
  seeded: Set<string>
}

interface D13World {
  root: string
  dbPath: string
  storeDir: string
  scheduler: fc.Scheduler
  clock: { ms: number }
  sqlite: StoreHandle | null
  store: ChannelAttachmentStore | null
  /** True from the boot helper's call until the store logs its init summary. */
  initPending: boolean
  /** S707 violations: a reservation or a sweep DB transaction while initialization was pending. */
  pendingViolations: string[]
  /** Blobs returned by every DB sweep of the current process, in order. */
  sweptBlobs: string[]
}

const d13Witnesses = {
  runs: 0,
  commands: 0,
  restarts: 0,
  putsIssuedWhileInitPending: 0,
  sweepsIssuedWhileInitPending: 0,
  opsIssuedBeforeInventory: 0,
  opsIssuedBetweenReads: 0,
  opsIssuedAfterDirectoryRead: 0,
  orphanBlobsRemovedAtRestart: 0,
  rowsWithoutBlobAtRestart: 0,
  seededBlobsRemoved: 0,
  sweptRows: 0,
  userQuotaRefusals: 0,
  hostQuotaRefusals: 0,
}

/** The world whose store is live; the logger spy reports its init summary to it. */
let d13CurrentWorld: D13World | null = null

const d13Delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function d13WaitUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + D13_WAIT_DEADLINE_MS
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`D13 model: timed out waiting for ${what}`)
    await d13Delay(1)
  }
}

function d13Live(w: D13World): { sqlite: StoreHandle; store: ChannelAttachmentStore } {
  if (!w.sqlite || !w.store) throw new Error('D13 model: no live process')
  return { sqlite: w.sqlite, store: w.store }
}

function d13NewStore(w: D13World): ChannelAttachmentStore {
  return new ChannelAttachmentStore({
    hostWorkspaceRoot: w.root,
    sessionStoreMode: 'sqlite',
    maxFileBytes: D13_HOST_QUOTA + 1,
    hostQuotaBytes: D13_HOST_QUOTA,
    userQuotaBytes: D13_USER_QUOTA,
    // `statfs` runs right before the quota check and the reservation.
    statfsFn: async () => {
      if (w.initPending) w.pendingViolations.push('reservation (statfs) before init resolved')
      return HEALTHY_STATFS()
    },
    now: () => w.clock.ms,
  })
}

function d13Sweeper(w: D13World, sqlite: StoreHandle) {
  return {
    sweepExpiredChannelAttachments: async (nowEpoch?: number, limit?: number) => {
      if (w.initPending) w.pendingViolations.push('sweep DB transaction before init resolved')
      const refs = await sqlite.store.sweepExpiredChannelAttachments(nowEpoch, limit)
      w.sweptBlobs.push(...refs.map(ref => ref.storage_rel_path))
      return refs
    },
  }
}

/** Ingest order: store the blob, then insert its row. */
async function d13PutAndInsert(
  w: D13World,
  sqlite: StoreHandle,
  store: ChannelAttachmentStore,
  user: string,
  bytes: number,
  ttlSec: number
): Promise<{ blob: string; expiresAt: number }> {
  const put = await putTestBuffer(store, { bytes: Buffer.alloc(bytes, 0x44), linkedUserId: user })
  const nowEpoch = w.clock.ms / 1000
  const expiresAt = nowEpoch + ttlSec
  await sqlite.store.insertChannelAttachment({
    attachment_id: put.attachmentId,
    session_key: D13_SESSION_KEY,
    linked_user_id: user,
    provider_event_id: `d13-evt-${put.attachmentId}`,
    provider_attachment_id: 'd13-file',
    storage_rel_path: put.storageRelPath,
    sha256: put.sha256,
    byte_length: put.byteLength,
    file_reference_json: '{}',
    width: null,
    height: null,
    visual_valid: 0,
    created_at: nowEpoch,
    expires_at: expiresAt,
    status: 'ready',
  })
  return { blob: put.storageRelPath, expiresAt }
}

function d13Sum(m: D13Model, user?: string): number {
  let total = 0
  for (const entry of m.counted.values()) {
    if (user === undefined || entry.user === user) total += entry.bytes
  }
  return total
}

/** One boundary put; a stored probe blob is removed again so the totals are unchanged. */
async function d13Probe(
  store: ChannelAttachmentStore,
  storeDir: string,
  user: string,
  bytes: number
): Promise<'ok' | 'host' | 'user'> {
  let stored: string
  try {
    stored = (await putTestBuffer(store, { bytes: Buffer.alloc(bytes, 0x50), linkedUserId: user }))
      .storageRelPath
  } catch (err) {
    const e = err as { code?: string; message?: string }
    if (e.code === 'quota_exceeded' && e.message?.startsWith('Host ')) {
      d13Witnesses.hostQuotaRefusals += 1
      return 'host'
    }
    if (e.code === 'quota_exceeded' && e.message?.startsWith('User ')) {
      d13Witnesses.userQuotaRefusals += 1
      return 'user'
    }
    throw err
  }
  await store.removeBlob(stored)
  await expect(fs.lstat(path.join(storeDir, stored))).rejects.toMatchObject({ code: 'ENOENT' })
  return 'ok'
}

/** At rest (scheduler drained, no stream open): S700, S701, S702, S704, S705, S707. */
async function d13CheckAtRest(m: D13Model, w: D13World): Promise<void> {
  const { sqlite, store } = d13Live(w)
  expect(w.initPending).toBe(false)
  expect(w.scheduler.count()).toBe(0)
  // S707: no reservation and no sweep DB transaction while initialization was pending.
  expect(w.pendingViolations).toEqual([])

  // Disk: exactly the model's `.bin` files, and no `.partial` (S704 after a Restart).
  const entries = await fs.readdir(w.storeDir)
  expect(entries.filter(e => e.endsWith('.partial'))).toEqual([])
  expect(entries.filter(e => e.endsWith('.bin')).sort()).toEqual([...m.files].sort())

  // DB: exactly the model's rows.
  const dbRows = sqlite.worker.db
    .prepare(
      'SELECT storage_rel_path, linked_user_id, byte_length, expires_at FROM conversation_attachments'
    )
    .all() as Array<{
    storage_rel_path: string
    linked_user_id: string
    byte_length: number
    expires_at: number
  }>
  expect(
    dbRows
      .map(r => ({
        blob: r.storage_rel_path,
        user: r.linked_user_id,
        bytes: r.byte_length,
        expiresAt: r.expires_at,
      }))
      .sort((a, b) => a.blob.localeCompare(b.blob))
  ).toEqual(
    [...m.rows.entries()]
      .map(([blob, row]) => ({ blob, ...row }))
      .sort((a, b) => a.blob.localeCompare(b.blob))
  )

  // Sizing precondition: ordinary puts stay far from both quotas.
  const hostRemaining = D13_HOST_QUOTA - d13Sum(m)
  expect(hostRemaining).toBeGreaterThan(D13_USER_QUOTA)

  // S702: the host total equals the model's sum. The probe user holds nothing, so one byte
  // more is refused by the host check and an exact fit passes it and fails the user check.
  expect(await d13Probe(store, w.storeDir, D13_HOST_PROBE_USER, hostRemaining + 1)).toBe('host')
  expect(await d13Probe(store, w.storeDir, D13_HOST_PROBE_USER, hostRemaining)).toBe('user')

  // S700 / S701 / S705: each user's total equals the model's sum: an exact fit is stored
  // (and removed), one byte more is refused by the user check.
  for (const user of D13_USERS) {
    const userRemaining = D13_USER_QUOTA - d13Sum(m, user)
    expect(userRemaining).toBeGreaterThan(0)
    expect(await d13Probe(store, w.storeDir, user, userRemaining + 1)).toBe('user')
    expect(await d13Probe(store, w.storeDir, user, userRemaining)).toBe('ok')
  }
}

function d13ForgetBlob(m: D13Model, blob: string): void {
  if (m.seeded.has(blob) && m.counted.has(blob)) d13Witnesses.seededBlobsRemoved += 1
  m.rows.delete(blob)
  m.files.delete(blob)
  m.counted.delete(blob)
  m.seeded.delete(blob)
}

function d13RecordPut(m: D13Model, user: string, bytes: number, blob: string, expiresAt: number) {
  m.rows.set(blob, { user, bytes, expiresAt })
  m.files.add(blob)
  m.counted.set(blob, { user, bytes })
}

/**
 * Restart: a new process (new SQLite handle and store on the same DB and
 * root) runs the boot helper (`initialize`, then the partial cleanup). The
 * puts and sweeps of `ops` are issued while initialization is pending, each
 * released by the scheduler once its landing point is reached.
 */
async function d13Restart(m: D13Model, w: D13World, ops: readonly D13RestartOp[]): Promise<void> {
  if (w.sqlite) {
    await w.sqlite.shutdown()
    w.sqlite.worker.db.close()
  }
  const sqlite = makeSqliteStore({ dbPath: w.dbPath })
  const store = d13NewStore(w)
  w.sqlite = sqlite
  w.store = store
  w.sweptBlobs = []
  const s = w.scheduler
  const phase = {
    inventoryCalled: false,
    inventoryReleased: false,
    readdirCalled: false,
    readdirReleased: false,
    readdirDone: false,
  }
  type Outcome = {
    op: D13RestartOp
    ok: boolean
    error?: unknown
    blob?: string
    expiresAt?: number
  }
  const issued: Array<Promise<Outcome>> = []
  const sweeper = d13Sweeper(w, sqlite)

  const issue = (op: D13RestartOp) => {
    if (w.initPending) {
      if (op.kind === 'put') d13Witnesses.putsIssuedWhileInitPending += 1
      else d13Witnesses.sweepsIssuedWhileInitPending += 1
    }
    if (!phase.inventoryReleased) d13Witnesses.opsIssuedBeforeInventory += 1
    else if (!phase.readdirDone) d13Witnesses.opsIssuedBetweenReads += 1
    else d13Witnesses.opsIssuedAfterDirectoryRead += 1
    const run: Promise<{ blob?: string; expiresAt?: number }> =
      op.kind === 'put'
        ? d13PutAndInsert(w, sqlite, store, op.user, op.bytes, op.ttlSec)
        : store.sweepExpired(sweeper).then(() => ({}))
    issued.push(
      run.then(
        value => ({ op, ok: true, ...value }),
        error => ({ op, ok: false, error })
      )
    )
  }
  const scheduleIssue = (op: D13RestartOp) => {
    const label = op.kind === 'put' ? `issue put ${op.user} ${op.bytes}` : 'issue sweep'
    void s.schedule(Promise.resolve(label), label).then(() => issue(op))
  }

  d13FsHooks.readdirGate = {
    dir: w.storeDir,
    beforeRead: async () => {
      phase.readdirCalled = true
      await s.schedule(Promise.resolve('directory read'), 'directory read')
      phase.readdirReleased = true
    },
    afterRead: () => {
      phase.readdirDone = true
      for (const op of ops) if (op.landAfter === 'directory') scheduleIssue(op)
    },
  }
  const inventory = {
    listChannelAttachmentInventory: async () => {
      const read = sqlite.store.listChannelAttachmentInventory()
      phase.inventoryCalled = true
      const rows = await s.schedule(read, 'inventory read')
      phase.inventoryReleased = true
      for (const op of ops) if (op.landAfter === 'inventory') scheduleIssue(op)
      return rows
    },
  }

  const filesBefore = new Set(m.files)
  w.initPending = true
  let bootSettled = false
  const boot = prepareChannelAttachmentStoreAtBoot(store, inventory).finally(() => {
    bootSettled = true
  })
  for (const op of ops) if (op.landAfter === 'start') scheduleIssue(op)

  // Release scheduled tasks one at a time. Before each release, wait for the
  // task the initialization is about to schedule, so the scheduler chooses
  // among a stable set; after it, give the released task's real I/O time to
  // run (a put that skipped the initialization gate reaches `statfs` here).
  const deadline = Date.now() + D13_WAIT_DEADLINE_MS
  while (true) {
    if (Date.now() > deadline) {
      throw new Error(`D13 model: restart did not drain (${JSON.stringify(phase)})`)
    }
    if (!phase.inventoryCalled) await d13WaitUntil(() => phase.inventoryCalled, 'inventory read')
    if (phase.inventoryReleased && !phase.readdirCalled) {
      await d13WaitUntil(() => phase.readdirCalled, 'directory read')
    }
    if (phase.readdirReleased && !phase.readdirDone) {
      await d13WaitUntil(() => phase.readdirDone, 'directory read result')
    }
    if (s.count() > 0) {
      await s.waitNext(1)
      await d13Delay(D13_SETTLE_MS)
      continue
    }
    if (bootSettled && issued.length === ops.length) {
      await Promise.all(issued)
      if (s.count() === 0) break
      continue
    }
    await d13Delay(1)
  }
  await boot
  d13FsHooks.readdirGate = null
  expect(phase.readdirDone).toBe(true)
  const outcomes = await Promise.all(issued)

  // Initialization (X700 / X701): rows ∩ files are counted, every other `.bin` is gone.
  d13Witnesses.restarts += 1
  for (const blob of filesBefore) {
    if (!m.rows.has(blob)) {
      d13Witnesses.orphanBlobsRemovedAtRestart += 1
      m.files.delete(blob)
    }
  }
  for (const blob of m.rows.keys()) {
    if (!filesBefore.has(blob)) d13Witnesses.rowsWithoutBlobAtRestart += 1
  }
  m.counted = new Map()
  m.seeded = new Set()
  for (const [blob, row] of m.rows) {
    if (m.files.has(blob)) {
      m.counted.set(blob, { user: row.user, bytes: row.bytes })
      m.seeded.add(blob)
    }
  }

  // Concurrent sweeps remove every row expired before this restart (new rows expire later).
  const nowEpoch = w.clock.ms / 1000
  if (ops.some(op => op.kind === 'sweep')) {
    const expired = [...m.rows.entries()]
      .filter(([, row]) => row.expiresAt < nowEpoch)
      .map(([blob]) => blob)
    expect([...w.sweptBlobs].sort()).toEqual([...expired].sort())
    d13Witnesses.sweptRows += expired.length
    for (const blob of expired) d13ForgetBlob(m, blob)
  } else {
    expect(w.sweptBlobs).toEqual([])
  }

  // Concurrent puts are far from every quota, so each one is stored.
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      const reason = outcome.error as { code?: string; message?: string }
      throw new Error(
        `D13 model: concurrent ${outcome.op.kind} failed: ${reason?.code ?? ''} ${reason?.message ?? String(outcome.error)}`
      )
    }
    if (outcome.op.kind === 'put') {
      d13RecordPut(m, outcome.op.user, outcome.op.bytes, outcome.blob!, outcome.expiresAt!)
    }
  }
}

type D13Cmd = fc.AsyncCommand<D13Model, D13World>

class D13PutCmd implements D13Cmd {
  constructor(
    readonly user: D13User,
    readonly bytes: number,
    readonly ttlSec: number
  ) {}
  check(): boolean {
    return true
  }
  async run(m: D13Model, w: D13World): Promise<void> {
    const { sqlite, store } = d13Live(w)
    const { blob, expiresAt } = await d13PutAndInsert(
      w,
      sqlite,
      store,
      this.user,
      this.bytes,
      this.ttlSec
    )
    d13RecordPut(m, this.user, this.bytes, blob, expiresAt)
    d13Witnesses.commands += 1
    await d13CheckAtRest(m, w)
  }
  toString(): string {
    return `Put(${this.user}, ${this.bytes}, ttl=${this.ttlSec})`
  }
}

/** The sweep and the dedupe/replace paths delete the row, then call `removeBlob`. */
class D13RemoveCmd implements D13Cmd {
  constructor(readonly pick: number) {}
  check(m: Readonly<D13Model>): boolean {
    return m.rows.size > 0
  }
  async run(m: D13Model, w: D13World): Promise<void> {
    const { sqlite, store } = d13Live(w)
    const blobs = [...m.rows.keys()]
    const blob = blobs[this.pick % blobs.length]!
    sqlite.worker.db
      .prepare('DELETE FROM conversation_attachments WHERE storage_rel_path = ?')
      .run(blob)
    await store.removeBlob(blob)
    d13ForgetBlob(m, blob)
    d13Witnesses.commands += 1
    await d13CheckAtRest(m, w)
  }
  toString(): string {
    return `Remove(#${this.pick})`
  }
}

class D13SweepCmd implements D13Cmd {
  check(): boolean {
    return true
  }
  async run(m: D13Model, w: D13World): Promise<void> {
    const { sqlite, store } = d13Live(w)
    const nowEpoch = w.clock.ms / 1000
    const expired = [...m.rows.entries()]
      .filter(([, row]) => row.expiresAt < nowEpoch)
      .map(([blob]) => blob)
    const before = w.sweptBlobs.length
    const result = await store.sweepExpired(d13Sweeper(w, sqlite))
    expect(result.sweptRows).toBe(expired.length)
    expect(w.sweptBlobs.slice(before).sort()).toEqual([...expired].sort())
    d13Witnesses.sweptRows += expired.length
    for (const blob of expired) d13ForgetBlob(m, blob)
    d13Witnesses.commands += 1
    await d13CheckAtRest(m, w)
  }
  toString(): string {
    return 'Sweep()'
  }
}

class D13AdvanceClockCmd implements D13Cmd {
  constructor(readonly deltaSec: number) {}
  check(): boolean {
    return true
  }
  async run(m: D13Model, w: D13World): Promise<void> {
    w.clock.ms += this.deltaSec * 1000
    d13Witnesses.commands += 1
    await d13CheckAtRest(m, w)
  }
  toString(): string {
    return `AdvanceClock(${this.deltaSec}s)`
  }
}

/**
 * Crash debris: a blob this process stored whose row insert never happened,
 * a `.bin` an earlier process left with no row, or a row whose blob was
 * unlinked outside the store.
 */
class D13CrashCmd implements D13Cmd {
  constructor(readonly crash: D13CrashPhase) {}
  check(m: Readonly<D13Model>): boolean {
    return this.crash.phase !== 'blob-unlinked' || [...m.rows.keys()].some(b => m.files.has(b))
  }
  async run(m: D13Model, w: D13World): Promise<void> {
    const { store } = d13Live(w)
    const crash = this.crash
    if (crash.phase === 'put-before-insert') {
      const put = await putTestBuffer(store, {
        bytes: Buffer.alloc(crash.bytes, 0x43),
        linkedUserId: crash.user,
      })
      m.files.add(put.storageRelPath)
      m.counted.set(put.storageRelPath, { user: crash.user, bytes: crash.bytes })
    } else if (crash.phase === 'stray-bin') {
      const blob = `${randomUUID()}.bin`
      await fs.writeFile(path.join(w.storeDir, blob), Buffer.alloc(crash.bytes, 0x53), {
        mode: 0o600,
      })
      m.files.add(blob)
    } else {
      const present = [...m.rows.keys()].filter(b => m.files.has(b))
      const blob = present[crash.pick % present.length]!
      await fs.unlink(path.join(w.storeDir, blob))
      // The live process still counts it until `removeBlob` or the next Restart (S700).
      m.files.delete(blob)
    }
    d13Witnesses.commands += 1
    await d13CheckAtRest(m, w)
  }
  toString(): string {
    return `Crash(${JSON.stringify(this.crash)})`
  }
}

class D13RestartCmd implements D13Cmd {
  constructor(readonly ops: readonly D13RestartOp[]) {}
  check(): boolean {
    return true
  }
  async run(m: D13Model, w: D13World): Promise<void> {
    await d13Restart(m, w, this.ops)
    d13Witnesses.commands += 1
    await d13CheckAtRest(m, w)
  }
  toString(): string {
    return `Restart(${JSON.stringify(this.ops)})`
  }
}

describe('D13 store model (X700-X702, X704): restarts, crash debris and initialization interleavings', () => {
  const spies: Array<{ mockRestore: () => void }> = []

  beforeEach(() => {
    // The init summary is logged right after the counted state is assigned,
    // after the last `await` of the pass: it ends the pending window of S707.
    for (const level of ['info', 'warn'] as const) {
      const real = logger[level].bind(logger) as (...args: unknown[]) => void
      spies.push(
        vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
          if (
            d13CurrentWorld &&
            typeof args[1] === 'string' &&
            args[1].startsWith('Channel attachment store initialized')
          ) {
            d13CurrentWorld.initPending = false
            return
          }
          real(...args)
        }) as never)
      )
    }
  })

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore()
    d13FsHooks.readdirGate = null
    d13CurrentWorld = null
  })

  it(
    'keeps S700, S701, S702, S704, S705 and S707 at rest for any order of puts, removes, sweeps, crashes and restarts',
    { timeout: 120_000 },
    async () => {
      const seed = Number(process.env.D13_MODEL_SEED ?? 20261640)
      const numRuns = Number(process.env.D13_MODEL_RUNS ?? 100)
      const userArb = fc.constantFrom(...D13_USERS)
      const bytesArb = fc.integer({ min: 1, max: D13_MAX_PUT_BYTES })
      const ttlArb = fc.constantFrom(60, 3600)
      const landArb = fc.constantFrom<D13Land>('start', 'inventory', 'directory')
      const restartOpArb: fc.Arbitrary<D13RestartOp> = fc.oneof(
        fc
          .record({ user: userArb, bytes: bytesArb, ttlSec: ttlArb, landAfter: landArb })
          .map(op => ({ kind: 'put' as const, ...op })),
        landArb.map(landAfter => ({ kind: 'sweep' as const, landAfter }))
      )
      const restartArb = fc.array(restartOpArb, { maxLength: 3 }).map(ops => new D13RestartCmd(ops))
      const commandArb = fc.commands(
        [
          fc.tuple(userArb, bytesArb, ttlArb).map(([u, b, t]) => new D13PutCmd(u, b, t)),
          fc.nat().map(pick => new D13RemoveCmd(pick)),
          fc.constant(new D13SweepCmd()),
          fc.constantFrom(30, 120, 7200).map(delta => new D13AdvanceClockCmd(delta)),
          fc.oneof(
            fc
              .tuple(userArb, bytesArb)
              .map(([user, bytes]) => new D13CrashCmd({ phase: 'put-before-insert', user, bytes })),
            bytesArb.map(bytes => new D13CrashCmd({ phase: 'stray-bin', bytes })),
            fc.nat().map(pick => new D13CrashCmd({ phase: 'blob-unlinked', pick }))
          ),
          restartArb,
          restartArb,
        ],
        { maxCommands: 12 }
      )

      const startedAt = Date.now()
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), commandArb, async (scheduler, cmds) => {
          const root = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-ch-d13-'))
          const world: D13World = {
            root,
            dbPath: path.join(root, 'state.db'),
            storeDir: channelAttachmentStoreDir(root),
            scheduler,
            clock: { ms: D13_CLOCK_START_MS },
            sqlite: null,
            store: null,
            initPending: false,
            pendingViolations: [],
            sweptBlobs: [],
          }
          d13CurrentWorld = world
          const model: D13Model = {
            rows: new Map(),
            files: new Set(),
            counted: new Map(),
            seeded: new Set(),
          }
          try {
            // First process: boot on an empty root, then the commands.
            await d13Restart(model, world, [])
            await d13CheckAtRest(model, world)
            await fc.asyncModelRun(() => ({ model, real: world }), cmds)
            d13Witnesses.runs += 1
          } finally {
            d13FsHooks.readdirGate = null
            if (world.sqlite) {
              await world.sqlite.shutdown()
              world.sqlite.worker.db.close()
            }
            d13CurrentWorld = null
            await fs.rm(root, { recursive: true, force: true })
          }
        }),
        { numRuns, seed }
      )
      const elapsedMs = Date.now() - startedAt

      // Aggregate liveness witnesses: the runs reached the states the invariants guard.
      // Written to stdout directly so the witness line reaches the run log.
      process.stdout.write(
        `[channelAttachment D13 model] seed=${seed} runs=${numRuns} elapsedMs=${elapsedMs} witnesses=${JSON.stringify(d13Witnesses)}\n`
      )
      expect(d13Witnesses.runs).toBeGreaterThanOrEqual(numRuns)
      expect(d13Witnesses.commands).toBeGreaterThan(0)
      // Every run's first boot counts as a restart; require restarts beyond those.
      expect(d13Witnesses.restarts).toBeGreaterThan(d13Witnesses.runs)
      expect(d13Witnesses.putsIssuedWhileInitPending).toBeGreaterThan(0)
      expect(d13Witnesses.sweepsIssuedWhileInitPending).toBeGreaterThan(0)
      expect(d13Witnesses.opsIssuedBeforeInventory).toBeGreaterThan(0)
      expect(d13Witnesses.opsIssuedBetweenReads).toBeGreaterThan(0)
      expect(d13Witnesses.opsIssuedAfterDirectoryRead).toBeGreaterThan(0)
      expect(d13Witnesses.orphanBlobsRemovedAtRestart).toBeGreaterThan(0)
      expect(d13Witnesses.rowsWithoutBlobAtRestart).toBeGreaterThan(0)
      expect(d13Witnesses.seededBlobsRemoved).toBeGreaterThan(0)
      expect(d13Witnesses.sweptRows).toBeGreaterThan(0)
      expect(d13Witnesses.userQuotaRefusals).toBeGreaterThan(0)
      expect(d13Witnesses.hostQuotaRefusals).toBeGreaterThan(0)
    }
  )
})
