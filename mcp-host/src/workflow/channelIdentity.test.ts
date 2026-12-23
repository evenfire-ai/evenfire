/**
 * A Slack app without the users:read.email scope. control-api answers the
 * resolve with `403 lookup_permission_missing`; mcp-host classifies that answer
 * as a configuration failure. Every site that logs a resolve failure then logs
 * one error-level line naming the scope, in place of its own warn, and goes on
 * exactly as it does for any other broker error.
 *
 * Every answer is read from tests/contracts/control-api-resolve-response-bodies.json
 * and served unchanged by a local HTTP server at the resolve client's base URL,
 * so the real client parses it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { resolve } from 'node:path'
import type { AgentStateMachine } from '../agent/stateMachine'
import { TaskExecutor, type TaskExecutorDeps } from '../agent/taskExecutor'
import { config } from '../config'
import { ConversationManager } from '../core/conversation/conversation'
import { SimpleEventEmitter } from '../core/orchestration/eventEmitter'
import {
  WorkflowBrokerClient,
  WorkflowBrokerRequestError,
} from '../core/tools/workflowBrokerClient'
import { FinishReason } from '../core/types'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../llm/types'
import { logger } from '../logger'
import {
  classifyAuthorizationFailure,
  handleProviderMessageAuthorization,
  mainRpcTestSeams,
} from '../main'
import type { PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import type { Task } from '../queue/types'
import type { ResultStore } from '../resultStore'
import { createChannelAttachmentIngestHandler } from '../server/channelAttachmentIngest'
import type { ProviderIdentity } from '../server/types'
import { classifyAuthorizationFailureDetailed } from './channelIdentity'

interface RecordedResolveAnswer {
  case: string
  status: number
  body: Record<string, unknown>
}

const RECORDED_ANSWERS = (
  JSON.parse(
    readFileSync(
      resolve(__dirname, '../../../tests/contracts/control-api-resolve-response-bodies.json'),
      'utf8'
    )
  ) as { cases: RecordedResolveAnswer[] }
).cases

function recordedAnswer(name: string): RecordedResolveAnswer {
  const found = RECORDED_ANSWERS.find(entry => entry.case === name)
  if (!found) throw new Error(`No recorded resolve answer named "${name}"`)
  return found
}

const MISSING_SCOPE = 'bot token without the email lookup scope'
const RESOLVE_PATH = '/api/v1/workflow-approval-mediums/resolve'
const CONTROL_TOKEN = 'fixture-workflow-control-token'
const MEMBER_U = '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01'
const SCOPE_LINE =
  'Slack app lacks the users:read.email scope; sender identity cannot be resolved until the app is reinstalled'
const SCOPE_LINE_FIELDS = {
  medium: 'slack',
  communicationChannelRef: 'channels/identity-slack-a',
  code: 'lookup_permission_missing',
}

const identity: ProviderIdentity = {
  medium: 'slack',
  providerUserId: 'U_IDENTITY',
  providerWorkspaceId: 'T_IDENTITY',
  providerChannelId: 'C_IDENTITY',
  providerChannelType: 'channel',
  providerEventId: 'evt-identity',
  providerTarget: {
    hostRef: 'agents/identity-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'identity-slack-a',
  },
}

describe('resolve failures of a Slack app without the email scope', () => {
  let server: http.Server
  let stateDir: string
  let answer: RecordedResolveAnswer | null = null
  const resolveRequests: unknown[] = []
  const otherRequests: string[] = []
  const savedEnv: Record<string, string | undefined> = {}
  const ENV_KEYS = [
    'MCP_HOST_GATEWAY_URL',
    'MCP_HOST_WORKFLOW_CONTROL_TOKEN',
    'MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE',
    'MCP_HOST_RUNTIME_AUTH_STATE_DIR',
    'MCP_HOST_RUNTIME_ACCESS_TOKEN',
    'MCP_HOST_RUNTIME_REFRESH_TOKEN',
  ]
  type LogCall = [fields: Record<string, unknown>, msg: string]
  let errorSpy: { mock: { calls: LogCall[] }; mockRestore(): void }
  let warnSpy: { mock: { calls: LogCall[] }; mockRestore(): void }
  const origServerPort = config.serverPort
  let agent: AgentStateMachine
  let reconcile: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        if (req.url !== RESOLVE_PATH || !answer) {
          otherRequests.push(`${req.method} ${req.url}`)
          res.writeHead(599, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'unexpected_request_in_identity_test' }))
          return
        }
        resolveRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        res.writeHead(answer.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer.body))
      })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-channel-identity-'))
  })

  afterAll(async () => {
    await new Promise<void>(done => server.close(() => done()))
    await fs.rm(stateDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    const { port } = server.address() as AddressInfo
    process.env.MCP_HOST_GATEWAY_URL = `http://127.0.0.1:${port}`
    process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN = CONTROL_TOKEN
    process.env.MCP_HOST_RUNTIME_AUTH_STATE_DIR = stateDir
    delete process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE
    delete process.env.MCP_HOST_RUNTIME_ACCESS_TOKEN
    delete process.env.MCP_HOST_RUNTIME_REFRESH_TOKEN
    resolveRequests.length = 0
    otherRequests.length = 0
    answer = null
    errorSpy = vi.spyOn(logger, 'error')
    warnSpy = vi.spyOn(logger, 'warn')
    agent = mainRpcTestSeams.createAgent(new MessageQueue(), new TaskLifecycle())
    reconcile = vi.spyOn(agent, 'reconcileChannelIdentity')
    mainRpcTestSeams.setAgent(agent)
  })

  afterEach(async () => {
    mainRpcTestSeams.setAgent(null)
    mainRpcTestSeams.setMessageQueue(null)
    reconcile.mockRestore()
    await agent.stop()
    config.serverPort = origServerPort
    errorSpy.mockRestore()
    warnSpy.mockRestore()
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  function scopeLines(): unknown[] {
    return errorSpy.mock.calls.filter(call => call[1] === SCOPE_LINE).map(call => call[0])
  }

  function warnLines(message: string): unknown[] {
    return warnSpy.mock.calls.filter(call => call[1] === message).map(call => call[0])
  }

  function expectOneResolveRequestForTheSender(asked: { channelProfile: boolean }): void {
    expect(resolveRequests).toHaveLength(1)
    expect(Object.keys(resolveRequests[0] as object).includes('includeChannelProfile')).toBe(
      asked.channelProfile
    )
    expect(resolveRequests[0]).toMatchObject({
      providerIdentity: {
        medium: 'slack',
        providerUserId: 'U_IDENTITY',
        providerWorkspaceId: 'T_IDENTITY',
        providerChannelId: 'C_IDENTITY',
      },
    })
  }

  async function brokerErrorFor(caseName: string): Promise<unknown> {
    answer = recordedAnswer(caseName)
    const client = new WorkflowBrokerClient(key => process.env[key], {
      getWorkflowControlToken: async () => CONTROL_TOKEN,
    })
    try {
      await client.request(RESOLVE_PATH, { method: 'POST', body: JSON.stringify({}) })
    } catch (error) {
      return error
    }
    throw new Error(`The recorded "${caseName}" answer did not make the client throw`)
  }

  it('a 403 missing-scope answer is a configuration failure', async () => {
    const error = await brokerErrorFor(MISSING_SCOPE)

    // Witness: the real client threw the broker error for the recorded 403.
    expect(error).toBeInstanceOf(WorkflowBrokerRequestError)
    expect((error as WorkflowBrokerRequestError).status).toBe(403)
    expect((error as WorkflowBrokerRequestError).code).toBe('lookup_permission_missing')
    expect(resolveRequests).toHaveLength(1)

    expect(classifyAuthorizationFailureDetailed(error)).toBe('configuration')
  })

  it('other statuses and codes keep their class', async () => {
    const recorded: Array<[string, string]> = [
      ['sender whose email matches no user', 'account_unresolved'],
      ['caller that does not own the receiving host', 'channel_access_denied'],
      ['matched user without access to the receiving channel', 'channel_access_denied'],
      ['trace binding naming another host than the caller', 'error'],
      ['slack lookup provider failure', 'error'],
    ]
    for (const [caseName, expected] of recorded) {
      resolveRequests.length = 0
      const error = await brokerErrorFor(caseName)
      expect(error).toBeInstanceOf(WorkflowBrokerRequestError)
      expect(resolveRequests).toHaveLength(1)
      expect([caseName, classifyAuthorizationFailureDetailed(error)]).toEqual([caseName, expected])
    }

    // The missing-scope code under another status, and 403 under another code.
    const built: Array<[unknown, string]> = [
      [new WorkflowBrokerRequestError(404, 'lookup_permission_missing', 'x'), 'error'],
      [new WorkflowBrokerRequestError(500, 'lookup_permission_missing', 'x'), 'error'],
      [new WorkflowBrokerRequestError(502, 'lookup_permission_missing', 'x'), 'error'],
      [new WorkflowBrokerRequestError(403, 'medium_account_not_found', 'x'), 'error'],
      [new WorkflowBrokerRequestError(403, null, 'x'), 'error'],
      [new Error('lookup_permission_missing'), 'error'],
    ]
    for (const [error, expected] of built) {
      expect(classifyAuthorizationFailureDetailed(error)).toBe(expected)
    }

    // The two-way classifier main uses keeps a missing scope as 'error'.
    const missingScope = await brokerErrorFor(MISSING_SCOPE)
    expect(classifyAuthorizationFailure(missingScope)).toBe('error')
    expect(
      classifyAuthorizationFailure(await brokerErrorFor('sender whose email matches no user'))
    ).toBe('unresolved')
  })

  it('a configuration failure logs the scope and sends no notice', async () => {
    answer = recordedAnswer(MISSING_SCOPE)

    await expect(
      handleProviderMessageAuthorization({ providerIdentity: identity })
    ).resolves.toEqual({ authorized: false, reason: 'error' })

    // Witness: the recorded 403 reached the handler through one real request.
    expectOneResolveRequestForTheSender({ channelProfile: false })
    expect(scopeLines()).toEqual([SCOPE_LINE_FIELDS])
    expect(warnLines('[Main] Provider message authorization failed closed ():')).toEqual([])
    expect(reconcile).not.toHaveBeenCalled()

    // The same handler and agent reconcile a refused sender, so the absence
    // above is the missing-scope branch, not a missing agent.
    resolveRequests.length = 0
    answer = recordedAnswer('sender whose email matches no user')
    await expect(
      handleProviderMessageAuthorization({ providerIdentity: identity })
    ).resolves.toEqual({ authorized: false, reason: 'unresolved', noticeReason: 'no_match' })
    expectOneResolveRequestForTheSender({ channelProfile: false })
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(scopeLines()).toHaveLength(1)
    // Any other class keeps the site's own warn.
    expect(warnLines('[Main] Provider message authorization failed closed ():')).toEqual([
      expect.objectContaining({ reason: 'unresolved' }),
    ])
  })

  describe('each of the seven log sites logs a configuration failure at error level', () => {
    async function startRpc(): Promise<{ baseUrl: string; stop(): Promise<void> }> {
      config.serverPort = 0
      const queue = new MessageQueue()
      const lifecycle = new TaskLifecycle()
      queue.setLifecycle(lifecycle)
      mainRpcTestSeams.setMessageQueue(queue)
      mainRpcTestSeams.setTaskLifecycle(lifecycle)
      const started = await mainRpcTestSeams.startRPCServer()
      const address = (started as unknown as { server: http.Server }).server.address()
      if (!address || typeof address === 'string') throw new Error('Expected a TCP port')
      return { baseUrl: `http://127.0.0.1:${address.port}`, stop: () => started.stop() }
    }

    const edgeHeaders = (): Record<string, string> => ({
      'content-type': 'application/json',
      'x-clerum-edge-caller': 'channel-reader',
      'x-clerum-edge-host-ref': config.hostName,
      'x-clerum-edge-channel-type': 'slack',
      'x-clerum-edge-channel-id': 'C_IDENTITY',
      'x-clerum-edge-sender': 'U_IDENTITY',
    })

    it('admission of an incoming message', async () => {
      const rpc = await startRpc()
      try {
        answer = recordedAnswer(MISSING_SCOPE)

        const res = await fetch(`${rpc.baseUrl}/v1/runtime/messages`, {
          method: 'POST',
          headers: edgeHeaders(),
          body: JSON.stringify({
            content: 'What is on my list today?',
            channelType: 'slack',
            channelId: 'C_IDENTITY',
            sender: 'U_IDENTITY',
            timestamp: new Date().toISOString(),
            messageId: 'msg-identity-admission',
            hostRef: config.hostName,
            providerIdentity: identity,
          }),
        })
        const body = await res.json()

        expect(body).toMatchObject({
          success: false,
          error: { code: 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE', retryable: true },
        })
        expectOneResolveRequestForTheSender({ channelProfile: false })
        expect(otherRequests).toEqual([])
        expect(scopeLines()).toEqual([SCOPE_LINE_FIELDS])
        expect(
          warnLines(
            '[Main] Transient error resolving external-channel sender identity before admission:'
          )
        ).toEqual([])
        expect(reconcile).not.toHaveBeenCalled()
      } finally {
        await rpc.stop()
      }
    })

    it('task result poll', async () => {
      const rpc = await startRpc()
      const taskId = '33333333-3333-4333-8333-333333333333'
      const results = (agent as unknown as { pendingTaskResults: ResultStore<PendingTaskEntry> })
        .pendingTaskResults
      try {
        results.set(taskId, {
          status: 'completed',
          response: 'RESULT-HELD-FOR-THE-LINKED-USER',
          model: 'fixture-model',
          storedAt: Date.now(),
          source: { channelType: 'slack', channelId: 'C_IDENTITY', sender: 'U_IDENTITY' },
          linkedUserId: MEMBER_U,
          providerIdentity: identity,
        })
        answer = recordedAnswer(MISSING_SCOPE)

        const res = await fetch(`${rpc.baseUrl}/v1/runtime/tasks/${taskId}/result`, {
          headers: edgeHeaders(),
        })
        const body = await res.json()

        expect(body).toEqual({ success: true, status: 'pending' })
        expect(results.get(taskId)?.response).toBe('RESULT-HELD-FOR-THE-LINKED-USER')
        expectOneResolveRequestForTheSender({ channelProfile: false })
        expect(scopeLines()).toEqual([SCOPE_LINE_FIELDS])
        expect(
          warnLines('[Main] Transient error verifying identity for task result poll:')
        ).toEqual([])
        expect(reconcile).not.toHaveBeenCalled()
      } finally {
        results.delete(taskId)
        await rpc.stop()
      }
    })

    it('provider message authorization', async () => {
      answer = recordedAnswer(MISSING_SCOPE)

      await expect(
        handleProviderMessageAuthorization({ providerIdentity: identity })
      ).resolves.toEqual({ authorized: false, reason: 'error' })

      expectOneResolveRequestForTheSender({ channelProfile: false })
      expect(scopeLines()).toEqual([SCOPE_LINE_FIELDS])
      expect(warnLines('[Main] Provider message authorization failed closed ():')).toEqual([])
    })

    it('channel attachment ingest', async () => {
      const insertAttachment = vi.fn()
      const handler = createChannelAttachmentIngestHandler({
        store: { isAvailable: () => true } as never,
        insertAttachment,
        sessionStoreMode: 'sqlite',
      })
      answer = recordedAnswer(MISSING_SCOPE)

      const out = await handler({
        metadata: {
          channelType: 'slack',
          channelId: 'C_IDENTITY',
          sender: 'U_IDENTITY',
          messageId: 'msg-identity-ingest',
          providerIdentity: identity,
          providerAttachmentId: 'F_IDENTITY',
          filename: 'notes.txt',
          declaredMediaType: 'text/plain',
        },
        stream: (async function* () {
          yield Buffer.from('notes')
        })() as unknown as NodeJS.ReadableStream,
        caller: { caller: 'channel-reader', hostRef: 'agents/identity-host' },
      })

      expect(out).toEqual({
        status: 503,
        body: {
          ok: false,
          error: {
            code: 'identity_check_unavailable',
            message: 'Unable to verify sender identity',
            retryable: true,
          },
        },
      })
      expectOneResolveRequestForTheSender({ channelProfile: false })
      expect(insertAttachment).not.toHaveBeenCalled()
      expect(scopeLines()).toEqual([SCOPE_LINE_FIELDS])
      expect(
        warnLines('Transient error resolving linked user for channel attachment ingest')
      ).toEqual([])
    })

    function buildChannelTaskRun(): {
      task: Task
      deps: TaskExecutorDeps
      onFail: ReturnType<typeof vi.fn>
      onComplete: ReturnType<typeof vi.fn>
      llmCalls: unknown[]
    } {
      const llmCalls: unknown[] = []
      const provider = {
        getProviderType: () => 'openai',
        classifyError: () => ({
          code: 'LLM_UNKNOWN_ERROR' as never,
          retryable: false,
          message: 'unit classification',
        }),
        completeSingleTurn: async () => {
          throw new Error('Unexpected plain completion')
        },
        completeSingleTurnWithTools: async (messages: unknown) => {
          llmCalls.push(messages)
          return {
            content: 'Here is the answer.',
            tool_calls: null,
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            finish_reason: FinishReason.Stop,
          }
        },
      } as unknown as SingleTurnProvider
      const task: Task = {
        id: '22222222-2222-4222-8222-222222222222',
        source: 'channel',
        status: 'pending',
        priority: 'normal',
        createdAt: new Date(),
        admittedLinkedUserId: MEMBER_U,
        sourceMessage: {
          sender: 'U_IDENTITY',
          content: 'What is on my list today?',
          channelType: 'slack',
          channelId: 'C_IDENTITY',
          messageId: 'msg-identity-task',
          timestamp: new Date().toISOString(),
          hostRef: 'identity-host',
          providerIdentity: identity,
        },
        conversationHistory: [
          { role: 'user', content: 'What is on my list today?', timestamp: new Date() },
        ],
        responseCallback: vi.fn(async () => {}),
      }
      const lifecycle = new TaskLifecycle()
      lifecycle.register(task)
      const onFail = vi.fn()
      const onComplete = vi.fn()
      const deps: TaskExecutorDeps = {
        conversationManager: new ConversationManager(),
        llmProvider: provider,
        mcpManager: null,
        workspaceService: undefined,
        modelName: 'fixture-model',
        approvalConfig: { defaultPolicy: 'channel_users', channels: {} },
        agentNameProvider: () => undefined,
        approvalConfigProvider: () => ({
          effective: deps.approvalConfig,
          hostSpec: deps.approvalConfig,
          hostLoaded: true,
        }),
        config: {
          maxTaskDuration: 300_000,
          maxToolCallsPerTask: 10,
          autoStart: true,
          taskDelay: 0,
          approvalTimeout: 300_000,
        },
        coreEvents: new SimpleEventEmitter(),
        cronScheduler: null,
        taskLifecycle: lifecycle,
        onApprovalNeeded: vi.fn(),
        onComplete,
        onFail,
        dynamicEnvProvider: () => ({}),
      }
      return { task, deps, onFail, onComplete, llmCalls }
    }

    it('pre-session check of a channel task', async () => {
      const { task, deps, onFail, onComplete, llmCalls } = buildChannelTaskRun()
      answer = recordedAnswer(MISSING_SCOPE)

      await new TaskExecutor(task, deps).run()

      expect(onFail).toHaveBeenCalledTimes(1)
      expect(onFail.mock.calls[0]![1]).toMatchObject({
        code: 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE',
        retryable: true,
      })
      expectOneResolveRequestForTheSender({ channelProfile: true })
      expect(onComplete).not.toHaveBeenCalled()
      expect(llmCalls).toHaveLength(0)
      expect(scopeLines()).toEqual([SCOPE_LINE_FIELDS])
      expect(
        warnLines('Transient error resolving external channel identity before session load')
      ).toEqual([])
    })

    it('workflow result request', async () => {
      const rpc = await startRpc()
      const requestLatestResult = async (): Promise<unknown> => {
        const res = await fetch(`${rpc.baseUrl}/v1/runtime/workflow-results/latest`, {
          method: 'POST',
          headers: edgeHeaders(),
          body: JSON.stringify({
            workflowName: 'weekly-report',
            providerIdentity: identity,
            source: {
              channelType: 'slack',
              channelId: 'C_IDENTITY',
              sender: 'U_IDENTITY',
              messageId: 'msg-identity-workflow-result',
              timestamp: new Date().toISOString(),
            },
          }),
        })
        return res.json()
      }
      const siteWarn = '[Main] Provider workflow result access failed closed:'
      try {
        answer = recordedAnswer(MISSING_SCOPE)

        expect(await requestLatestResult()).toMatchObject({
          success: false,
          error: { code: 'WORKFLOW_RESULT_UNAUTHORIZED' },
        })
        expectOneResolveRequestForTheSender({ channelProfile: false })
        expect(scopeLines()).toEqual([SCOPE_LINE_FIELDS])
        expect(warnLines(siteWarn)).toEqual([])

        // Any other class keeps the site's own warn.
        resolveRequests.length = 0
        answer = recordedAnswer('slack lookup provider failure')
        expect(await requestLatestResult()).toMatchObject({
          success: false,
          error: { code: 'WORKFLOW_RESULT_UNAUTHORIZED' },
        })
        expectOneResolveRequestForTheSender({ channelProfile: false })
        expect(warnLines(siteWarn)).toEqual([{ err: expect.any(WorkflowBrokerRequestError) }])
        expect(scopeLines()).toHaveLength(1)
      } finally {
        await rpc.stop()
      }
    })

    it('tool-time caller context of a channel task', async () => {
      type CallerContextView = {
        prepareChannelWorkflowCallerContext(): Promise<unknown>
        workflowAccessDeniedReason: string | null
      }
      const siteWarn = 'Provider workflow identity resolution failed'
      const first = buildChannelTaskRun()
      const view = new TaskExecutor(first.task, first.deps) as unknown as CallerContextView
      answer = recordedAnswer(MISSING_SCOPE)

      await expect(view.prepareChannelWorkflowCallerContext()).resolves.toBeNull()

      expectOneResolveRequestForTheSender({ channelProfile: false })
      expect(view.workflowAccessDeniedReason).toBe('unverified_provider_identity')
      expect(scopeLines()).toEqual([SCOPE_LINE_FIELDS])
      expect(warnLines(siteWarn)).toEqual([])

      // Any other class keeps the site's own warn.
      resolveRequests.length = 0
      const second = buildChannelTaskRun()
      const secondView = new TaskExecutor(second.task, second.deps) as unknown as CallerContextView
      answer = recordedAnswer('slack lookup provider failure')

      await expect(secondView.prepareChannelWorkflowCallerContext()).resolves.toBeNull()

      expectOneResolveRequestForTheSender({ channelProfile: false })
      expect(secondView.workflowAccessDeniedReason).toBe('unverified_provider_identity')
      expect(warnLines(siteWarn)).toEqual([
        { taskId: second.task.id, err: expect.any(WorkflowBrokerRequestError) },
      ])
      expect(scopeLines()).toHaveLength(1)
    })
  })
})
