/**
 * The session hold of a task that waits on an approval card (X2). A suspended
 * task's session stays held until its executor completes: after the resumed
 * run ends, after a denial or a timeout settles, after a cancel. A second
 * card keeps the hold. While the session is held, its next message queues.
 *
 * The agent, the tool-use loop, the approval gate, the session processor and
 * the SQLite store are real (`support/podHarness.ts`). Only the LLM, the HTTP
 * tool's network call and, where a test says so, the GFS retention store are
 * doubled.
 */
import { describe, expect, it, vi } from 'vitest'
import { requestPinned } from '../../core/net/ssrf'
import type { SingleTurnProvider } from '../../llm/types'
import type { Task } from '../../queue/types'
import { type TaskExecutor, resolveTaskSessionKey } from '../taskExecutor'
import {
  CANCEL_LITERAL,
  MCP_TOOL,
  type Pod,
  approvalMapOf,
  conversationOf,
  executorOf,
  expectCompleted,
  expectQueuedNotStarted,
  isSuspended,
  keyOf,
  lastTransition,
  persistsOf,
  pod,
  send,
  telegram,
  toolRunsFor,
  usePodHarness,
  waitingCard,
} from './support/podHarness'

// The HTTP tool's network boundary: the handler every card in this file gates.
vi.mock('../../core/net/ssrf', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/net/ssrf')>()
  return {
    ...actual,
    resolvePinnedPublicIp: vi.fn(async () => '203.0.113.10'),
    requestPinned: vi.fn(async () => ({ statusCode: 200, body: 'http-ok' })),
  }
})

usePodHarness()

/** An MCP manager double whose one tool first asks the user to connect its server. */
function mcpManager() {
  return {
    getAllTools: () => [
      {
        name: MCP_TOOL,
        description: 'List the boards',
        inputSchema: { type: 'object' },
        serverName: 'monday-server',
      },
    ],
    callTool: vi
      .fn()
      .mockResolvedValueOnce({
        toolName: MCP_TOOL,
        result: 'MCP server monday-server auth failed (401)',
        isError: true,
        connectRequired: { mcpServerName: 'monday-server' },
      })
      .mockResolvedValue({ toolName: MCP_TOOL, result: 'boards: A, B', isError: false }),
  }
}

type Card = Awaited<ReturnType<typeof waitingCard>>

/** A promise the test resolves when it chooses. */
function held(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>(resolve => {
    release = resolve
  })
  return { promise, release }
}

/**
 * A GFS retention store whose owner release waits on a promise the test
 * holds, so the executor's retention settle (the last step before its
 * completion resolves) stays open. Installed before the task is dispatched.
 */
function holdRetentionSettle(p: Pod): { release: () => void; settled: string[] } {
  const gate = held()
  const settled: string[] = []
  p.agent.setGfsDownloadStore({
    isAvailable: () => true,
    releaseReceiptOwner: (taskId: string) => {
      settled.push(taskId)
      return gate.promise
    },
  } as never)
  return { release: gate.release, settled }
}

function llmOf(p: Pod): SingleTurnProvider {
  return (p.agent as unknown as { llmProvider: SingleTurnProvider }).llmProvider
}

function approve(p: Pod, card: Card): ReturnType<Pod['agent']['handleApproval']> {
  const msg = card.task.sourceMessage!
  return p.agent.handleApproval(msg.sender, card.requestId, false, msg.channelType, msg.channelId)
}

function deny(p: Pod, card: Card): ReturnType<Pod['agent']['handleDenial']> {
  const msg = card.task.sourceMessage!
  return p.agent.handleDenial(msg.sender, card.requestId, msg.channelType, msg.channelId)
}

/** A Stop from the user, as the cancel route fires it (`main.ts`). */
function stop(p: Pod, task: Task): void {
  p.lifecycle.transition(task.id, 'cancelled', 'user_requested')
}

/** Waits until an already-queued task waits on a card of its own. */
async function cardOf(p: Pod, task: Task, before: Set<string>): Promise<Card> {
  await vi.waitFor(() =>
    expect(p.agent.getPendingApprovals().some(a => !before.has(a.requestId))).toBe(true)
  )
  const pending = p.agent.getPendingApprovals().find(a => !before.has(a.requestId))!
  const executor = executorOf(p, task.id) as TaskExecutor
  expect(executor?.executorState).toBe('waiting_approval')
  const conv = conversationOf(p, keyOf(task.sourceMessage!))
  return { task, requestId: pending.requestId, executor, turn: conv.turns[conv.turns.length - 1] }
}

function pendingIds(p: Pod): string[] {
  return p.agent.getPendingApprovals().map(a => a.requestId)
}

function resolutionsOf(p: Pod, sessionKey: string, requestId: string) {
  return persistsOf(p, conversationOf(p, sessionKey).id, 'persistApprovalResolved').filter(
    r => r.args[0] === requestId
  )
}

describe('S1: a card holds the session', () => {
  it('a card holds the session', async () => {
    const p = pod()
    const dispatched: Array<{ sessionKey: string; task: Task }> = []
    p.processor.on('task:started', (e: { sessionKey: string; task: Task }) => dispatched.push(e))
    const card = await waitingCard(p, telegram('alice', 'gated alice'))
    const sessionKey = keyOf(card.task.sourceMessage!)
    expect(isSuspended(p, sessionKey)).toBe(true)
    const queued = send(p, telegram('alice', 'second alice'))
    await expectQueuedNotStarted(p, queued)
    expect(pendingIds(p)).toContain(card.requestId)

    expect(await approve(p, card)).toEqual({ success: true })
    await vi.waitFor(() => expect(lastTransition(p, card.task.id).status).toBe('completed'))
    await expectCompleted(p, queued)
    expect(isSuspended(p, sessionKey)).toBe(false)
    expect(dispatched.map(d => d.task.id)).toEqual([card.task.id, queued.id])
    for (const d of dispatched) expect(d.sessionKey).toBe(resolveTaskSessionKey(d.task))
  })
})

describe('S2: the hold ends when the resumed run ends', () => {
  for (const exit of ['complete', 'fail'] as const) {
    it(`the hold ends when the resumed run ends (${exit})`, async () => {
      const p = pod()
      const settle = holdRetentionSettle(p)
      const failed: string[] = []
      p.agent.on('task:failed', (e: { data: { task: Task } }) => failed.push(e.data.task.id))
      const card = await waitingCard(p, telegram('alice', 'gated alice'))
      const sessionKey = keyOf(card.task.sourceMessage!)
      const queued = send(p, telegram('alice', 'second alice'))
      await expectQueuedNotStarted(p, queued)

      const decided = approve(p, card)
      if (exit === 'fail') {
        // The model call after the approved tool rejects: the resume's failure exit.
        vi.mocked(llmOf(p).completeSingleTurnWithTools).mockRejectedValueOnce(
          new Error('model unavailable')
        )
      }
      expect(await decided).toEqual({ success: true })
      const exits = exit === 'complete' ? p.completed : failed
      await vi.waitFor(() => expect(exits).toContain(card.task.id))
      await vi.waitFor(() => expect(settle.settled).toContain(card.task.id))

      // onComplete/onFail ran; the retention settle is still open: still held.
      await expectQueuedNotStarted(p, queued)
      expect(isSuspended(p, sessionKey)).toBe(true)
      expect(card.executor.executorState).toBe(exit === 'complete' ? 'completed' : 'failed')

      settle.release()
      await expectCompleted(p, queued)
      expect(isSuspended(p, sessionKey)).toBe(false)
    })
  }
})

describe('S3: a second card keeps the hold', () => {
  it('a second card keeps the hold', async () => {
    const p = pod()
    p.agent.setMcpManager(mcpManager() as never)
    const card = await waitingCard(p, telegram('alice', 'mcp alice'))
    const sessionKey = keyOf(card.task.sourceMessage!)
    const queued = send(p, telegram('alice', 'second alice'))
    await expectQueuedNotStarted(p, queued)

    // The approved MCP call meets a 401: the task waits again, on a connect card.
    const before = new Set(pendingIds(p))
    expect(await approve(p, card)).toEqual({ success: true })
    const second = await cardOf(p, card.task, before)
    expect(second.executor.pendingApproval?.reason).toBe('connect_required')
    expect(second.requestId).not.toBe(card.requestId)
    expect(pendingIds(p)).toEqual([second.requestId])
    expect(isSuspended(p, sessionKey)).toBe(true)
    await expectQueuedNotStarted(p, queued)

    expect(await approve(p, second)).toEqual({ success: true })
    await vi.waitFor(() => expect(lastTransition(p, card.task.id).status).toBe('completed'))
    await expectCompleted(p, queued)
    expect(isSuspended(p, sessionKey)).toBe(false)
  })
})

describe('S4: deny releases once', () => {
  for (const saved of [true, false]) {
    it(`deny releases once (${saved ? 'saved' : 'not saved'})`, async () => {
      const p = pod()
      const card = await waitingCard(p, telegram('alice', 'gated alice'))
      const sessionKey = keyOf(card.task.sourceMessage!)
      const queued = send(p, telegram('alice', 'second alice'))
      await expectQueuedNotStarted(p, queued)
      if (!saved) p.faults.rejectResolution.add(card.requestId)

      const reply = await deny(p, card)
      if (saved) expect(reply).toEqual({ success: true })
      else expect(reply).toMatchObject({ success: false, code: 'denial_not_saved' })
      expect(isSuspended(p, sessionKey)).toBe(false)
      await expectCompleted(p, queued)
      const resolutions = resolutionsOf(p, sessionKey, card.requestId)
      expect(resolutions).toHaveLength(1)
      expect(resolutions[0].args).toEqual([card.requestId, 'deny'])
      expect(resolutions[0].settled).toBe(saved ? 'resolved' : 'rejected')
    })
  }
})

describe('S6: timeout: one release, after the deny settles', () => {
  it('timeout: one release, after the deny settles', async () => {
    const p = pod()
    const a = await waitingCard(p, telegram('alice', 'gated alice'))
    const sessionKey = keyOf(a.task.sourceMessage!)
    const b = send(p, telegram('alice', 'gated alice two'))
    const c = send(p, telegram('alice', 'third alice'))
    await expectQueuedNotStarted(p, b)

    const write = held()
    p.holdResolution = promise => write.promise.then(() => promise)
    ;(
      p.agent as unknown as { handleApprovalTimeout: (requestId: string) => void }
    ).handleApprovalTimeout(a.requestId)
    await vi.waitFor(() => expect(resolutionsOf(p, sessionKey, a.requestId)).toHaveLength(1))
    p.holdResolution = undefined

    // A's resolution write is held after the timeout fired: still held, B not started.
    await expectQueuedNotStarted(p, b)
    expect(isSuspended(p, sessionKey)).toBe(true)

    const before = new Set(pendingIds(p))
    write.release()
    await vi.waitFor(() => expect(p.completed).toContain(a.task.id))
    const bCard = await cardOf(p, b, before)
    expect(pendingIds(p)).toEqual([bCard.requestId])
    expect(isSuspended(p, sessionKey)).toBe(true)
    await expectQueuedNotStarted(p, c)

    expect(await approve(p, bCard)).toEqual({ success: true })
    await vi.waitFor(() => expect(lastTransition(p, b.id).status).toBe('completed'))
    await expectCompleted(p, c)
    expect(isSuspended(p, sessionKey)).toBe(false)
    expect(resolutionsOf(p, sessionKey, a.requestId)).toHaveLength(1)
  })
})

describe('S8: Stop while waiting releases after the settle', () => {
  it('Stop while waiting releases after the settle', async () => {
    const p = pod()
    const settle = holdRetentionSettle(p)
    const card = await waitingCard(p, telegram('alice', 'gated alice'))
    const sessionKey = keyOf(card.task.sourceMessage!)
    const queued = send(p, telegram('alice', 'second alice'))
    await expectQueuedNotStarted(p, queued)
    const cancelTurn = vi.spyOn(p.agent.getConversationManager(), 'cancelTurnBySessionKey')

    stop(p, card.task)
    expect(cancelTurn).toHaveBeenCalledWith(sessionKey)
    expect(lastTransition(p, card.task.id).status).toBe('cancelled')
    await vi.waitFor(() => expect(settle.settled).toContain(card.task.id))
    await expectQueuedNotStarted(p, queued)
    expect(isSuspended(p, sessionKey)).toBe(true)

    settle.release()
    await expectCompleted(p, queued)
    expect(isSuspended(p, sessionKey)).toBe(false)
    expect(lastTransition(p, card.task.id).status).toBe('cancelled')
  })
})

describe('S9: Stop before the approval is consumed', () => {
  it('Stop before the approval is consumed', async () => {
    const p = pod()
    const card = await waitingCard(p, telegram('alice', 'gated alice'))
    const sessionKey = keyOf(card.task.sourceMessage!)
    const b = send(p, telegram('alice', 'second alice'))
    await expectQueuedNotStarted(p, b)

    const write = held()
    p.holdResolution = promise => write.promise.then(() => promise)
    expect(await approve(p, card)).toEqual({ success: true })
    await vi.waitFor(() =>
      expect(resolutionsOf(p, sessionKey, card.requestId).map(r => r.args)).toEqual([
        [card.requestId, 'approve'],
      ])
    )
    p.holdResolution = undefined

    stop(p, card.task)
    await expectQueuedNotStarted(p, b)
    expect(isSuspended(p, sessionKey)).toBe(true)

    write.release()
    await expectCompleted(p, b)
    expect(isSuspended(p, sessionKey)).toBe(false)
    // The resume's cancelTurn ran on the cancelled turn, not on B's.
    expect(card.turn.response).toBe(CANCEL_LITERAL)
    const conv = conversationOf(p, sessionKey)
    expect(conv.turns[conv.turns.length - 1].response).toBe('done: second alice')
    expect(toolRunsFor('gated alice')).toBe(0)
  })
})

describe('S10: Stop after the approval is consumed', () => {
  it('Stop after the approval is consumed', async () => {
    const p = pod()
    const card = await waitingCard(p, telegram('alice', 'gated alice'))
    const sessionKey = keyOf(card.task.sourceMessage!)
    const queued = send(p, telegram('alice', 'second alice'))
    await expectQueuedNotStarted(p, queued)

    const tool = held()
    vi.mocked(requestPinned).mockImplementationOnce((async () => {
      await tool.promise
      return { statusCode: 200, body: 'http-ok' }
    }) as never)
    expect(await approve(p, card)).toEqual({ success: true })
    await vi.waitFor(() => expect(toolRunsFor('gated alice')).toBe(1))

    stop(p, card.task)
    tool.release()
    await expectCompleted(p, queued)
    expect(isSuspended(p, sessionKey)).toBe(false)
    expect(toolRunsFor('gated alice')).toBe(1)
    expect(lastTransition(p, card.task.id).status).toBe('cancelled')
  })
})

describe('S12: Stop during the connect suspension write of a resume', () => {
  // The approved MCP tool answers with an OAuth 401 marker, and the Stop lands
  // while the resume writes the connect suspension. The card is already set in
  // RAM, so the cancel subscriber cancels the turn and drops the executor. The
  // executor was not waiting yet when abort() ran, so only the resume's finally
  // can end the hold: it does, because the run was aborted. (A Stop during the
  // tool call itself aborts the call, and no connect card is written.)
  // The write's caller then registers the card anyway: it is sent to the
  // channel and stays in the approval map until someone answers it, and the
  // answer is "no longer awaiting approval". The same happens to a first
  // suspension (S11).
  it('the stopped resume ends the hold after it waits again', async () => {
    const p = pod()
    const callTool = vi.fn(async () => ({
      toolName: MCP_TOOL,
      result: 'MCP server monday-server auth failed (401)',
      isError: true,
      connectRequired: { mcpServerName: 'monday-server' },
    }))
    p.agent.setMcpManager({ ...mcpManager(), callTool } as never)
    const card = await waitingCard(p, telegram('alice', 'mcp alice'))
    const sessionKey = keyOf(card.task.sourceMessage!)
    const queued = send(p, telegram('alice', 'second alice'))
    await expectQueuedNotStarted(p, queued)
    const announced: string[] = []
    p.agent.on('tool:approval_needed', (e: { data: { taskId: string } }) =>
      announced.push(e.data.taskId)
    )

    const write = held()
    let suspendCalls = 0
    const persistSuspend = p.store.persistSuspend.bind(p.store)
    p.store.persistSuspend = ((...args: Parameters<typeof persistSuspend>) => {
      suspendCalls += 1
      const result = persistSuspend(...args)
      return write.promise.then(() => result)
    }) as typeof p.store.persistSuspend

    expect(await approve(p, card)).toEqual({ success: true })
    await vi.waitFor(() => expect(suspendCalls).toBe(1))
    const conv = conversationOf(p, sessionKey)
    expect(conv.pending_approval?.reason).toBe('connect_required')
    stop(p, card.task)
    expect(lastTransition(p, card.task.id).status).toBe('cancelled')
    expect(isSuspended(p, sessionKey)).toBe(true)

    write.release()
    await vi.waitFor(() => expect(isSuspended(p, sessionKey)).toBe(false))
    await expectCompleted(p, queued)
    expect(p.agent.getPendingApprovals()).toEqual([])
    expect(conversationOf(p, sessionKey).pending_approval).toBeUndefined()
    expect(callTool).toHaveBeenCalledTimes(1)

    expect(announced).toEqual([card.task.id])
    const left = [...approvalMapOf(p).entries()].filter(([, e]) => e.taskId === card.task.id)
    expect(left).toHaveLength(1)
    const msg = card.task.sourceMessage!
    expect(
      await p.agent.handleApproval(msg.sender, left[0][0], false, msg.channelType, msg.channelId)
    ).toMatchObject({ success: false, error: 'Task is no longer awaiting approval' })
    expect(approvalMapOf(p).has(left[0][0])).toBe(false)
  })
})

describe('S11: Stop during the suspension write', () => {
  it('Stop during the suspension write', async () => {
    const p = pod()
    const suspended: string[] = []
    p.processor.on('task:suspended', (e: { task: Task }) => suspended.push(e.task.id))
    const write = held()
    let suspendCalls = 0
    let suspendSettled = false
    const persistSuspend = p.store.persistSuspend.bind(p.store)
    p.store.persistSuspend = ((...args: Parameters<typeof persistSuspend>) => {
      suspendCalls += 1
      const result = persistSuspend(...args)
      return write.promise
        .then(() => result)
        .finally(() => {
          suspendSettled = true
        })
    }) as typeof p.store.persistSuspend

    const msg = telegram('alice', 'gated alice')
    const sessionKey = keyOf(msg)
    const task = send(p, msg)
    await vi.waitFor(() => expect(suspendCalls).toBe(1))
    stop(p, task)
    expect(lastTransition(p, task.id).status).toBe('cancelled')

    write.release()
    await vi.waitFor(() => expect(suspended).toEqual([task.id]))
    expect(suspendSettled).toBe(true)
    await vi.waitFor(() => expect(isSuspended(p, sessionKey)).toBe(false))

    const next = send(p, telegram('alice', 'next alice'))
    await expectCompleted(p, next)
    expect(suspended).toEqual([task.id])
  })
})
