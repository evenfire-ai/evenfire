import { afterEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { createProgressStream } from '../progressClient'
import { RPCClient, TaskResultHttpError } from '../rpcClient'
import { TASK_NO_LONGER_AVAILABLE_TEXT } from '../sendErrorText'
import type { ChannelAdapter, Message } from '../types'

interface CapturedStream {
  taskId: string
  close: ReturnType<typeof vi.fn>
  onSuspended: (data: {
    taskId: string
    requestId: string
    toolName: string
    displayName: string
    reason: string
  }) => Promise<void> | void
  onTerminal: (data: {
    taskId: string
    status: 'completed' | 'failed' | 'cancelled'
    error?: { message: string }
  }) => Promise<void> | void
  onError: (error: string) => Promise<void> | void
  onProgress: (steps: []) => void
}

const streamControl = vi.hoisted(() => ({
  calls: [] as CapturedStream[],
}))

vi.mock('../progressClient', () => ({
  createProgressStream: vi.fn(
    (options: {
      taskId: string
      onSuspended: CapturedStream['onSuspended']
      onTerminal: CapturedStream['onTerminal']
      onError: CapturedStream['onError']
      onProgress: CapturedStream['onProgress']
    }) => {
      const close = vi.fn()
      streamControl.calls.push({
        taskId: options.taskId,
        close,
        onProgress: options.onProgress,
        onSuspended: options.onSuspended,
        onTerminal: options.onTerminal,
        onError: options.onError,
      })
      return {
        close,
        get steps() {
          return []
        },
      }
    }
  ),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

function makeStubAdapter(
  channelType: 'telegram' | 'slack' | 'teams' = 'telegram',
  overrides: Partial<ChannelAdapter> = {}
): ChannelAdapter {
  return {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'status-msg-1'),
    editMessage: vi.fn(async () => undefined),
    sendEphemeral: vi.fn(async () => undefined),
    ...overrides,
  }
}

function makeRpc(overrides: Partial<NonNullable<ChannelReaderOptions['rpcClient']>> = {}) {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => ({
      success: true,
      status: 'pending' as const,
      taskId: 'task-1',
    })),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => ({
      success: true,
      status: 'completed' as const,
      response: 'ok',
    })),
    sendApproval: vi.fn(async () => ({ success: true })),
    sendDenial: vi.fn(async () => ({ success: true })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({ ok: true as const, accountId: 'a1' })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
    ...overrides,
  }
}

function makeTelegramMessage(id: string, content = 'save file'): Message {
  return {
    channelType: 'telegram',
    channelId: '111222',
    sender: '123456',
    content,
    timestamp: new Date(),
    messageId: `msg-${id}`,
    providerIdentity: {
      medium: 'telegram',
      providerUserId: '123456',
      providerWorkspaceId: null,
      providerChannelId: '111222',
      providerEventId: `telegram:111222:${id}`,
    },
  }
}

function makeWebhookMessage(
  channelType: 'slack' | 'teams',
  id: string,
  content = 'run it'
): Message {
  return {
    channelType,
    channelId: 'C1',
    sender: 'U1',
    content,
    timestamp: new Date(),
    messageId: `1700.${id}`,
    providerIdentity: {
      medium: channelType,
      providerUserId: 'U1',
      providerWorkspaceId: 'T1',
      providerChannelId: 'C1',
      providerEventId: `${channelType}:T1:C1:${id}`,
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function pendingApprovalCount(reader: ChannelReader): number {
  return (reader as unknown as { pendingApprovals: Map<string, unknown> }).pendingApprovals.size
}

/** One T-GONE edit, after `stream.close`, naming neither the prompt nor the tool (S718, S732). */
function expectSingleGoneEditAfterClose(
  adapter: ChannelAdapter,
  stream: CapturedStream,
  ...forbidden: string[]
): void {
  const edit = vi.mocked(adapter.editMessage)
  expect(edit).toHaveBeenCalledTimes(1)
  expect(edit.mock.calls[0]?.[2]).toBe(TASK_NO_LONGER_AVAILABLE_TEXT)
  for (const text of forbidden) expect(TASK_NO_LONGER_AVAILABLE_TEXT).not.toContain(text)
  expect(stream.close).toHaveBeenCalledTimes(1)
  expect(stream.close.mock.invocationCallOrder[0]).toBeLessThan(edit.mock.invocationCallOrder[0]!)
}

async function startLoopbackServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      handler(req, res, Buffer.concat(chunks).toString('utf8'))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address() as AddressInfo
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` }
}

afterEach(() => {
  streamControl.calls.length = 0
  vi.mocked(createProgressStream).mockClear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Approval revocation stream handling and HTTP loopback contracts (BR-01 / BR-T2)', () => {
  it('T-BR01-a · onSuspended aborts on TaskResultHttpError 404/403 without prompt disclosure', async () => {
    for (const status of [404, 403] as const) {
      streamControl.calls.length = 0
      const adapter = makeStubAdapter('telegram')
      const getTaskResult = vi.fn(async () => {
        throw new TaskResultHttpError(status, `Failed to get task result: ${status}`)
      })
      const rpc = makeRpc({
        sendMessage: vi.fn(async () => ({
          success: true,
          status: 'pending' as const,
          taskId: `task-${status}`,
        })),
        getTaskResult,
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([['telegram', adapter]]),
      })

      await reader.handleMessages([makeTelegramMessage(`revoked-${status}`)])
      const stream = streamControl.calls[0]!
      await stream.onSuspended({
        taskId: `task-${status}`,
        requestId: `req-${status}`,
        toolName: 'clerum__secret_tool',
        displayName: 'Secret Tool',
        reason: 'approval_required',
      })

      // D22-T2 (d). Liveness witness: getTaskResult was called once and the handler resolved.
      // Only 403/404 aborts: the bubble gets T-GONE, with no prompt text and no tool name.
      expect(getTaskResult).toHaveBeenCalledTimes(1)
      expectSingleGoneEditAfterClose(adapter, stream, 'clerum__secret_tool')
      expect(pendingApprovalCount(reader)).toBe(0)

      // Verify pendingApprovals is empty via real /approve command behavior
      await reader.handleMessages([makeTelegramMessage(`approve-${status}`, '/approve')])
      expect(rpc.sendApproval).not.toHaveBeenCalled()
      expect(adapter.sendMessage).toHaveBeenLastCalledWith(
        '111222',
        expect.stringContaining('No pending approval found'),
        `msg-approve-${status}`,
        undefined,
        undefined
      )
    }

    // Liveness witness: valid waiting_approval delivers prompt and populates pendingApprovals
    streamControl.calls.length = 0
    const liveAdapter = makeStubAdapter('telegram')
    const liveRpc = makeRpc({
      sendMessage: vi.fn(async () => ({
        success: true,
        status: 'pending' as const,
        taskId: 'task-live',
      })),
      getTaskResult: vi.fn(async () => ({
        success: true,
        status: 'waiting_approval' as const,
        approval: {
          taskId: 'task-live',
          requestId: 'req-live',
          userId: '123456',
          notification: 'Approve X',
        },
      })),
    })
    const liveReader = new ChannelReader({
      rpcClient: liveRpc,
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', liveAdapter]]),
    })
    await liveReader.handleMessages([makeTelegramMessage('live')])
    await streamControl.calls[0]!.onSuspended({
      taskId: 'task-live',
      requestId: 'req-live',
      toolName: 'clerum__live_tool',
      displayName: 'Live Tool',
      reason: 'approval_required',
    })
    expect(liveAdapter.editMessage).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(liveAdapter.editMessage).mock.calls[0]?.[2])).toContain('Approve X')
    await liveReader.handleMessages([makeTelegramMessage('live-approve', '/approve')])
    expect(liveRpc.sendApproval).toHaveBeenCalledTimes(1)

    // Genuine transient 500 error while !finalDelivered still preserves fallback prompt
    streamControl.calls.length = 0
    const errAdapter = makeStubAdapter('telegram')
    const errRpc = makeRpc({
      sendMessage: vi.fn(async () => ({
        success: true,
        status: 'pending' as const,
        taskId: 'task-500',
      })),
      getTaskResult: vi.fn(async () => {
        throw new TaskResultHttpError(500, 'Failed to get task result: 500')
      }),
    })
    const errReader = new ChannelReader({
      rpcClient: errRpc,
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', errAdapter]]),
    })
    await errReader.handleMessages([makeTelegramMessage('transient-500')])
    await streamControl.calls[0]!.onSuspended({
      taskId: 'task-500',
      requestId: 'req-500',
      toolName: 'clerum__fallback_tool',
      displayName: 'Fallback Tool',
      reason: 'approval_required',
    })
    expect(errAdapter.editMessage).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(errAdapter.editMessage).mock.calls[0]?.[2])).toContain(
      'clerum__fallback_tool'
    )
  })

  it('T-BR01-b · onSuspended aborts when finalDelivered flips before or during getTaskResult', async () => {
    let releaseSuspendedFetch!: () => void
    const suspendedFetchGate = new Promise<void>(resolve => {
      releaseSuspendedFetch = resolve
    })

    const adapter = makeStubAdapter('telegram')
    let callCount = 0
    const rpc = makeRpc({
      sendMessage: vi.fn(async () => ({
        success: true,
        status: 'pending' as const,
        taskId: 'task-race',
      })),
      getTaskResult: vi.fn(async () => {
        callCount += 1
        if (callCount === 1) {
          await suspendedFetchGate
          return { success: true, status: 'pending' as const }
        }
        return {
          success: true,
          status: 'completed' as const,
          response: 'Final terminal answer',
        }
      }),
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', adapter]]),
    })

    await reader.handleMessages([makeTelegramMessage('race')])
    const stream = streamControl.calls[0]!

    // Start onSuspended while its getTaskResult is suspended
    const suspendedPromise = stream.onSuspended({
      taskId: 'task-race',
      requestId: 'req-race',
      toolName: 'clerum__race_tool',
      displayName: 'Race Tool',
      reason: 'approval_required',
    })

    // Terminal completes while onSuspended is in flight -> sets finalDelivered = true
    await stream.onTerminal({ taskId: 'task-race', status: 'completed' })

    // Release onSuspended's getTaskResult -> must observe finalDelivered and NOT deliver prompt
    releaseSuspendedFetch()
    await suspendedPromise

    // Liveness witness: terminal response was delivered exactly once, no approval prompt emitted
    expect(adapter.editMessage).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(adapter.editMessage).mock.calls[0]?.[2])).toContain(
      'Final terminal answer'
    )

    // Subsequent onSuspended when finalDelivered is already true returns immediately without fetching
    const countBeforeLate = vi.mocked(rpc.getTaskResult).mock.calls.length
    await stream.onSuspended({
      taskId: 'task-race',
      requestId: 'req-late',
      toolName: 'clerum__late_tool',
      displayName: 'Late Tool',
      reason: 'approval_required',
    })
    expect(vi.mocked(rpc.getTaskResult).mock.calls.length).toBe(countBeforeLate)
    expect(adapter.editMessage).toHaveBeenCalledTimes(1)
  })

  it('T-BR01-c · deliverFinalResult cancelled aborts without Done and 403/404 aborts polling/onTerminal/onError', async () => {
    // Part (i): deliverFinalResult on `{ success: false, status: 'cancelled' }` does NOT send 'Done.'
    {
      streamControl.calls.length = 0
      const adapter = makeStubAdapter('telegram')
      const getTaskResult = vi
        .fn()
        .mockResolvedValueOnce({
          success: true,
          status: 'waiting_approval' as const,
          approval: {
            taskId: 'task-cancel',
            requestId: 'req-cancel',
            userId: '123456',
            notification: 'Approve cancel test',
          },
        })
        .mockResolvedValueOnce({
          success: false,
          status: 'cancelled' as const,
        })
      const rpc = makeRpc({
        sendMessage: vi.fn(async () => ({
          success: true,
          status: 'pending' as const,
          taskId: 'task-cancel',
        })),
        getTaskResult,
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([['telegram', adapter]]),
      })

      await reader.handleMessages([makeTelegramMessage('cancel')])
      const stream = streamControl.calls[0]!

      // Register pending approval first so we can prove clearPendingApprovalForTask cleared it
      await stream.onSuspended({
        taskId: 'task-cancel',
        requestId: 'req-cancel',
        toolName: 'tool_a',
        displayName: 'Tool A',
        reason: 'approval_required',
      })
      expect(adapter.editMessage).toHaveBeenCalledTimes(1)

      // Terminal arrives and deliverFinalResult fetches `{ success: false, status: 'cancelled' }`
      await stream.onTerminal({ taskId: 'task-cancel', status: 'completed' })

      // D22-T1 (a). Liveness witness: getTaskResult called twice (once suspended, once
      // terminal). The prompt, then exactly one 'Request cancelled.' edit, and no 'Done.'.
      expect(getTaskResult).toHaveBeenCalledTimes(2)
      expect(stream.close).toHaveBeenCalled()
      expect(adapter.editMessage).toHaveBeenCalledTimes(2)
      expect(vi.mocked(adapter.editMessage).mock.calls[1]?.[2]).toBe('Request cancelled.')
      expect(
        vi.mocked(adapter.editMessage).mock.calls.some(c => String(c[2]).includes('Done.'))
      ).toBe(false)
      expect(pendingApprovalCount(reader)).toBe(0)
      // A stream terminal `cancelled` that arrives next adds no edit.
      await stream.onTerminal({ taskId: 'task-cancel', status: 'cancelled' })
      expect(adapter.editMessage).toHaveBeenCalledTimes(2)

      // Pending approval was cleared
      await reader.handleMessages([makeTelegramMessage('cancel-check', '/approve')])
      expect(rpc.sendApproval).not.toHaveBeenCalled()
    }

    // Part (ii-a): onTerminal receiving TaskResultHttpError(404/403) aborts cleanly without 'Final response is still syncing.'
    for (const status of [404, 403] as const) {
      streamControl.calls.length = 0
      const adapter = makeStubAdapter('telegram')
      const getTaskResult = vi.fn(async () => {
        throw new TaskResultHttpError(status, `Failed to get task result: ${status}`)
      })
      const rpc = makeRpc({
        sendMessage: vi.fn(async () => ({
          success: true,
          status: 'pending' as const,
          taskId: `task-term-${status}`,
        })),
        getTaskResult,
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([['telegram', adapter]]),
      })
      await reader.handleMessages([makeTelegramMessage(`term-${status}`)])
      const stream = streamControl.calls[0]!
      await stream.onTerminal({ taskId: `task-term-${status}`, status: 'completed' })

      // D22-T2 (b). Witness: getTaskResult was called once and the handler resolved.
      expect(getTaskResult).toHaveBeenCalledTimes(1)
      expectSingleGoneEditAfterClose(adapter, stream)
    }

    // Part (ii-b): onError('task_not_found_or_expired') receiving 404/403 aborts cleanly without 'Still processing'
    for (const status of [404, 403] as const) {
      streamControl.calls.length = 0
      const adapter = makeStubAdapter('telegram')
      const getTaskResult = vi.fn(async () => {
        throw new TaskResultHttpError(status, `Failed to get task result: ${status}`)
      })
      const rpc = makeRpc({
        sendMessage: vi.fn(async () => ({
          success: true,
          status: 'pending' as const,
          taskId: `task-err-${status}`,
        })),
        getTaskResult,
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([['telegram', adapter]]),
      })
      await reader.handleMessages([makeTelegramMessage(`err-${status}`)])
      const stream = streamControl.calls[0]!
      await stream.onError('task_not_found_or_expired')

      // D22-T2 (c). Witness: getTaskResult was called once and the handler resolved.
      expect(getTaskResult).toHaveBeenCalledTimes(1)
      expectSingleGoneEditAfterClose(adapter, stream)
    }

    // Part (ii-c), D22-T2 (a): startResultPollingFallback (started automatically for slack)
    // stops on 403/404 without retrying and leaves T-GONE as the last edit, after a
    // progress edit still queued when the error arrives.
    for (const status of [404, 403] as const) {
      vi.useFakeTimers()
      streamControl.calls.length = 0
      const adapter = makeStubAdapter('slack')
      const getTaskResult = vi.fn(async () => {
        throw new TaskResultHttpError(status, `Failed to get task result: ${status}`)
      })
      const rpc = makeRpc({
        sendMessage: vi.fn(async () => ({
          success: true,
          status: 'pending' as const,
          taskId: 'task-poll-404',
        })),
        getTaskResult,
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([['slack', adapter]]),
      })
      await reader.handleMessages([
        {
          channelType: 'slack',
          channelId: 'C1',
          sender: 'U1',
          content: 'poll test',
          timestamp: new Date(),
          messageId: '1700.1',
          providerIdentity: {
            medium: 'slack',
            providerUserId: 'U1',
            providerWorkspaceId: 'T1',
            providerChannelId: 'C1',
            providerEventId: `slack:T1:C1:poll-${status}`,
          },
        },
      ])
      const stream = streamControl.calls[0]!
      if (status === 404) stream.onProgress([])

      // Advance past multiple poll intervals: must call getTaskResult ONCE and then stop
      await vi.advanceTimersByTimeAsync(10_000)

      expect(getTaskResult).toHaveBeenCalledTimes(1)
      const edits = vi.mocked(adapter.editMessage).mock.calls
      expect(edits).toHaveLength(status === 404 ? 2 : 1)
      expect(edits.at(-1)?.[2]).toBe(TASK_NO_LONGER_AVAILABLE_TEXT)
      expect(edits.filter(c => c[2] === TASK_NO_LONGER_AVAILABLE_TEXT)).toHaveLength(1)
      expect(stream.close).toHaveBeenCalledTimes(1)
      expect(stream.close.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(adapter.editMessage).mock.invocationCallOrder.at(-1)!
      )
      vi.useRealTimers()
    }

    // Liveness witness: transient 500 on onError('task_not_found_or_expired') DOES edit 'Still processing'
    {
      streamControl.calls.length = 0
      const adapter = makeStubAdapter('telegram')
      const rpc = makeRpc({
        sendMessage: vi.fn(async () => ({
          success: true,
          status: 'pending' as const,
          taskId: 'task-err-500',
        })),
        getTaskResult: vi.fn(async () => {
          throw new TaskResultHttpError(500, 'Failed to get task result: 500')
        }),
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([['telegram', adapter]]),
      })
      await reader.handleMessages([makeTelegramMessage('err-500')])
      const stream = streamControl.calls[0]!
      await stream.onError('task_not_found_or_expired')
      expect(adapter.editMessage).toHaveBeenCalledWith(
        '111222',
        'status-msg-1',
        expect.stringContaining('Still processing'),
        undefined
      )
    }
  })

  it('BR-T2 · real HTTP loopback RPCClient approval/denial 503 retryable retains vs 403 cancelled deletes pendingApprovals', async () => {
    let approveAttempt = 0
    let denyAttempt = 0
    let currentTaskResultStatus = 200
    let currentRequestId = 'req-http-1'
    let currentTaskId = 'task-http-1'

    const { server, baseUrl } = await startLoopbackServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/runtime/provider-messages/authorize') {
        res.statusCode = 200
        res.end(JSON.stringify({ authorized: true }))
        return
      }
      if (req.url?.startsWith('/v1/runtime/messages')) {
        res.statusCode = 200
        res.end(JSON.stringify({ success: true, status: 'pending', taskId: currentTaskId }))
        return
      }
      if (req.url?.startsWith('/v1/runtime/tasks/') && req.url.endsWith('/result')) {
        res.statusCode = currentTaskResultStatus
        if (currentTaskResultStatus === 200) {
          res.end(
            JSON.stringify({
              success: true,
              status: 'waiting_approval',
              approval: {
                taskId: currentTaskId,
                requestId: currentRequestId,
                userId: '123456',
                notification: `Approve ${currentRequestId}`,
              },
            })
          )
        } else {
          res.end(JSON.stringify({ error: 'Task not found' }))
        }
        return
      }
      if (req.url === '/v1/runtime/approvals/approve') {
        approveAttempt += 1
        if (approveAttempt === 1) {
          res.statusCode = 503
          res.end(
            JSON.stringify({
              success: false,
              error: 'identity_check_unavailable',
              retryable: true,
            })
          )
          return
        }
        if (approveAttempt === 2) {
          res.statusCode = 200
          res.end(JSON.stringify({ success: true }))
          return
        }
        // Attempt 3: permanent 403 cancelled
        res.statusCode = 403
        res.end(
          JSON.stringify({
            success: false,
            error: 'approval_identity_revoked',
            cancelled: true,
          })
        )
        return
      }
      if (req.url === '/v1/runtime/approvals/deny') {
        denyAttempt += 1
        if (denyAttempt === 1) {
          res.statusCode = 503
          res.end(
            JSON.stringify({
              success: false,
              error: 'identity_check_unavailable',
              retryable: true,
            })
          )
          return
        }
        if (denyAttempt === 2) {
          res.statusCode = 200
          res.end(JSON.stringify({ success: true }))
          return
        }
        // Attempt 3: permanent 403 cancelled
        res.statusCode = 403
        res.end(
          JSON.stringify({
            success: false,
            error: 'approval_identity_revoked',
            cancelled: true,
          })
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    try {
      const rpcClient = new RPCClient(baseUrl, { sleep: async () => undefined })

      // Verify real HTTP getTaskResult throws TaskResultHttpError with status 404
      currentTaskResultStatus = 404
      await expect(rpcClient.getTaskResult('missing-task')).rejects.toMatchObject({
        name: 'TaskResultHttpError',
        status: 404,
      })
      currentTaskResultStatus = 200

      const adapter = makeStubAdapter('telegram')
      const reader = new ChannelReader({
        rpcClient,
        notificationDeliveryClient: null,
        adapters: new Map([['telegram', adapter]]),
      })

      // 1. Approve flow: 503 retryable retains pendingApprovals; retry 200 clears it
      await reader.handleMessages([makeTelegramMessage('http-1', 'run tool 1')])
      await streamControl.calls[0]!.onSuspended({
        taskId: 'task-http-1',
        requestId: 'req-http-1',
        toolName: 'tool_1',
        displayName: 'Tool 1',
        reason: 'approval_required',
      })

      await reader.handleMessages([makeTelegramMessage('http-1-a1', '/approve')])
      expect(approveAttempt).toBe(1)
      expect(adapter.sendMessage).toHaveBeenLastCalledWith(
        '111222',
        expect.stringContaining('identity_check_unavailable'),
        'msg-http-1-a1',
        undefined,
        undefined
      )

      // Liveness witness: retry succeeds because pendingApprovals was retained on 503 retryable
      await reader.handleMessages([makeTelegramMessage('http-1-a2', '/approve')])
      expect(approveAttempt).toBe(2)
      expect(adapter.sendMessage).toHaveBeenLastCalledWith(
        '111222',
        expect.stringContaining('Approved. Processing...'),
        'msg-http-1-a2',
        undefined,
        undefined
      )

      // 2. Approve flow: 403 cancelled deletes pendingApprovals immediately
      currentTaskId = 'task-http-2'
      currentRequestId = 'req-http-2'
      await reader.handleMessages([makeTelegramMessage('http-2', 'run tool 2')])
      await streamControl.calls[1]!.onSuspended({
        taskId: 'task-http-2',
        requestId: 'req-http-2',
        toolName: 'tool_2',
        displayName: 'Tool 2',
        reason: 'approval_required',
      })
      await reader.handleMessages([makeTelegramMessage('http-2-a1', '/approve')])
      expect(approveAttempt).toBe(3)
      // Subsequent /approve finds NO pending approval because 403 cancelled deleted it
      await reader.handleMessages([makeTelegramMessage('http-2-a2', '/approve')])
      expect(approveAttempt).toBe(3)
      expect(adapter.sendMessage).toHaveBeenLastCalledWith(
        '111222',
        expect.stringContaining('No pending approval found'),
        'msg-http-2-a2',
        undefined,
        undefined
      )

      // 3. Deny flow: 503 retryable retains -> retry 200 clears -> next 403 cancelled deletes
      currentTaskId = 'task-http-3'
      currentRequestId = 'req-http-3'
      await reader.handleMessages([makeTelegramMessage('http-3', 'run tool 3')])
      await streamControl.calls[2]!.onSuspended({
        taskId: 'task-http-3',
        requestId: 'req-http-3',
        toolName: 'tool_3',
        displayName: 'Tool 3',
        reason: 'approval_required',
      })
      await reader.handleMessages([makeTelegramMessage('http-3-d1', '/deny')])
      expect(denyAttempt).toBe(1)
      await reader.handleMessages([makeTelegramMessage('http-3-d2', '/deny')])
      expect(denyAttempt).toBe(2)
      expect(adapter.sendMessage).toHaveBeenLastCalledWith(
        '111222',
        expect.stringContaining('Denied.'),
        'msg-http-3-d2',
        undefined,
        undefined
      )

      currentTaskId = 'task-http-4'
      currentRequestId = 'req-http-4'
      await reader.handleMessages([makeTelegramMessage('http-4', 'run tool 4')])
      await streamControl.calls[3]!.onSuspended({
        taskId: 'task-http-4',
        requestId: 'req-http-4',
        toolName: 'tool_4',
        displayName: 'Tool 4',
        reason: 'approval_required',
      })
      await reader.handleMessages([makeTelegramMessage('http-4-d1', '/deny')])
      expect(denyAttempt).toBe(3)
      await reader.handleMessages([makeTelegramMessage('http-4-d2', '/deny')])
      expect(denyAttempt).toBe(3)
      expect(adapter.sendMessage).toHaveBeenLastCalledWith(
        '111222',
        expect.stringContaining('No pending approval found'),
        'msg-http-4-d2',
        undefined,
        undefined
      )
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('D22 · final outcomes of the per-task handler (X715, X716, X717)', () => {
  const suspendedEvent = (taskId: string) => ({
    taskId,
    requestId: `req-${taskId}`,
    toolName: 'clerum__d22_tool',
    displayName: 'D22 Tool',
    reason: 'approval_required',
  })
  const completedAnswer = {
    success: true,
    status: 'completed' as const,
    response: 'answer text',
  }

  async function startTask(
    channelType: 'telegram' | 'slack' | 'teams',
    taskId: string,
    getTaskResult: NonNullable<ChannelReaderOptions['rpcClient']>['getTaskResult'],
    adapterOverrides: Partial<ChannelAdapter> = {}
  ) {
    streamControl.calls.length = 0
    const adapter = makeStubAdapter(channelType, adapterOverrides)
    const rpc = makeRpc({
      sendMessage: vi.fn(async () => ({ success: true, status: 'pending' as const, taskId })),
      getTaskResult: vi.fn(getTaskResult),
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelType, adapter]]),
    })
    await reader.handleMessages([
      channelType === 'telegram'
        ? makeTelegramMessage(taskId)
        : makeWebhookMessage(channelType, taskId),
    ])
    return { adapter, rpc, reader, stream: streamControl.calls[0]! }
  }

  it('D22-T1 (b) · a stream terminal cancelled with no fetch in flight edits once; a later reconcile adds nothing', async () => {
    const { adapter, rpc, stream } = await startTask(
      'telegram',
      'd22-t1b',
      async () => completedAnswer
    )
    await stream.onTerminal({ taskId: 'd22-t1b', status: 'cancelled' })
    await stream.onError('task_not_found_or_expired')
    expect(adapter.editMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(adapter.editMessage).mock.calls[0]?.[2]).toBe('Request cancelled.')
    // Witness: the reconcile ran (it closed the stream) without a new read.
    expect(stream.close).toHaveBeenCalledTimes(2)
    expect(rpc.getTaskResult).not.toHaveBeenCalled()
  })

  it('D22-T1 (c) · a poll fetch that resolves cancelled after the stream terminal cancelled adds no edit', async () => {
    vi.useFakeTimers()
    const held = deferred<{ success: false; status: 'cancelled' }>()
    const { adapter, rpc, stream } = await startTask('slack', 'd22-t1c', () => held.promise)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(rpc.getTaskResult).toHaveBeenCalledTimes(1)
    await stream.onTerminal({ taskId: 'd22-t1c', status: 'cancelled' })
    held.resolve({ success: false, status: 'cancelled' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(adapter.editMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(adapter.editMessage).mock.calls[0]?.[2]).toBe('Request cancelled.')
    // Witness: the deferred fetch resolved into the poll (which closed the stream) and the poll stopped.
    expect(stream.close).toHaveBeenCalledTimes(3)
    expect(rpc.getTaskResult).toHaveBeenCalledTimes(1)
  })

  it('D22-T2 (e) · the poll and onTerminal share one fetch that rejects 404: one T-GONE edit', async () => {
    vi.useFakeTimers()
    const held = deferred<never>()
    const { adapter, rpc, stream } = await startTask('slack', 'd22-t2e', () => held.promise)
    await vi.advanceTimersByTimeAsync(2_000)
    const terminal = stream.onTerminal({ taskId: 'd22-t2e', status: 'completed' })
    held.reject(new TaskResultHttpError(404, 'Failed to get task result: 404'))
    await terminal
    await vi.advanceTimersByTimeAsync(10_000)
    expect(rpc.getTaskResult).toHaveBeenCalledTimes(1)
    const edits = vi.mocked(adapter.editMessage).mock.calls
    expect(edits).toHaveLength(1)
    expect(edits[0]?.[2]).toBe(TASK_NO_LONGER_AVAILABLE_TEXT)
    // Witness: both callers reached abortRevokedTask.
    expect(stream.close).toHaveBeenCalledTimes(2)
  })

  it('D22-T2 (f) · a poll fetch rejecting 404 after the stream terminal cancelled adds no T-GONE edit', async () => {
    vi.useFakeTimers()
    const held = deferred<never>()
    const { adapter, stream } = await startTask('slack', 'd22-t2f', () => held.promise)
    await vi.advanceTimersByTimeAsync(2_000)
    await stream.onTerminal({ taskId: 'd22-t2f', status: 'cancelled' })
    expect(stream.close).toHaveBeenCalledTimes(1)
    held.reject(new TaskResultHttpError(404, 'Failed to get task result: 404'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(adapter.editMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(adapter.editMessage).mock.calls[0]?.[2]).toBe('Request cancelled.')
    // Witness: the rejection was delivered to abortRevokedTask, which closed the stream.
    expect(stream.close).toHaveBeenCalledTimes(2)
  })

  it('D22-T2 (g) · a Teams edit of T-GONE that throws is logged, posts nothing, and the handler resolves', async () => {
    vi.useFakeTimers()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const editMessage = vi.fn(async (_c: string, _m: string, content: string) => {
      if (content === TASK_NO_LONGER_AVAILABLE_TEXT) throw new Error('teams edit refused')
    })
    const { adapter, stream } = await startTask(
      'teams',
      'd22-t2g',
      async () => {
        throw new TaskResultHttpError(404, 'Failed to get task result: 404')
      },
      { editMessage }
    )
    await expect(stream.onSuspended(suspendedEvent('d22-t2g'))).resolves.toBeUndefined()
    expect(editMessage).toHaveBeenCalledTimes(1)
    expect(editMessage.mock.calls[0]?.[2]).toBe(TASK_NO_LONGER_AVAILABLE_TEXT)
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('Failed to edit status message'),
      expect.any(Error)
    )
    // Only the initial status message was posted.
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(stream.close).toHaveBeenCalledTimes(1)
  })

  it('D22-T3 (b) · the stream terminal cancelled before the held identity answer keeps Request cancelled.', async () => {
    const held = deferred<unknown>()
    const { adapter, reader, stream } = await startTask(
      'telegram',
      'd22-t3b',
      () => held.promise as never
    )
    const suspended = stream.onSuspended(suspendedEvent('d22-t3b'))
    await stream.onTerminal({ taskId: 'd22-t3b', status: 'cancelled' })
    held.resolve({
      success: false,
      status: 'completed',
      error: {
        code: 'approval_identity_revoked',
        message: 'Revoked',
        retryable: false,
        provider: 'mcp-host',
      },
    })
    await suspended
    // Witness: the held fetch resolved after the terminal and onSuspended returned.
    expect(adapter.editMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(adapter.editMessage).mock.calls[0]?.[2]).toBe('Request cancelled.')
    expect(pendingApprovalCount(reader)).toBe(0)
  })

  it('D22-T3 (c) · onSuspended renders a completed answer, stops the poll and closes the stream once', async () => {
    vi.useFakeTimers()
    const renderEdit = deferred<undefined>()
    const editMessage = vi.fn(async (_c: string, _m: string, content: string) => {
      if (content === 'answer text') await renderEdit.promise
    })
    const { rpc, reader, stream } = await startTask(
      'slack',
      'd22-t3c',
      async () => completedAnswer,
      {
        editMessage,
      }
    )
    const suspended = stream.onSuspended(suspendedEvent('d22-t3c'))
    await vi.advanceTimersByTimeAsync(0)
    expect(editMessage).toHaveBeenCalledTimes(1)
    // The render is still pending across two poll intervals: the poll does not read again.
    await vi.advanceTimersByTimeAsync(4_000)
    expect(rpc.getTaskResult).toHaveBeenCalledTimes(1)
    renderEdit.resolve(undefined)
    await suspended
    await vi.advanceTimersByTimeAsync(4_000)
    expect(rpc.getTaskResult).toHaveBeenCalledTimes(1)
    expect(editMessage).toHaveBeenCalledTimes(1)
    expect(editMessage.mock.calls[0]?.[2]).toBe('answer text')
    expect(stream.close).toHaveBeenCalledTimes(1)
    expect(pendingApprovalCount(reader)).toBe(0)
  })

  it('D22-T3 (d) · onSuspended renders a cancelled answer without a prompt', async () => {
    const { adapter, reader, rpc, stream } = await startTask('telegram', 'd22-t3d', async () => ({
      success: false,
      status: 'cancelled' as const,
    }))
    await stream.onSuspended(suspendedEvent('d22-t3d'))
    expect(rpc.getTaskResult).toHaveBeenCalledTimes(1)
    expect(adapter.editMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(adapter.editMessage).mock.calls[0]?.[2]).toBe('Request cancelled.')
    expect(pendingApprovalCount(reader)).toBe(0)
    // X717 closes before the render and X715's branch closes again (close is idempotent).
    expect(stream.close).toHaveBeenCalled()
    expect(stream.close.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(adapter.editMessage).mock.invocationCallOrder[0]!
    )
  })

  it('D22-T3 (e) · a waiting_approval answer still gives the prompt, with the stream left open', async () => {
    const { adapter, rpc, reader, stream } = await startTask('telegram', 'd22-t3e', async () => ({
      success: true,
      status: 'waiting_approval' as const,
      approval: {
        taskId: 'd22-t3e',
        requestId: 'req-d22-t3e',
        userId: '123456',
        notification: 'Approve D22',
      },
    }))
    await stream.onSuspended(suspendedEvent('d22-t3e'))
    expect(adapter.editMessage).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(adapter.editMessage).mock.calls[0]?.[2])).toContain('Approve D22')
    expect(stream.close).not.toHaveBeenCalled()
    await reader.handleMessages([makeTelegramMessage('d22-t3e-approve', '/approve')])
    // Witness: the prompt registered a pending approval that the decision consumed.
    expect(rpc.sendApproval).toHaveBeenCalledTimes(1)
  })

  it('D22-T3 (f) · a Teams render that fails is logged once and the handler resolves; an edit failure posts the answer', async () => {
    // Variant 1: edit and post both reject.
    {
      vi.useFakeTimers()
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { rpc, stream } = await startTask('teams', 'd22-t3f1', async () => completedAnswer, {
        editMessage: vi.fn(async () => {
          throw new Error('edit refused')
        }),
        sendMessage: vi.fn(async (_c: string, content: string) => {
          if (content === 'answer text') throw new Error('post refused')
          return 'status-msg-1'
        }),
      })
      await expect(stream.onSuspended(suspendedEvent('d22-t3f1'))).resolves.toBeUndefined()
      expect(rpc.getTaskResult).toHaveBeenCalledTimes(1)
      const renderFailures = errors.mock.calls.filter(c =>
        String(c[0]).includes('Failed to deliver the result read at approval time')
      )
      expect(renderFailures).toHaveLength(1)
      expect(stream.close).toHaveBeenCalledTimes(1)
      errors.mockRestore()
      vi.useRealTimers()
    }
    // Variant 2: the edit rejects and the post succeeds.
    {
      vi.useFakeTimers()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { adapter, rpc, stream } = await startTask(
        'teams',
        'd22-t3f2',
        async () => completedAnswer,
        {
          editMessage: vi.fn(async () => {
            throw new Error('edit refused')
          }),
        }
      )
      await stream.onSuspended(suspendedEvent('d22-t3f2'))
      expect(rpc.getTaskResult).toHaveBeenCalledTimes(1)
      expect(vi.mocked(adapter.sendMessage).mock.calls.some(c => c[1] === 'answer text')).toBe(true)
    }
  })

  it('D22-T4 · stream.close precedes the held final edit and nothing is edited after it', async () => {
    const cases = [
      {
        name: 'poll cancelled (X715)',
        channelType: 'slack' as const,
        text: 'Request cancelled.',
        getTaskResult: async () => ({ success: false, status: 'cancelled' as const }),
        drive: async () => vi.advanceTimersByTimeAsync(2_000),
      },
      {
        name: 'poll 404 (X716)',
        channelType: 'slack' as const,
        text: TASK_NO_LONGER_AVAILABLE_TEXT,
        getTaskResult: async () => {
          throw new TaskResultHttpError(404, 'Failed to get task result: 404')
        },
        drive: async () => vi.advanceTimersByTimeAsync(2_000),
      },
      {
        name: 'onSuspended completed (X717)',
        channelType: 'telegram' as const,
        text: 'answer text',
        getTaskResult: async () => completedAnswer,
        drive: async (stream: CapturedStream) => {
          void stream.onSuspended(suspendedEvent('d22-t4-c'))
          await vi.advanceTimersByTimeAsync(0)
        },
      },
    ]
    for (const [i, c] of cases.entries()) {
      vi.useFakeTimers()
      const finalEdit = deferred<undefined>()
      const editMessage = vi.fn(async (_c: string, _m: string, content: string) => {
        if (content === c.text) await finalEdit.promise
      })
      const { stream } = await startTask(
        c.channelType,
        `d22-t4-${'abc'[i]}`,
        c.getTaskResult as never,
        {
          editMessage,
        }
      )
      await c.drive(stream)
      // Witness: the held call carries the final text.
      expect(editMessage, c.name).toHaveBeenCalledTimes(1)
      expect(editMessage.mock.calls[0]?.[2], c.name).toBe(c.text)
      expect(stream.close, c.name).toHaveBeenCalled()
      expect(stream.close.mock.invocationCallOrder[0], c.name).toBeLessThan(
        editMessage.mock.invocationCallOrder[0]!
      )
      finalEdit.resolve(undefined)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(editMessage, c.name).toHaveBeenCalledTimes(1)
      vi.useRealTimers()
    }
  })
})
