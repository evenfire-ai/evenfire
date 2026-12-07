// @vitest-environment jsdom
/**
 * Resuming chats suspended on an MCP connect when the OAuth completion
 * arrives, for chats the session catalog seeded (never opened here). The REAL
 * app controller runs over the fake bridge: catalog rows cross the contract
 * boundary the host's outbox uses (`suspendedHostRow`), pages are encoded and
 * parsed by the contract (fake catalog server), transcripts and approval
 * answers go through the real RPC client. The observable is the approval RPC
 * the central decider fires.
 *
 * Time: only `Date` is faked, so the feeds' head cooldown, the catalog's
 * outbox grace and the completion buffer's TTL move with `advance()` while
 * promises and `waitFor` run for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { suspendedHostRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { RpcProxyClient } from '../../../../../src/rpcProxyClient'
import type { ApprovalDecisionResult, SessionMessagesResult } from '../../../../../src/types'
import {
  type AppControllerClerumHandle,
  type RenderAppControllerResult,
  extendMockClerumForAppController,
  renderAppController,
} from './__fixtures__/appControllerHarness'
import { deferred, serverSessionMessages } from './__fixtures__/catalogFixtures'
import { wrapLikeElectronIpc } from './__fixtures__/ipcErrors'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = 'agent-a'
const X = 'monday'
const Y = 'notion'
const BOOT = Date.parse('2026-05-04T09:00:00Z')
const ROW_AT = Date.parse('2026-05-04T08:00:00Z')
/** Past the feeds' 30 s head cooldown, within the completion buffer's 45 s. */
const PAST_HEAD_COOLDOWN_MS = 31_000
const SLOW = { timeout: 5000 } as const

const key = (chatId: string) => `${AGENT}::${chatId}`

let clerum: MockClerum
let handle: AppControllerClerumHandle
let app: RenderAppControllerResult | null = null

beforeEach(() => {
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(BOOT)
  clerum = installMockClerum()
})

afterEach(() => {
  app?.unmount()
  app = null
  vi.restoreAllMocks()
  vi.useRealTimers()
  uninstallMockClerum()
})

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms)
}

async function settle() {
  await act(async () => {
    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

/** A chat suspended on `server`'s connect, as the catalog lists it. */
function connectRow(chatId: string, taskId: string, server: string, requestId: string) {
  return suspendedHostRow(AGENT, chatId, ROW_AT, {
    activeTaskId: taskId,
    pendingConnect: { mcpServerName: server, requestId },
  })
}

/** A chat suspended on an ordinary tool approval (no connect). */
function approvalRow(chatId: string, taskId: string) {
  return suspendedHostRow(AGENT, chatId, ROW_AT, { activeTaskId: taskId })
}

function connectApproval(server: string, requestId: string) {
  return {
    requestId,
    displayName: `${server} tool`,
    reason: 'connect_required' as const,
    mcpServerName: server,
  }
}

/** What the real RPC client returns for the host's answer to an approve. */
async function hostApproveAnswer(response: Response): Promise<ApprovalDecisionResult> {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
  try {
    return await new RpcProxyClient().approveToolCall('rpc-token', AGENT, 'task', 'request')
  } finally {
    fetchMock.mockRestore()
  }
}

/** The rejection the renderer sees when the approve RPC fails upstream. */
async function hostApproveRejection(status: number): Promise<Error> {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('upstream failed', { status }))
  try {
    await new RpcProxyClient().approveToolCall('rpc-token', AGENT, 'task', 'request')
  } catch (error) {
    return wrapLikeElectronIpc('rpc:approveToolCall', error as Error)
  } finally {
    fetchMock.mockRestore()
  }
  throw new Error('approve resolved; expected a rejection')
}

const approveMock = () =>
  (clerum.rpc as unknown as { approveToolCall: ReturnType<typeof vi.fn> }).approveToolCall

/** `{taskId, requestId}` of every approve RPC, in order. */
const approves = () =>
  approveMock().mock.calls.map(call => ({
    taskId: call[1] as string,
    requestId: call[2] as string,
  }))

async function boot() {
  handle = extendMockClerumForAppController(clerum, { agentNames: [AGENT] })
  app = renderAppController()
  const current = () => app!.result.current
  await waitFor(() => expect(current().booting).toBe(false), SLOW)
  await waitFor(() => expect(current().isAuthenticated).toBe(true), SLOW)
  await waitFor(() => expect(current().initialExperienceLoading).toBe(false), SLOW)
  await waitFor(() => expect(handle.onMcpOauthCompleted).toHaveBeenCalled(), SLOW)
}

/** A decide the step-1 guard refused leaves this toast: the completion resolved a stale target. */
const REFUSED = 'That request was already handled.'
const toastTexts = () => app!.result.current.toasts.map(toast => toast.text)

const sessionState = (chatId: string) => app!.result.current.sessionStateByChatKey[key(chatId)]

async function untilAwaiting(...chatIds: string[]) {
  await waitFor(() => {
    for (const chatId of chatIds) expect(sessionState(chatId)?.state).toBe('awaiting_approval')
  }, SLOW)
}

/** The catalog answers a new head of the mounted feeds (window focus, past cooldown). */
async function nextHead() {
  const before = clerum.catalogServer.calls.length
  advance(PAST_HEAD_COOLDOWN_MS)
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await waitFor(() => expect(clerum.catalogServer.calls.length).toBeGreaterThan(before), SLOW)
  await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(0), SLOW)
  await settle()
}

async function complete(server: string) {
  act(() => {
    handle.emitMcpOauthCompleted({ mcpServerName: server })
  })
  await settle()
}

async function openChat(chatId: string) {
  act(() => {
    app!.result.current.handleSelectChatAgent(AGENT, { chatId })
  })
  await waitFor(() => expect(clerum.rpc.loadSessionMessages).toHaveBeenCalled(), SLOW)
  await settle()
}

describe('OAuth connect completion over catalog-seeded chats (spec 38 · C7 r16e/r16f)', () => {
  it('S-169: resumes each chat suspended on that connect, and nothing else, without loading it first', async () => {
    clerum.catalogServer.setRows([
      connectRow('c1', 't1', X, 'r1'),
      connectRow('c2', 't2', X, 'r2'),
      approvalRow('c3', 't3'),
    ])
    await boot()
    await untilAwaiting('c1', 'c2', 'c3')

    const loadsAtCompletion = clerum.rpc.loadSessionMessages.mock.calls.length
    let loadsAtFirstApprove: number | null = null
    approveMock().mockImplementation(async () => {
      loadsAtFirstApprove ??= clerum.rpc.loadSessionMessages.mock.calls.length
      return undefined
    })
    await complete(X)

    await waitFor(() => expect(approves()).toHaveLength(2), SLOW)
    expect(approves()).toEqual(
      expect.arrayContaining([
        { taskId: 't1', requestId: 'r1' },
        { taskId: 't2', requestId: 'r2' },
      ])
    )
    expect(approveMock().mock.calls.every(call => call[3]?.[0] === AGENT)).toBe(true)
    // K7: no transcript was loaded to find the requests.
    expect(loadsAtFirstApprove).toBe(loadsAtCompletion)

    // A second completion finds both already resumed.
    await complete(X)
    await settle()
    expect(approves()).toHaveLength(2)
  })

  it('S-169b: resumes an opened chat by its descriptor and its never-opened siblings by the catalog', async () => {
    clerum.catalogServer.setRows([
      connectRow('c1', 't1', X, 'r1'),
      connectRow('c2', 't2', X, 'r2'),
      connectRow('c3', 't3', X, 'r3'),
    ])
    clerum.rpc.loadSessionMessages.mockImplementation(() =>
      serverSessionMessages(AGENT, 'c1', {
        state: 'awaiting_approval',
        activeTaskId: 't1',
        pendingApproval: connectApproval(X, 'r1'),
      })
    )
    await boot()
    await untilAwaiting('c1', 'c2', 'c3')
    await openChat('c1')
    await waitFor(() => expect(sessionState('c1')?.pendingApproval?.requestId).toBe('r1'), SLOW)

    await complete(X)

    await waitFor(() => expect(approves()).toHaveLength(3), SLOW)
    expect(approves()).toEqual(
      expect.arrayContaining([
        { taskId: 't1', requestId: 'r1' },
        { taskId: 't2', requestId: 'r2' },
        { taskId: 't3', requestId: 'r3' },
      ])
    )
    // Resolved on arrival: nothing was buffered to fire again on a later change.
    await nextHead()
    expect(approves()).toHaveLength(3)
  })

  it('S-169c: a completion that arrives before the first page resumes the chats that page seeds', async () => {
    clerum.catalogServer.setRows([connectRow('c1', 't1', X, 'r1'), connectRow('c2', 't2', X, 'r2')])
    clerum.catalogServer.holdCalls(true)
    await boot().catch(() => undefined)
    await waitFor(() => expect(handle.onMcpOauthCompleted).toHaveBeenCalled(), SLOW)
    await waitFor(() => expect(clerum.catalogServer.pending().length).toBeGreaterThan(0), SLOW)

    await complete(X)
    expect(approves()).toHaveLength(0)

    clerum.catalogServer.holdCalls(false)
    act(() => {
      for (const call of clerum.catalogServer.pending()) call.release()
    })

    await waitFor(() => expect(approves()).toHaveLength(2), SLOW)
    expect(approves()).toEqual(
      expect.arrayContaining([
        { taskId: 't1', requestId: 'r1' },
        { taskId: 't2', requestId: 'r2' },
      ])
    )
    await nextHead()
    expect(approves()).toHaveLength(2)
  })

  it('S-169c (A3-190): a page that only adds the connect to a chat already awaiting resumes it', async () => {
    clerum.catalogServer.setRows([approvalRow('c1', 't1')])
    await boot()
    await untilAwaiting('c1')

    await complete(X)
    expect(approves()).toHaveLength(0)

    clerum.catalogServer.setRows([connectRow('c1', 't1', X, 'r1')])
    await nextHead()

    await waitFor(() => expect(approves()).toEqual([{ taskId: 't1', requestId: 'r1' }]), SLOW)
  })

  it('S-169d: a later page of the same task moves the connect to its new request', async () => {
    clerum.catalogServer.setRows([connectRow('c1', 't1', X, 'r1')])
    await boot()
    await untilAwaiting('c1')

    clerum.catalogServer.setRows([connectRow('c1', 't1', Y, 'r2')])
    await nextHead()

    await complete(X)
    await nextHead()
    expect(approves()).toHaveLength(0)

    await complete(Y)
    await waitFor(() => expect(approves()).toEqual([{ taskId: 't1', requestId: 'r2' }]), SLOW)
  })

  it('S-169d (A3-185 b): without a page in between, the stale request is refused and converges', async () => {
    clerum.catalogServer.setRows([connectRow('c1', 't1', X, 'r1')])
    const refused = await hostApproveAnswer(
      new Response(
        JSON.stringify({ success: false, error: 'No pending approval for request r1' }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      )
    )
    const transcript = await serverSessionMessages(AGENT, 'c1', {
      state: 'awaiting_approval',
      activeTaskId: 't1',
      pendingApproval: { requestId: 'r2', displayName: 'notion tool' },
    })
    clerum.rpc.loadSessionMessages.mockResolvedValue(transcript)
    await boot()
    await untilAwaiting('c1')
    approveMock().mockResolvedValue(refused)

    await complete(X)

    await waitFor(() => expect(approves()).toEqual([{ taskId: 't1', requestId: 'r1' }]), SLOW)
    // The reconcile after `already_decided` brings the real request in.
    await waitFor(() => expect(sessionState('c1')?.pendingApproval?.requestId).toBe('r2'), SLOW)
    await settle()
    expect(approves()).toEqual([{ taskId: 't1', requestId: 'r1' }])
  })

  it('S-169e: a proactive completion with nothing suspended resumes nothing, also after its buffer expires', async () => {
    await boot()
    await complete(X)
    expect(approves()).toHaveLength(0)

    // The buffered completion expires (45 s) before a suspended chat appears.
    advance(46_000)
    clerum.catalogServer.setRows([connectRow('c1', 't1', X, 'r1')])
    await nextHead()
    await untilAwaiting('c1')
    await settle()
    expect(approves()).toHaveLength(0)

    // Parity with the panel's own completion: a later one resumes what is there.
    await complete(X)
    await waitFor(() => expect(approves()).toEqual([{ taskId: 't1', requestId: 'r1' }]), SLOW)
  })

  it('S-169g (A3-188): a failed approve restores the catalog connect, so the next completion resumes again', async () => {
    clerum.catalogServer.setRows([connectRow('c1', 't1', X, 'r1')])
    // The reconcile after the failure stays in flight: what resumes is the restored entry.
    clerum.rpc.loadSessionMessages.mockReturnValue(deferred<SessionMessagesResult>().promise)
    await boot()
    await untilAwaiting('c1')
    approveMock().mockRejectedValueOnce(await hostApproveRejection(502))

    await complete(X)
    await waitFor(() => expect(approves()).toHaveLength(1), SLOW)
    await waitFor(() => expect(sessionState('c1')?.state).toBe('awaiting_approval'), SLOW)

    await complete(X)
    await waitFor(() => expect(approves()).toHaveLength(2), SLOW)
    expect(approves()[1]).toEqual({ taskId: 't1', requestId: 'r1' })
  })

  it('S-169g (A3-189): a page inside the grace after the approve does not bring the connect back', async () => {
    clerum.catalogServer.setRows([connectRow('c1', 't1', X, 'r1')])
    clerum.rpc.loadSessionMessages.mockReturnValue(deferred<SessionMessagesResult>().promise)
    await boot()
    await untilAwaiting('c1')

    await complete(X)
    await waitFor(() => expect(approves()).toHaveLength(1), SLOW)

    // The outbox has not caught up: a page one minute later still lists the connect.
    advance(60_000 - PAST_HEAD_COOLDOWN_MS)
    await nextHead()
    expect(sessionState('c1')?.state).toBe('processing')

    await complete(X)
    await settle()
    expect(approves()).toHaveLength(1)
  })

  it('S-169h (a): after an approve, a reconcile of another task without descriptor resumes nothing', async () => {
    clerum.catalogServer.setRows([connectRow('c1', 't1', X, 'r1')])
    clerum.rpc.loadSessionMessages.mockImplementation(() =>
      serverSessionMessages(AGENT, 'c1', { state: 'awaiting_approval', activeTaskId: 't2' })
    )
    await boot()
    await untilAwaiting('c1')

    await complete(X)
    await waitFor(() => expect(approves()).toEqual([{ taskId: 't1', requestId: 'r1' }]), SLOW)
    // The reconcile of the approve answers with task t2 awaiting, no descriptor.
    await waitFor(() => expect(sessionState('c1')?.activeTaskId).toBe('t2'), SLOW)
    expect(sessionState('c1')?.state).toBe('awaiting_approval')

    await complete(X)
    await settle()
    expect(approves()).toEqual([{ taskId: 't1', requestId: 'r1' }])
    // S11 dropped the connect when the entry left `awaiting_approval`: the
    // completion resolves nothing instead of a target the guard must refuse.
    expect(toastTexts()).not.toContain(REFUSED)
  })

  it('S-169h (b): a reconcile that moves the entry to another task drops the catalog connect', async () => {
    clerum.catalogServer.setRows([connectRow('c1', 't1', X, 'r1')])
    clerum.rpc.loadSessionMessages.mockImplementation(() =>
      serverSessionMessages(AGENT, 'c1', { state: 'awaiting_approval', activeTaskId: 't2' })
    )
    await boot()
    await untilAwaiting('c1')
    await openChat('c1')
    await waitFor(() => expect(sessionState('c1')?.activeTaskId).toBe('t2'), SLOW)

    await complete(X)
    await settle()
    expect(approves()).toHaveLength(0)
    // S11 pins the connect to its task: nothing resolves for t2, so nothing is refused.
    expect(toastTexts()).not.toContain(REFUSED)
  })

  it('S-169i (A3-192): a page past the grace naming another request replaces a stale local descriptor', async () => {
    clerum.catalogServer.setRows([approvalRow('c1', 't1')])
    clerum.rpc.loadSessionMessages.mockImplementation(() =>
      serverSessionMessages(AGENT, 'c1', {
        state: 'awaiting_approval',
        activeTaskId: 't1',
        pendingApproval: { requestId: 'r1', displayName: 'search tool' },
      })
    )
    await boot()
    await untilAwaiting('c1')
    await openChat('c1')
    await waitFor(() => expect(sessionState('c1')?.pendingApproval?.requestId).toBe('r1'), SLOW)

    // r1 was decided on another device and t1 now waits on Y's connect (r2).
    clerum.catalogServer.setRows([connectRow('c1', 't1', Y, 'r2')])
    advance(CATALOG_LAG_GRACE_MS)
    await nextHead()

    await complete(Y)
    await waitFor(() => expect(approves()).toEqual([{ taskId: 't1', requestId: 'r2' }]), SLOW)
  })

  it('S-169i: a page naming the same request keeps the local descriptor', async () => {
    clerum.catalogServer.setRows([approvalRow('c1', 't1')])
    clerum.rpc.loadSessionMessages.mockImplementation(() =>
      serverSessionMessages(AGENT, 'c1', {
        state: 'awaiting_approval',
        activeTaskId: 't1',
        pendingApproval: { requestId: 'r1', displayName: 'search tool' },
      })
    )
    await boot()
    await untilAwaiting('c1')
    await openChat('c1')
    await waitFor(() => expect(sessionState('c1')?.pendingApproval?.requestId).toBe('r1'), SLOW)

    clerum.catalogServer.setRows([connectRow('c1', 't1', Y, 'r1')])
    advance(CATALOG_LAG_GRACE_MS)
    await nextHead()

    await complete(Y)
    await settle()
    expect(approves()).toHaveLength(0)
    expect(sessionState('c1')?.pendingApproval?.requestId).toBe('r1')
  })
})

describe('a click on an approval card a catalog page made stale (spec 38 · A3-195, r16i)', () => {
  /** The host's answer for c1 when the chat is reconciled. */
  let hostSession: () => Promise<SessionMessagesResult>

  const progressCard = () =>
    Object.values(app!.result.current.progressByMessageId).find(
      progress => progress.taskId === 't1'
    )?.suspendedInfo

  const decideFromCard = (source: 'in_chat' | 'inapp_bell') =>
    act(() =>
      app!.result.current.decideApproval({
        agentRef: AGENT,
        chatId: 'c1',
        taskId: 't1',
        requestId: 'r1',
        decision: 'approve',
        source,
      })
    )

  /**
   * c1 open with the card of an ordinary approval r1 of t1, painted from its
   * descriptor: the tracker's stream for t1 was refused, so it holds no live
   * entry. Then r1 is decided on another device and t1 suspends on Y's connect
   * (r2); a page past the grace names it and replaces the stale descriptor.
   */
  async function staleCardAfterCatalogPage() {
    clerum.catalogServer.setRows([approvalRow('c1', 't1')])
    hostSession = () =>
      serverSessionMessages(AGENT, 'c1', {
        state: 'awaiting_approval',
        activeTaskId: 't1',
        pendingApproval: { requestId: 'r1', displayName: 'search tool' },
      })
    clerum.rpc.loadSessionMessages.mockImplementation(() => hostSession())
    clerum.rpc.subscribeTaskProgress.mockRejectedValueOnce(new Error('stream refused'))
    await boot()
    await untilAwaiting('c1')
    await openChat('c1')
    await waitFor(() => expect(progressCard()?.requestId).toBe('r1'), SLOW)

    hostSession = () =>
      serverSessionMessages(AGENT, 'c1', {
        state: 'awaiting_approval',
        activeTaskId: 't1',
        pendingApproval: connectApproval(Y, 'r2'),
      })
    clerum.catalogServer.setRows([connectRow('c1', 't1', Y, 'r2')])
    advance(CATALOG_LAG_GRACE_MS)
    const loadsBeforePage = clerum.rpc.loadSessionMessages.mock.calls.length
    await nextHead()
    await waitFor(() => expect(sessionState('c1')?.pendingApproval).toBeUndefined(), SLOW)
    // The page itself re-derives nothing.
    expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(loadsBeforePage)
  }

  it('S-169j: the click refuses the stale request and repaints the card of the real one', async () => {
    await staleCardAfterCatalogPage()
    const loadsBeforeClick = clerum.rpc.loadSessionMessages.mock.calls.length

    await expect(decideFromCard('in_chat')).resolves.toBe('not_awaiting')
    expect(toastTexts()).toContain(REFUSED)
    expect(approves()).toHaveLength(0)
    await waitFor(
      () => expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(loadsBeforeClick + 1),
      SLOW
    )

    // The reconcile re-attaches t1's stream; the host replays the suspension it holds.
    await waitFor(() => expect(clerum.hasProgressHandler('t1')).toBe(true), SLOW)
    await act(async () => {
      clerum.emitTaskProgress('t1', { type: 'open', taskId: 't1', hostRef: AGENT })
      clerum.emitTaskProgress('t1', {
        type: 'suspended',
        data: {
          taskId: 't1',
          requestId: 'r2',
          displayName: `${Y} tool`,
          reason: 'connect_required',
          mcpServerName: Y,
        },
      })
    })

    await waitFor(() => expect(progressCard()?.requestId).toBe('r2'), SLOW)
    expect(sessionState('c1')?.pendingApproval).toMatchObject({ requestId: 'r2', mcpServerName: Y })
    expect(approves()).toHaveLength(0)
  })

  it('S-169j: a click while a decide is in flight re-derives nothing', async () => {
    await staleCardAfterCatalogPage()
    const approving = deferred<undefined>()
    approveMock().mockReturnValueOnce(approving.promise)
    await complete(Y)
    await waitFor(() => expect(approves()).toEqual([{ taskId: 't1', requestId: 'r2' }]), SLOW)
    expect(sessionState('c1')?.state).toBe('processing')
    const loadsBeforeClick = clerum.rpc.loadSessionMessages.mock.calls.length

    await expect(decideFromCard('in_chat')).resolves.toBe('not_awaiting')
    expect(toastTexts()).toContain(REFUSED)
    await settle()
    expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(loadsBeforeClick)

    await act(async () => {
      approving.resolve(undefined)
      await approving.promise
    })
  })

  it('S-169j: the bell on the stale request re-derives nothing', async () => {
    await staleCardAfterCatalogPage()
    const loadsBeforeClick = clerum.rpc.loadSessionMessages.mock.calls.length

    await expect(decideFromCard('inapp_bell')).resolves.toBe('not_awaiting')
    expect(toastTexts()).toContain(REFUSED)
    await settle()
    expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBe(loadsBeforeClick)
  })
})
