/**
 * The three mcp-host callers of the resolve client, fed the control-api resolve
 * answers recorded in tests/contracts/control-api-resolve-response-bodies.json.
 *
 * A local HTTP server at the resolve client's base URL serves each recorded
 * status and body unchanged, and the real client parses it (no mock of the
 * client module). Each caller maps a refusal its own way:
 * - the provider workflow result request answers WORKFLOW_RESULT_UNAUTHORIZED,
 *   not retryable, for every refusal;
 * - the pre-session check of a channel task completes with the access-denied
 *   text when the answer refuses the sender (404, 403 access denied), and fails
 *   retryably with CHANNEL_IDENTITY_CHECK_UNAVAILABLE for every other refusal;
 * - the caller context a task prepares when it resumes on a fresh executor
 *   (a cold resume) denies workflow access for every refusal and never fails
 *   the task.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { resolve } from 'node:path'
import { TaskExecutor, type TaskExecutorDeps } from '../agent/taskExecutor'
import { config } from '../config'
import { ConversationManager } from '../core/conversation/conversation'
import { SimpleEventEmitter } from '../core/orchestration/eventEmitter'
import { FinishReason } from '../core/types'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../llm/types'
import { mainRpcTestSeams } from '../main'
import { MessageQueue } from '../queue/messageQueue'
import type { Task } from '../queue/types'
import type { ProviderIdentity } from '../server/types'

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

const RESOLVE_PATH = '/api/v1/workflow-approval-mediums/resolve'
const MEMBER_U = '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01'
const SLACK_ACCESS_DENIED =
  'Could not verify this Slack workspace conversation for workflow access.'

const SENDER_REFUSED = [
  'sender whose email matches no user',
  'matched user without access to the receiving channel',
] as const
const LOOKUP_UNAVAILABLE = [
  'bot token without the email lookup scope',
  'slack lookup provider failure',
] as const
const EVERY_REFUSAL = [...SENDER_REFUSED, ...LOOKUP_UNAVAILABLE]

const identity: ProviderIdentity = {
  medium: 'slack',
  providerUserId: 'U_CALLERS',
  providerWorkspaceId: 'T_CALLERS',
  providerChannelId: 'C_CALLERS',
  providerChannelType: 'channel',
  providerEventId: 'evt-callers',
  providerTarget: {
    hostRef: 'agents/callers-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'callers-slack-a',
  },
}

describe('resolve client callers over the recorded resolve answers', () => {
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

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        if (req.url !== RESOLVE_PATH || !answer) {
          otherRequests.push(`${req.method} ${req.url}`)
          res.writeHead(599, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'unexpected_request_in_callers_test' }))
          return
        }
        resolveRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        res.writeHead(answer.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer.body))
      })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-resolve-callers-'))
  })

  afterAll(async () => {
    await new Promise<void>(done => server.close(() => done()))
    await fs.rm(stateDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    const { port } = server.address() as AddressInfo
    process.env.MCP_HOST_GATEWAY_URL = `http://127.0.0.1:${port}`
    process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN = 'fixture-workflow-control-token'
    process.env.MCP_HOST_RUNTIME_AUTH_STATE_DIR = stateDir
    delete process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE
    delete process.env.MCP_HOST_RUNTIME_ACCESS_TOKEN
    delete process.env.MCP_HOST_RUNTIME_REFRESH_TOKEN
    resolveRequests.length = 0
    otherRequests.length = 0
    answer = null
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  function expectOneResolveRequestForTheSender(): void {
    expect(resolveRequests).toHaveLength(1)
    expect(resolveRequests[0]).toMatchObject({
      providerIdentity: {
        medium: 'slack',
        providerUserId: 'U_CALLERS',
        providerWorkspaceId: 'T_CALLERS',
        providerChannelId: 'C_CALLERS',
      },
    })
  }

  describe('provider workflow result request', () => {
    const origServerPort = config.serverPort
    let baseUrl = ''
    let rpcServer: { stop(): Promise<void> } | null = null
    let agent: ReturnType<typeof mainRpcTestSeams.createAgent> | null = null

    beforeEach(async () => {
      config.serverPort = 0
      const queue = new MessageQueue()
      const lifecycle = new TaskLifecycle()
      queue.setLifecycle(lifecycle)
      agent = mainRpcTestSeams.createAgent(queue, lifecycle)
      mainRpcTestSeams.setAgent(agent)
      mainRpcTestSeams.setMessageQueue(queue)
      mainRpcTestSeams.setTaskLifecycle(lifecycle)
      const started = await mainRpcTestSeams.startRPCServer()
      rpcServer = started
      const address = (started as unknown as { server: http.Server }).server.address()
      if (!address || typeof address === 'string') throw new Error('Expected a TCP port')
      baseUrl = `http://127.0.0.1:${address.port}`
    })

    afterEach(async () => {
      await rpcServer?.stop()
      rpcServer = null
      mainRpcTestSeams.setAgent(null)
      mainRpcTestSeams.setMessageQueue(null)
      await agent?.stop()
      agent = null
      config.serverPort = origServerPort
    })

    async function requestLatestResult(): Promise<{ status: number; body: any }> {
      const res = await fetch(`${baseUrl}/v1/runtime/workflow-results/latest`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-clerum-edge-caller': 'channel-reader',
          'x-clerum-edge-host-ref': config.hostName,
          'x-clerum-edge-channel-type': 'slack',
          'x-clerum-edge-channel-id': 'C_CALLERS',
          'x-clerum-edge-sender': 'U_CALLERS',
        },
        body: JSON.stringify({
          workflowName: 'weekly-report',
          providerIdentity: identity,
          source: {
            channelType: 'slack',
            channelId: 'C_CALLERS',
            sender: 'U_CALLERS',
            messageId: 'msg-callers',
            timestamp: new Date().toISOString(),
          },
        }),
      })
      return { status: res.status, body: await res.json() }
    }

    it.each(EVERY_REFUSAL)(
      'a %s answer is WORKFLOW_RESULT_UNAUTHORIZED and not retryable',
      async caseName => {
        answer = recordedAnswer(caseName)

        const { body } = await requestLatestResult()

        expect(body).toMatchObject({
          success: false,
          error: { code: 'WORKFLOW_RESULT_UNAUTHORIZED', retryable: false },
        })
        // Witness: the recorded answer reached the caller through one real request,
        // and the refusal stopped it before any workflow request.
        expectOneResolveRequestForTheSender()
        expect(otherRequests).toEqual([])
      }
    )

    it('a first email match passes the caller check and goes on to the workflow request', async () => {
      answer = recordedAnswer('first email match')

      const { body } = await requestLatestResult()

      expectOneResolveRequestForTheSender()
      expect(body?.error?.code).not.toBe('WORKFLOW_RESULT_UNAUTHORIZED')
      expect(otherRequests.length).toBeGreaterThan(0)
    })
  })

  function buildExecutor(opts: { admittedLinkedUserId?: string } = {}) {
    const llmCalls: unknown[] = []
    const provider: SingleTurnProvider = {
      getProviderType: () => 'openai',
      classifyError: () => ({
        code: 'LLM_UNKNOWN_ERROR' as never,
        retryable: false,
        message: 'unit classification',
      }),
      completeSingleTurn: async () => {
        throw new Error('Unexpected plain completion')
      },
      completeSingleTurnWithTools: async messages => {
        llmCalls.push(messages)
        return {
          content: 'Here is the answer.',
          tool_calls: null,
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          finish_reason: FinishReason.Stop,
        }
      },
    } as SingleTurnProvider
    const responses: string[] = []
    const task: Task = {
      id: '22222222-2222-4222-8222-222222222222',
      source: 'channel',
      status: 'pending',
      priority: 'normal',
      createdAt: new Date(),
      ...(opts.admittedLinkedUserId ? { admittedLinkedUserId: opts.admittedLinkedUserId } : {}),
      sourceMessage: {
        sender: 'U_CALLERS',
        content: 'What is on my list today?',
        channelType: 'slack',
        channelId: 'C_CALLERS',
        messageId: 'msg-callers',
        timestamp: new Date().toISOString(),
        hostRef: 'callers-host',
        providerIdentity: identity,
      },
      conversationHistory: [
        { role: 'user', content: 'What is on my list today?', timestamp: new Date() },
      ],
      responseCallback: vi.fn(async (result: { response?: string }) => {
        responses.push(String(result.response))
      }),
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
    return { executor: new TaskExecutor(task, deps), task, onFail, onComplete, llmCalls, responses }
  }

  describe('pre-session check of a channel task', () => {
    it.each(SENDER_REFUSED)(
      'a %s answer completes with the access-denied text and never reaches the model',
      async caseName => {
        answer = recordedAnswer(caseName)
        const run = buildExecutor({ admittedLinkedUserId: MEMBER_U })

        await run.executor.run()

        expectOneResolveRequestForTheSender()
        expect(run.onComplete).toHaveBeenCalledTimes(1)
        expect(run.responses).toHaveLength(1)
        expect(run.responses[0]).toContain(SLACK_ACCESS_DENIED)
        expect(run.onFail).not.toHaveBeenCalled()
        expect(run.llmCalls).toHaveLength(0)
      }
    )

    it.each(LOOKUP_UNAVAILABLE)(
      'a %s answer fails retryably with CHANNEL_IDENTITY_CHECK_UNAVAILABLE and never reaches the model',
      async caseName => {
        answer = recordedAnswer(caseName)
        const run = buildExecutor({ admittedLinkedUserId: MEMBER_U })

        await run.executor.run()

        expectOneResolveRequestForTheSender()
        expect(run.onFail).toHaveBeenCalledTimes(1)
        expect(run.onFail.mock.calls[0]![1]).toMatchObject({
          code: 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE',
          retryable: true,
        })
        expect(run.onComplete).not.toHaveBeenCalled()
        expect(run.responses).toEqual([])
        expect(run.llmCalls).toHaveLength(0)
      }
    )

    it('a first email match for the admitted user reaches the model', async () => {
      answer = recordedAnswer('first email match')
      const run = buildExecutor({ admittedLinkedUserId: MEMBER_U })

      await run.executor.run()

      expectOneResolveRequestForTheSender()
      expect(run.llmCalls.length).toBeGreaterThan(0)
      expect(run.onFail).not.toHaveBeenCalled()
      expect(run.onComplete).toHaveBeenCalledTimes(1)
      expect(run.responses).toEqual(['Here is the answer.'])
    })
  })

  // A task resumed on a fresh executor (a cold resume) has no caller context
  // yet, so its tool registry asks prepareChannelWorkflowCallerContext for one
  // (taskExecutor.ts createToolRegistry). The call below is that call.
  describe('caller context prepared on a cold resume', () => {
    type ColdResumeView = {
      prepareChannelWorkflowCallerContext(): Promise<unknown>
      workflowAccessDeniedReason: string | null
      workflowAccessDeniedResponse: string | null
    }

    it.each(EVERY_REFUSAL)(
      'a %s answer denies workflow access as an unverified identity and does not fail the task',
      async caseName => {
        answer = recordedAnswer(caseName)
        const run = buildExecutor({ admittedLinkedUserId: MEMBER_U })
        const view = run.executor as unknown as ColdResumeView

        await expect(view.prepareChannelWorkflowCallerContext()).resolves.toBeNull()

        expectOneResolveRequestForTheSender()
        expect(view.workflowAccessDeniedReason).toBe('unverified_provider_identity')
        expect(view.workflowAccessDeniedResponse).toContain(SLACK_ACCESS_DENIED)
        expect(run.onFail).not.toHaveBeenCalled()
      }
    )

    it('a first email match returns the live caller context and clears any denial', async () => {
      answer = recordedAnswer('first email match')
      const run = buildExecutor({ admittedLinkedUserId: MEMBER_U })
      const view = run.executor as unknown as ColdResumeView

      await expect(view.prepareChannelWorkflowCallerContext()).resolves.toMatchObject({
        targetUserId: MEMBER_U,
      })

      expectOneResolveRequestForTheSender()
      expect(view.workflowAccessDeniedReason).toBeNull()
      expect(view.workflowAccessDeniedResponse).toBeNull()
    })
  })
})
