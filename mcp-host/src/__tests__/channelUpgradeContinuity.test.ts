/**
 * Issue #1640 R1-H3 (owner decisions D1, D4): an external-channel conversation
 * stays keyed by its sender across the migration-020 upgrade and across a
 * relink of the sender to another Evenfire user.
 *
 * - S100 (R100): a session written before migration 020 survives the first
 *   message after the upgrade (same id, one more turn).
 * - S101 (R101, R104, R175-R178, R440): boot discards a pre-020 pending
 *   approval and keeps its session idle under the same id.
 * - S108 (R117): a relink keeps the session and hides A-bound data from B.
 *
 * The pre-020 rows come from MB's code path (see the fixture header), not from
 * hand-written SQL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import type * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { buildAttachmentFileReference, classifyBytes } from '@clerum/gfs-interaction-policy'
import { sourceMessageForResume } from '../agent/sourceMessageForResume'
import type { ColdStartLoader } from '../agent/stateMachine'
import { AgentStateMachine } from '../agent/stateMachine'
import { config } from '../config'
import { InMemoryConversationStore } from '../core/conversation/conversationStore'
import type { ConversationStore } from '../core/conversation/conversationStore'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../core/conversation/persistence/__tests__/testHelpers'
import { DualConversationStore } from '../core/conversation/persistence/dualConversationStore'
import { SqliteColdStartLoader } from '../core/conversation/persistence/sqliteColdStartLoader'
import { SessionSearchService } from '../core/sessionSearch/service'
import { SessionSearchTool } from '../core/tools/sessionSearch'
import { type ChatMessage, FinishReason } from '../core/types'
import { migrations } from '../db/migrations'
import type { RetainedChannelAttachmentRow } from '../db/worker/protocol'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { mainRpcTestSeams } from '../main'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import { ResultStore } from '../resultStore'
import type { IncomingMessage, ProviderIdentity } from '../server/types'
import { SessionProcessor, resolveCanonicalSessionKey } from '../session'
import { resolveProviderWorkflowCallerContext } from '../workflow/providerWorkflowCallerContextClient'
import {
  PRE020_CAPTURED_AT,
  PRE020_IDLE_ROWS,
  PRE020_MIGRATIONS,
  PRE020_PENDING_ROWS,
  PRE020_SESSION_KEY,
  PRE020_SOURCE_MESSAGE,
  type Pre020Rows,
} from './fixtures/pre020TelegramSession.mb'

vi.mock('../workflow/providerWorkflowCallerContextClient', () => ({
  resolveProviderWorkflowCallerContext: vi.fn(),
}))

const SENDER = PRE020_SOURCE_MESSAGE.sender
const CHAT = PRE020_SOURCE_MESSAGE.channelId
const PRE020_REQUEST_ID = 'req-mb-pre020-1'

const TIME_COLUMNS: Record<string, readonly string[]> = {
  sessions: ['started_at', 'last_activity_at', 'ended_at'],
  messages: ['timestamp'],
  pending_approvals: ['registered_at', 'expires_at'],
}

function telegramIdentity(sender: string, chat: string): ProviderIdentity {
  return {
    medium: 'telegram',
    providerUserId: sender,
    providerChannelId: chat,
    providerTarget: {
      hostRef: 'ns/host-upgrade',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'telegram-bot',
    },
  }
}

/**
 * Build the on-disk state an MB pod left behind: migrations 001-019 recorded in
 * `migrations_meta`, then the captured rows with their time columns moved to
 * now. Opening a store on the file afterwards applies only migration 020.
 */
function buildPre020Db(dbPath: string, rows: Pre020Rows): void {
  const cut = migrations.findIndex(m => m.name === '020-conversation-attachments')
  expect(cut).toBeGreaterThan(0)
  const pre020 = migrations.slice(0, cut)
  expect(pre020.map(m => m.name)).toEqual([...PRE020_MIGRATIONS])

  const db = new Database(dbPath)
  try {
    db.exec('CREATE TABLE migrations_meta (name TEXT PRIMARY KEY, applied_at REAL NOT NULL)')
    const insertMeta = db.prepare('INSERT INTO migrations_meta (name, applied_at) VALUES (?, ?)')
    for (const migration of pre020) {
      db.transaction(() => {
        migration.up(db)
        insertMeta.run(migration.name, PRE020_CAPTURED_AT)
      })()
    }
    const shift = Date.now() / 1000 - PRE020_CAPTURED_AT
    for (const table of ['sessions', 'messages', 'pending_approvals']) {
      for (const captured of rows[table] ?? []) {
        const row: Record<string, unknown> = { ...captured }
        for (const col of TIME_COLUMNS[table] ?? []) {
          if (typeof row[col] === 'number') row[col] = (row[col] as number) + shift
        }
        const cols = Object.keys(row)
        db.prepare(
          `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(c => `@${c}`).join(', ')})`
        ).run(row)
      }
    }
  } finally {
    db.close()
  }
}

function fixtureSessionId(rows: Pre020Rows): string {
  const sessions = rows.sessions ?? []
  expect(sessions).toHaveLength(1)
  return sessions[0]!.id as string
}

function withSourceMessage(rows: Pre020Rows, sourceMessage: Record<string, unknown>): Pre020Rows {
  const approvals = rows.pending_approvals ?? []
  expect(approvals).toHaveLength(1)
  return {
    ...rows,
    pending_approvals: [{ ...approvals[0]!, source_message: JSON.stringify(sourceMessage) }],
  }
}

type StoreKind = 'sqlite' | 'dual'

function buildRuntime(opts: { dbPath: string; kind: StoreKind; liveUser: { current: string } }) {
  const storeHandle: StoreHandle = makeSqliteStore({ dbPath: opts.dbPath })
  const memory = opts.kind === 'dual' ? new InMemoryConversationStore() : null
  const store: ConversationStore = memory
    ? new DualConversationStore(memory, storeHandle.store)
    : storeHandle.store
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const resolver = vi.fn(async (msg: IncomingMessage) => ({
    targetUserId: opts.liveUser.current,
    conversationId: msg.channelId,
  }))
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    channelCallerContextResolver: resolver,
  })
  agent.setConversationStore(store)
  agent.setPendingTaskResults(pendingTaskResults)
  const sessionSearchService = new SessionSearchService({ persistQueue: storeHandle.persistQueue })
  agent.setSessionSearchService(sessionSearchService)
  const llm = vi.fn(async (_messages: ChatMessage[]) => ({
    content: 'Reply after upgrade',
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
  agent.setMcpManager({ getAllTools: () => [], callTool: vi.fn() } as never)
  const sessionProcessor = new SessionProcessor({
    maxConcurrent: 4,
    lifecycle,
    executor: task => agent.executeTask(task),
  })
  agent.setSessionProcessor(sessionProcessor)
  const loader = new SqliteColdStartLoader(store)
  agent.setColdStartLoader(loader)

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

  return {
    storeHandle,
    memory,
    store,
    agent,
    loader,
    resolver,
    llm,
    sessionProcessor,
    sessionSearchService,
    send,
    shutdown: async () => {
      await agent.stop()
      await storeHandle.shutdown()
    },
  }
}

function message(content: string, messageId: string, linkedUserId: string): IncomingMessage {
  return {
    content,
    channelType: 'telegram',
    channelId: CHAT,
    sender: SENDER,
    timestamp: new Date().toISOString(),
    messageId,
    hostRef: 'ns/host-upgrade',
    admittedLinkedUserId: linkedUserId,
    providerIdentity: telegramIdentity(SENDER, CHAT),
  }
}

function sessionRows(db: Database.Database, sessionKey: string) {
  return db
    .prepare(
      'SELECT id, state, turn_count, linked_user_id, end_reason FROM sessions WHERE session_key = ? ORDER BY rowid ASC'
    )
    .all(sessionKey) as Array<{
    id: string
    state: string
    turn_count: number
    linked_user_id: string | null
    end_reason: string | null
  }>
}

describe('Channel conversation continuity across migration 020 and relink (S100, S101, S108)', () => {
  let tmpDir: string
  let dbPath: string
  const origEnableApproval = config.enableApproval
  const origServerPort = config.serverPort

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-ch-upgrade-'))
    dbPath = path.join(tmpDir, 'state.db')
    config.enableApproval = false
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

  it('S100: pre-020 session survives the first message', async () => {
    buildPre020Db(dbPath, PRE020_IDLE_ROWS)
    const preSessionId = fixtureSessionId(PRE020_IDLE_ROWS)
    const preTurnCount = PRE020_IDLE_ROWS.sessions![0]!.turn_count as number
    const sessionKey = resolveCanonicalSessionKey({
      sender: SENDER,
      channelType: 'telegram',
      channelId: CHAT,
    })
    // The key derivation did not change across the upgrade (owner decision D5).
    expect(sessionKey).toBe(PRE020_SESSION_KEY)

    config.serverPort = 0
    const storeHandle = makeSqliteStore({ dbPath })
    const applied = storeHandle.worker.db
      .prepare('SELECT name FROM migrations_meta ORDER BY rowid')
      .all() as Array<{ name: string }>
    expect(applied.map(r => r.name)).toEqual([
      ...PRE020_MIGRATIONS,
      '020-conversation-attachments',
      '021-clear-cancelled-end-stamps',
    ])

    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    const gateResolver = vi.fn(async (msg: IncomingMessage) => ({
      targetUserId: 'linked-700100',
      conversationId: msg.channelId,
    }))
    const agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      channelCallerContextResolver: gateResolver,
    })
    agent.setConversationStore(storeHandle.store)
    const llm = vi.fn(async () => ({
      content: 'Reply after upgrade',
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
    agent.setMcpManager({ getAllTools: () => [], callTool: vi.fn() } as never)
    const sessionProcessor = new SessionProcessor({
      maxConcurrent: 4,
      lifecycle,
      executor: task => agent.executeTask(task),
    })
    agent.setSessionProcessor(sessionProcessor)
    mainRpcTestSeams.setAgent(agent)
    mainRpcTestSeams.setMessageQueue(queue)
    mainRpcTestSeams.setTaskLifecycle(lifecycle)
    vi.mocked(resolveProviderWorkflowCallerContext).mockResolvedValue({
      targetUserId: 'linked-700100',
      conversationId: CHAT,
    } as never)

    const rpcServer = await mainRpcTestSeams.startRPCServer()
    try {
      const addr = (rpcServer as unknown as { server: http.Server }).server.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
      const res = await fetch(`http://127.0.0.1:${addr.port}/v1/runtime/messages?async=true`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-clerum-edge-caller': 'channel-reader',
          'x-clerum-edge-host-ref': config.hostName,
          'x-clerum-edge-channel-type': 'telegram',
          'x-clerum-edge-channel-id': CHAT,
          'x-clerum-edge-sender': SENDER,
        },
        body: JSON.stringify({
          content: 'First message after the upgrade',
          channelType: 'telegram',
          channelId: CHAT,
          sender: SENDER,
          timestamp: new Date().toISOString(),
          messageId: 'tg-upgrade-2',
          hostRef: config.hostName,
          providerIdentity: telegramIdentity(SENDER, CHAT),
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { success: boolean; taskId?: string }
      expect(body.success).toBe(true)
      const taskId = body.taskId!
      sessionProcessor.enqueue(sessionKey, queue.getTask(taskId)!)
      await vi.waitFor(() => expect(lifecycle.getStatus(taskId)).toBe('completed'))
      await storeHandle.persistQueue.drainSessionKey(sessionKey)

      // Witnesses: the admission resolver and the executor's identity gate each
      // resolved the sender once, and the turn reached the LLM.
      expect(vi.mocked(resolveProviderWorkflowCallerContext)).toHaveBeenCalledTimes(1)
      expect(gateResolver).toHaveBeenCalledTimes(1)
      expect(llm).toHaveBeenCalledTimes(1)

      const live = sessionRows(storeHandle.worker.db, sessionKey).filter(r => r.state !== 'ended')
      expect(live).toEqual([
        {
          id: preSessionId,
          state: 'idle',
          turn_count: preTurnCount + 1,
          linked_user_id: null,
          end_reason: null,
        },
      ])
      // startTurn persisted the user message on the pre-upgrade session.
      const userMessages = storeHandle.worker.db
        .prepare(
          "SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY ordinal"
        )
        .all(preSessionId) as Array<{ content: string }>
      expect(userMessages.map(m => m.content)).toEqual([
        PRE020_SOURCE_MESSAGE.content,
        'First message after the upgrade',
      ])
    } finally {
      await rpcServer.stop()
      await agent.stop()
      await storeHandle.shutdown()
    }
  })

  describe.each<StoreKind>(['sqlite', 'dual'])('S101 on the %s store', kind => {
    it('boot discards a pre-020 approval and keeps its session', async () => {
      buildPre020Db(dbPath, PRE020_PENDING_ROWS)
      const preSessionId = fixtureSessionId(PRE020_PENDING_ROWS)
      const liveUser = { current: 'linked-700100' }
      const rt = buildRuntime({ dbPath, kind, liveUser })
      const loadSpy = vi.spyOn(rt.loader, 'loadPendingApprovals')
      const markSuspended = vi.spyOn(rt.sessionProcessor, 'markSuspended')
      try {
        await rt.agent.bootstrap()

        // Witness: the loader returned the pre-020 row, so the branch ran.
        const listed = await loadSpy.mock.results[0]!.value
        expect(listed.map((e: { request_id: string }) => e.request_id)).toEqual([PRE020_REQUEST_ID])

        const db = rt.storeHandle.worker.db
        expect(
          db
            .prepare('SELECT count(*) AS cnt FROM pending_approvals WHERE request_id = ?')
            .get(PRE020_REQUEST_ID)
        ).toEqual({ cnt: 0 })
        expect(
          sessionRows(db, PRE020_SESSION_KEY).map(r => ({ id: r.id, state: r.state }))
        ).toEqual([{ id: preSessionId, state: 'idle' }])
        expect(rt.agent.getPendingApprovals()).toEqual([])
        expect(markSuspended).not.toHaveBeenCalledWith(PRE020_SESSION_KEY)
        if (rt.memory) {
          const inMemory = rt.memory.get(PRE020_SESSION_KEY)
          expect(inMemory?.id).toBe(preSessionId)
          expect(inMemory?.state).toBe('idle')
          expect(inMemory?.pending_approval).toBeUndefined()
        }

        await expect(
          rt.agent.handleApproval(SENDER, PRE020_REQUEST_ID, false, 'telegram', CHAT)
        ).resolves.toMatchObject({
          success: false,
          error: `No pending approval for request ${PRE020_REQUEST_ID}`,
        })

        // A message from the sender runs as a turn on the kept session.
        const res = await rt.send(
          message('Hello again after the upgrade', 'tg-upgrade-3', 'linked-700100')
        )
        expect(res.success).toBe(true)
        expect(rt.resolver).toHaveBeenCalledTimes(1)
        expect(rt.llm).toHaveBeenCalledTimes(1)
        await rt.storeHandle.persistQueue.drainSessionKey(PRE020_SESSION_KEY)
        const after = sessionRows(db, PRE020_SESSION_KEY)
        expect(after.map(r => ({ id: r.id, state: r.state }))).toEqual([
          { id: preSessionId, state: 'idle' },
        ])
        const lastUser = db
          .prepare(
            "SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY ordinal DESC LIMIT 1"
          )
          .get(preSessionId) as { content: string }
        expect(lastUser.content).toBe('Hello again after the upgrade')
      } finally {
        await rt.shutdown()
      }
    })

    it('a pre-020 approval written by an origin-backed cron task is discarded the same way (R440)', async () => {
      const cronQueue = new MessageQueue()
      const cronTask = cronQueue.createTaskFromCron('job-weekly', 'Run the weekly report', {
        channelType: 'telegram',
        channelId: CHAT,
        sender: SENDER,
      } as never)
      const cronSource = sourceMessageForResume(cronTask.sourceMessage)
      expect(cronSource).toBeDefined()
      expect(cronSource).not.toHaveProperty('linkedUserId')
      expect(cronSource).not.toHaveProperty('providerIdentity')
      buildPre020Db(dbPath, withSourceMessage(PRE020_PENDING_ROWS, cronSource as never))
      const preSessionId = fixtureSessionId(PRE020_PENDING_ROWS)
      const rt = buildRuntime({ dbPath, kind, liveUser: { current: 'linked-700100' } })
      const loadSpy = vi.spyOn(rt.loader, 'loadPendingApprovals')
      try {
        await rt.agent.bootstrap()
        expect(loadSpy).toHaveBeenCalledTimes(1)
        const db = rt.storeHandle.worker.db
        expect(
          sessionRows(db, PRE020_SESSION_KEY).map(r => ({ id: r.id, state: r.state }))
        ).toEqual([{ id: preSessionId, state: 'idle' }])
        expect(db.prepare('SELECT count(*) AS cnt FROM pending_approvals').get()).toEqual({
          cnt: 0,
        })
        // The cron run is not resumed: no executor ran and no approval is live.
        expect(rt.llm).not.toHaveBeenCalled()
        expect(rt.agent.getPendingApprovals()).toEqual([])
      } finally {
        await rt.shutdown()
      }
    })

    it('a row with exactly one identity field is reaped (session ended)', async () => {
      const source = {
        ...PRE020_SOURCE_MESSAGE,
        timestamp: new Date().toISOString(),
        linkedUserId: 'linked-700100',
      }
      buildPre020Db(dbPath, withSourceMessage(PRE020_PENDING_ROWS, source))
      const preSessionId = fixtureSessionId(PRE020_PENDING_ROWS)
      const rt = buildRuntime({ dbPath, kind, liveUser: { current: 'linked-700100' } })
      try {
        await rt.agent.bootstrap()
        const db = rt.storeHandle.worker.db
        expect(sessionRows(db, PRE020_SESSION_KEY)).toEqual([
          expect.objectContaining({
            id: preSessionId,
            state: 'ended',
            end_reason: 'legacy_approval_reaped',
          }),
        ])
        expect(db.prepare('SELECT count(*) AS cnt FROM pending_approvals').get()).toEqual({
          cnt: 0,
        })
      } finally {
        await rt.shutdown()
      }
    })

    it('a rejected store write makes bootstrap reject', async () => {
      buildPre020Db(dbPath, PRE020_PENDING_ROWS)
      const rt = buildRuntime({ dbPath, kind, liveUser: { current: 'linked-700100' } })
      const write = vi
        .spyOn(rt.store, 'persistApprovalResolved')
        .mockRejectedValueOnce(new Error('simulated store write failure'))
      try {
        await expect(rt.agent.bootstrap()).rejects.toThrow('simulated store write failure')
        expect(write).toHaveBeenCalledTimes(1)
        expect(
          rt.storeHandle.worker.db
            .prepare('SELECT count(*) AS cnt FROM pending_approvals WHERE request_id = ?')
            .get(PRE020_REQUEST_ID)
        ).toEqual({ cnt: 1 })
      } finally {
        await rt.shutdown()
      }
    })

    it('a listed approval whose session does not hold that request makes bootstrap reject', async () => {
      buildPre020Db(dbPath, PRE020_PENDING_ROWS)
      const rt = buildRuntime({ dbPath, kind, liveUser: { current: 'linked-700100' } })
      const real = rt.loader.loadPendingApprovals.bind(rt.loader)
      const listed = vi.fn(async (now: number) =>
        (await real(now)).map(entry => ({ ...entry, request_id: 'req-not-held-by-session' }))
      )
      const loader: ColdStartLoader = {
        loadPendingApprovals: listed,
        reapProcessingSessions: rt.loader.reapProcessingSessions.bind(rt.loader),
        reapExpiredAwaitingApprovalSessions: rt.loader.reapExpiredAwaitingApprovalSessions.bind(
          rt.loader
        ),
      }
      rt.agent.setColdStartLoader(loader)
      try {
        await expect(rt.agent.bootstrap()).rejects.toThrow(
          `pre-020 pending approval req-not-held-by-session is not held by session ${PRE020_SESSION_KEY}`
        )
        expect(listed).toHaveBeenCalledTimes(1)
      } finally {
        await rt.shutdown()
      }
    })
  })

  it('S108: relink keeps the session and hides bound data', async () => {
    const liveUser = { current: 'linked-a' }
    const rt = buildRuntime({ dbPath, kind: 'sqlite', liveUser })
    const sessionKey = resolveCanonicalSessionKey({
      sender: SENDER,
      channelType: 'telegram',
      channelId: CHAT,
    })
    const listing = vi.spyOn(rt.storeHandle.store, 'listActiveChannelAttachments')
    try {
      const t1 = await rt.send(
        message('Turn A mentions ALPHA-S108-SENTINEL', 'm-s108-a1', 'linked-a')
      )
      expect(t1.success).toBe(true)
      const sessionA = sessionRows(rt.storeHandle.worker.db, sessionKey)
      expect(sessionA).toHaveLength(1)

      await rt.storeHandle.store.insertChannelAttachment!(attachmentRow(sessionKey, 'linked-a'))
      const t2 = await rt.send(message('Turn A again', 'm-s108-a2', 'linked-a'))
      expect(t2.success).toBe(true)
      // Witness: A's listing returned the attachment before the relink.
      const aListing = await listing.mock.results.at(-1)!.value
      expect(listing.mock.calls.at(-1)!.slice(0, 2)).toEqual([sessionKey, 'linked-a'])
      expect(aListing.map((r: RetainedChannelAttachmentRow) => r.attachment_id)).toEqual([
        'att-s108-a',
      ])

      liveUser.current = 'linked-b'
      const t3 = await rt.send(message('Turn B after relink', 'm-s108-b1', 'linked-b'))
      expect(t3.success).toBe(true)
      expect(listing.mock.calls.at(-1)!.slice(0, 2)).toEqual([sessionKey, 'linked-b'])
      expect(await listing.mock.results.at(-1)!.value).toEqual([])

      await rt.storeHandle.persistQueue.drainSessionKey(sessionKey)
      const afterRelink = sessionRows(rt.storeHandle.worker.db, sessionKey)
      expect(afterRelink.map(r => ({ id: r.id, state: r.state }))).toEqual([
        { id: sessionA[0]!.id, state: 'idle' },
      ])

      const searchMsg: IncomingMessage = {
        content: 'search',
        channelType: 'telegram',
        channelId: CHAT,
        sender: SENDER,
        timestamp: new Date().toISOString(),
        messageId: 'm-s108-search',
        hostRef: 'ns/host-upgrade',
      }
      const bSearch = await new SessionSearchTool(
        rt.sessionSearchService,
        searchMsg,
        'linked-b'
      ).execute({
        query: 'ALPHA',
      })
      expect(bSearch.is_error).toBe(false)
      expect(bSearch.content).not.toContain('S108-SENTINEL')
      const aSearch = await new SessionSearchTool(
        rt.sessionSearchService,
        searchMsg,
        'linked-a'
      ).execute({
        query: 'ALPHA',
      })
      expect(aSearch.content.replace(/<\/?mark>/g, '')).toContain('ALPHA-S108-SENTINEL')
    } finally {
      await rt.shutdown()
    }
  })
})

function attachmentRow(sessionKey: string, linkedUserId: string): RetainedChannelAttachmentRow {
  const bytes = Buffer.from('s108 retained attachment')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const attachmentId = 'att-s108-a'
  const classification = classifyBytes({
    bytes,
    totalByteLength: bytes.length,
    declaredMediaType: 'text/plain',
    filename: 'notes.txt',
  })
  const ref = buildAttachmentFileReference({
    attachmentId,
    messageId: 'm-s108-att',
    name: 'notes.txt',
    declaredMediaType: 'text/plain',
    byteLength: bytes.length,
    digestHex: sha256,
    classification,
  })
  if (!ref.ok) throw new Error(ref.message)
  const now = Math.floor(Date.now() / 1000)
  return {
    attachment_id: attachmentId,
    session_key: sessionKey,
    linked_user_id: linkedUserId,
    provider_event_id: 'evt-s108',
    provider_attachment_id: `patt-${randomUUID()}`,
    storage_rel_path: `${attachmentId}.bin`,
    sha256,
    byte_length: bytes.length,
    file_reference_json: JSON.stringify(ref.value),
    width: null,
    height: null,
    visual_valid: 0,
    created_at: now,
    expires_at: now + 3600,
    status: 'ready',
  }
}
