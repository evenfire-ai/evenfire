/**
 * Issue #1640 R1-M6, X111 (S119; C3 rows R140, R143): a client-supplied
 * `linkedUserId` never binds a turn's identity. The message route deletes it,
 * and the executor reads only the server-owned `admittedLinkedUserId`.
 *
 * - R140: an external-channel body with `linkedUserId: 'victim'`, no
 *   `providerIdentity` and no attachments, through `handleMessageRoute`: the
 *   handler receives the message without the field, the executor is unbound and
 *   no retained attachment is listed.
 * - R143: the same message handed to the agent without the route (a task whose
 *   source message carries only the raw field): the executor is unbound.
 * - Witness: the same body with `providerIdentity` goes through the executor's
 *   pre-session identity gate, whose resolver returns `u1`, and the listing runs
 *   with `u1`, never with `victim`.
 * - R144: the other three readers of a source message (approval rehydration,
 *   the approval binding and the resume snapshot) ignore the raw field, and
 *   bind `admittedLinkedUserId` when it is present.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { sourceMessageForResume } from '../../agent/sourceMessageForResume'
import { AgentStateMachine } from '../../agent/stateMachine'
import type { TaskExecutor } from '../../agent/taskExecutor'
import { config } from '../../config'
import { makeSqliteStore } from '../../core/conversation/persistence/__tests__/testHelpers'
import { type ChatMessage, FinishReason, type PendingApproval } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { PromptCache } from '../../llm/promptCache'
import { IncomingMessageHandler, type PendingTaskEntry } from '../../messageHandler'
import { MessageQueue } from '../../queue/messageQueue'
import { ResultStore } from '../../resultStore'
import { SessionProcessor, resolveCanonicalSessionKey } from '../../session'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import { handleMessageRoute } from '../routes'
import type { IncomingMessage, MessageResponse, ProviderIdentity } from '../types'
import { makeHandlers } from './testHelpers'

const SENDER = 'tg-s119-sender'
const CHAT = 'chat-s119'
const RESOLVED = 'u1'
const CLIENT_CLAIM = 'victim'

function identity(): ProviderIdentity {
  return {
    medium: 'telegram',
    providerUserId: SENDER,
    providerChannelId: CHAT,
    providerTarget: {
      hostRef: 'ns/host-s119',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'telegram-bot',
    },
  }
}

/** The body a caller holding a channel-reader edge credential could send. */
function body(messageId: string, withIdentity: boolean): Record<string, unknown> {
  return {
    content: 'What files do I have?',
    channelType: 'telegram',
    channelId: CHAT,
    sender: SENDER,
    timestamp: new Date().toISOString(),
    messageId,
    hostRef: 'ns/host-s119',
    linkedUserId: CLIENT_CLAIM,
    ...(withIdentity ? { providerIdentity: identity() } : {}),
  }
}

function routeRequest(payload: Record<string, unknown>): Request {
  return {
    body: payload,
    query: {},
    runtimeCaller: {
      caller: 'channel-reader',
      hostRef: 'ns/host-s119',
      channelType: 'telegram',
      channelId: CHAT,
      sender: SENDER,
    },
  } as unknown as Request
}

function makeRes(): { res: Response; status: () => number | undefined } {
  let statusCode: number | undefined
  const res = {
    writeHead: vi.fn().mockImplementation((status: number) => {
      statusCode = status
      return res
    }),
    end: vi.fn().mockImplementation(() => res),
  } as unknown as Response
  return { res, status: () => statusCode }
}

function buildRuntime(opts: { dbPath: string; tmpDir: string }) {
  const storeHandle = makeSqliteStore({ dbPath: opts.dbPath })
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const resolver = vi.fn(async (msg: IncomingMessage) => ({
    targetUserId: RESOLVED,
    conversationId: msg.channelId,
  }))
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    channelCallerContextResolver: resolver,
  })
  agent.setConversationStore(storeHandle.store)
  agent.setPromptCache(new PromptCache())
  agent.setWorkspaceProvider(new ScopedWorkspaceProvider(path.join(opts.tmpDir, 'workspace')))
  agent.setPendingTaskResults(pendingTaskResults)
  const llm = vi.fn(async (_messages: ChatMessage[]) => ({
    content: 'S119 answer',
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
  const send = (msg: IncomingMessage): Promise<MessageResponse> =>
    new IncomingMessageHandler(msg, {
      messageQueue: queue,
      agent,
      pendingTaskResults,
      getModel: () => 'gpt-4o',
      sanitizeAttachments: a => a,
      sessionProcessor,
      taskLifecycle: lifecycle,
    }).execute()
  const executors = vi.spyOn(
    agent as unknown as { createTaskExecutor: (...args: unknown[]) => TaskExecutor },
    'createTaskExecutor'
  )
  const listing = vi.spyOn(storeHandle.store, 'listActiveChannelAttachments')
  return {
    agent,
    resolver,
    llm,
    send,
    executors,
    listing,
    shutdown: async () => {
      await agent.stop()
      await storeHandle.shutdown()
    },
  }
}

describe('client-supplied linkedUserId never binds the turn (S119)', () => {
  let tmpDir: string
  let dbPath: string
  const origEnableApproval = config.enableApproval
  const sessionKey = resolveCanonicalSessionKey({
    sender: SENDER,
    channelType: 'telegram',
    channelId: CHAT,
  })

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-s119-'))
    dbPath = path.join(tmpDir, 'state.db')
    await fs.mkdir(path.join(tmpDir, 'workspace'))
    config.enableApproval = false
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('R140: the route deletes the field; the executor is unbound and lists nothing', async () => {
    const rt = buildRuntime({ dbPath, tmpDir })
    try {
      const handed: IncomingMessage[] = []
      const handlers = makeHandlers({
        messageHandler: async msg => {
          handed.push({ ...msg })
          return rt.send(msg)
        },
      })
      const captured = makeRes()
      await handleMessageRoute(routeRequest(body('m-s119-1', false)), captured.res, handlers)

      expect(captured.status()).toBe(200)
      expect(handed).toHaveLength(1)
      expect(Object.prototype.hasOwnProperty.call(handed[0], 'linkedUserId')).toBe(false)
      expect(rt.executors).toHaveBeenCalledTimes(1)
      const executor = rt.executors.mock.results[0]!.value as TaskExecutor
      expect(executor.linkedUserId).toBeUndefined()
      expect(executor.identityScope.linkedUserId).toBeNull()
      // Witness: the turn ran.
      expect(rt.llm).toHaveBeenCalledTimes(1)
      expect(rt.listing).not.toHaveBeenCalled()
      expect(rt.resolver).not.toHaveBeenCalled()

      // Witness: the same body with `providerIdentity` takes the real identity
      // path, and the listing runs with the resolved id, not the client's.
      const second = makeRes()
      await handleMessageRoute(routeRequest(body('m-s119-2', true)), second.res, handlers)
      expect(second.status()).toBe(200)
      expect(rt.resolver).toHaveBeenCalledTimes(1)
      expect(rt.llm).toHaveBeenCalledTimes(2)
      expect(rt.listing).toHaveBeenCalledTimes(1)
      expect(rt.listing.mock.calls[0]![0]).toBe(sessionKey)
      expect(rt.listing.mock.calls[0]![1]).toBe(RESOLVED)
      const bound = rt.executors.mock.results[1]!.value as TaskExecutor
      expect(bound.linkedUserId).toBe(RESOLVED)
    } finally {
      await rt.shutdown()
    }
  })

  it('R143: a task whose source message carries only the raw field stays unbound', async () => {
    const rt = buildRuntime({ dbPath, tmpDir })
    try {
      const out = await rt.send(body('m-s119-3', false) as unknown as IncomingMessage)
      expect(out.success).toBe(true)
      expect(rt.executors).toHaveBeenCalledTimes(1)
      const executor = rt.executors.mock.results[0]!.value as TaskExecutor
      expect(
        (executor.sourceTask.sourceMessage as { linkedUserId?: string } | undefined)?.linkedUserId
      ).toBe(CLIENT_CLAIM)
      expect(executor.linkedUserId).toBeUndefined()
      expect(executor.identityScope.linkedUserId).toBeNull()
      // Witness: the turn ran.
      expect(rt.llm).toHaveBeenCalledTimes(1)
      expect(rt.listing).not.toHaveBeenCalled()
    } finally {
      await rt.shutdown()
    }
  })

  it('R144: approval rehydration, the approval binding and the resume snapshot ignore the raw field', async () => {
    const rt = buildRuntime({ dbPath, tmpDir })
    try {
      await rt.send(body('m-s119-4', false) as unknown as IncomingMessage)
      expect(rt.executors).toHaveBeenCalledTimes(1)
      const executor = rt.executors.mock.results[0]!.value as TaskExecutor
      const forged = executor.sourceTask.sourceMessage!
      expect((forged as { linkedUserId?: string }).linkedUserId).toBe(CLIENT_CLAIM)

      // TaskExecutor.rehydrateWaitingApproval: the identity is read before the
      // approval is matched; the mismatch error is the witness that it ran.
      const noSuchApproval = { request_id: 'req-s119-none' } as PendingApproval
      await expect(executor.rehydrateWaitingApproval(sessionKey, noSuchApproval)).rejects.toThrow(
        'persisted approval does not match its active conversation task'
      )
      expect(executor.linkedUserId).toBeUndefined()

      // AgentStateMachine.buildApprovalBinding with no explicit id.
      const binder = rt.agent as unknown as {
        buildApprovalBinding: (
          sourceMessage: IncomingMessage,
          sessionKey?: string
        ) => { userId?: string; linkedUserId?: string }
      }
      const binding = binder.buildApprovalBinding(forged, sessionKey)
      expect(binding.userId).toBe(SENDER)
      expect(binding.linkedUserId).toBeUndefined()

      // sourceMessageForResume with no explicit id.
      const snapshot = sourceMessageForResume(forged)
      expect(snapshot?.sender).toBe(SENDER)
      expect(snapshot?.linkedUserId).toBeUndefined()

      // Witnesses: the server-owned field binds each of the three.
      const admitted = { ...forged, admittedLinkedUserId: RESOLVED }
      expect(binder.buildApprovalBinding(admitted, sessionKey).linkedUserId).toBe(RESOLVED)
      expect(sourceMessageForResume(admitted)?.linkedUserId).toBe(RESOLVED)
      executor.sourceTask.admittedLinkedUserId = RESOLVED
      await expect(executor.rehydrateWaitingApproval(sessionKey, noSuchApproval)).rejects.toThrow(
        'persisted approval does not match its active conversation task'
      )
      expect(executor.linkedUserId).toBe(RESOLVED)
    } finally {
      await rt.shutdown()
    }
  })
})
