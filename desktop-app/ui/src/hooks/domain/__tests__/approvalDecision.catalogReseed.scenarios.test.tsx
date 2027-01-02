// @vitest-environment jsdom
/**
 * Deciding an approval whose chat the session catalog re-seeded without its
 * descriptor, through the REAL app controller: the bell (`handle*Notification`),
 * the OS notification's action (the same `decideApproval` call with
 * `source: 'desktop_notification'`), the real reconcile and the real
 * notification resolver. Catalog rows cross the outbox contract
 * (`suspendedHostRow`), Host answers to approve/deny go through the real RPC
 * client. The observables are the approve/deny RPCs, the toasts, the badge and
 * the notification's resolved state (its buttons and its "Denied" pill).
 *
 * Time: only `Date` is faked, so the catalog's outbox grace and the feeds'
 * head cooldown move with `advance()` while promises run for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { dbRow, suspendedHostRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { RpcProxyClient } from '../../../../../src/rpcProxyClient'
import type { ApprovalDecisionResult, SessionMessagesResult } from '../../../../../src/types'
import type { AppNotification } from '../../../uiTypes'
import type { ApprovalDecisionTarget } from '../approvalDecision'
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
const BOOT = Date.parse('2026-05-04T09:00:00Z')
const ROW_AT = Date.parse('2026-05-04T08:00:00Z')
/** Past the feeds' 30 s head cooldown. */
const PAST_HEAD_COOLDOWN_MS = 31_000
const SLOW = { timeout: 5000 } as const
const KEY = `${AGENT}::c1`

let clerum: MockClerum
let handle: AppControllerClerumHandle
let app: RenderAppControllerResult | null = null
/** What the Host answers for a read of c1. */
let hostC1: Partial<SessionMessagesResult> = {}

beforeEach(() => {
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(BOOT)
  clerum = installMockClerum()
  hostC1 = { state: 'processing', activeTaskId: 't1' }
  clerum.rpc.loadSessionMessages.mockImplementation(
    async (_host: unknown, _agent: unknown, chatId: string) =>
      chatId === 'c1'
        ? serverSessionMessages(AGENT, 'c1', hostC1)
        : serverSessionMessages(AGENT, chatId, { state: 'idle' })
  )
})

afterEach(async () => {
  try {
    // A decision starts a reconcile of c1 that nothing awaits, and unmounting the
    // app does not stop it: left running, it rejoins t1 on the next test's bridge
    // and takes that test's progress events. `syncing` clears as it rejoins.
    if (app) {
      await waitFor(() => expect(current().sessionStateByChatKey[KEY]?.syncing).toBeFalsy(), SLOW)
    }
  } finally {
    app?.unmount()
    app = null
    vi.restoreAllMocks()
    vi.useRealTimers()
    uninstallMockClerum()
  }
})

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms)
}

async function settle(times = 3) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

const current = () => app!.result.current

async function boot() {
  handle = extendMockClerumForAppController(clerum, { agentNames: [AGENT] })
  app = renderAppController()
  await waitFor(() => expect(current().booting).toBe(false), SLOW)
  await waitFor(() => expect(current().isAuthenticated).toBe(true), SLOW)
  await waitFor(() => expect(current().initialExperienceLoading).toBe(false), SLOW)
}

// ─── The Host, through the real RPC client ────────────────────────────────────

async function hostDecisionAnswer(body: unknown): Promise<ApprovalDecisionResult> {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  )
  try {
    return await new RpcProxyClient().approveToolCall('rpc-token', AGENT, 'task', 'request')
  } finally {
    fetchMock.mockRestore()
  }
}

/** The Host refusing a request another surface or device decided first. */
const alreadyDecided = () =>
  hostDecisionAnswer({ success: false, error: 'No pending approval for request r1' })
const applied = () => hostDecisionAnswer({ success: true })

/** The rejection the renderer sees when the RPC fails upstream. */
async function upstreamFailure(): Promise<Error> {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('upstream failed', { status: 502 }))
  try {
    await new RpcProxyClient().approveToolCall('rpc-token', AGENT, 'task', 'request')
  } catch (error) {
    return wrapLikeElectronIpc('rpc:approveToolCall', error as Error)
  } finally {
    fetchMock.mockRestore()
  }
  throw new Error('approve resolved; expected a rejection')
}

type RpcMock = ReturnType<typeof vi.fn>
const approveMock = () => (clerum.rpc as unknown as { approveToolCall: RpcMock }).approveToolCall
const denyMock = () => (clerum.rpc as unknown as { denyToolCall: RpcMock }).denyToolCall
const rpcs = () => [
  ...approveMock().mock.calls.map(call => `approve ${call[1]}/${call[2]}`),
  ...denyMock().mock.calls.map(call => `deny ${call[1]}/${call[2]}`),
]

// ─── Observables ──────────────────────────────────────────────────────────────

const badge = () => current().sessionStateByChatKey[KEY]?.state ?? 'idle'
const toasts = () => current().toasts.map(toast => toast.text)
const notification = (): AppNotification =>
  current().notifications.find(item => item.approval?.requestId === 'r1')!
/** What the bell's panel shows for the notification (`HeaderActions`). */
function panel() {
  const item = notification()
  return {
    buttons: item.kind === 'approval_required' && !item.approvalState,
    deniedPill: item.approvalState === 'denied',
  }
}

// ─── Staging ──────────────────────────────────────────────────────────────────

async function open(chatId: string) {
  act(() => {
    current().handleSelectChatAgent(AGENT, { chatId })
  })
  await waitFor(() => expect(current().activeChatId).toBe(chatId), SLOW)
  await settle()
}

/** c1's task t1 suspends on r1 on this device: a bell notification with a descriptor. */
async function notifiedHere() {
  clerum.catalogServer.setRows([dbRow(AGENT, 'c2', BOOT + 60_000, { state: 'idle' })])
  await boot()
  await open('c1')
  await waitFor(() => expect(clerum.hasProgressHandler('t1')).toBe(true), SLOW)
  await act(async () => {
    clerum.emitTaskProgress('t1', { type: 'open', taskId: 't1', hostRef: AGENT })
    clerum.emitTaskProgress('t1', {
      type: 'suspended',
      data: { taskId: 't1', requestId: 'r1', displayName: 'search tool' },
    })
  })
  await settle()
  await waitFor(() => expect(notification()).toBeTruthy(), SLOW)
  await open('c2')
}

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

/**
 * Team A→B→A: the FSM is reset (entries and clocks), the notification stays,
 * and a page of the lagging outbox re-seeds c1 awaiting with no descriptor.
 */
async function reseededAfterTeamRoundTrip() {
  await notifiedHere()
  clerum.catalogServer.setRows([
    suspendedHostRow(AGENT, 'c1', ROW_AT, { activeTaskId: 't1' }),
    dbRow(AGENT, 'c2', BOOT + 60_000, { state: 'idle' }),
  ])
  for (const teamId of ['team-2', 'team-1']) {
    await act(async () => {
      await current().handleEnsureTeamContext({ teamId })
    })
    await settle()
  }
  await nextHead()
  await waitFor(() => expect(badge()).toBe('awaiting_approval'), SLOW)
  expect(notification().approvalState).toBeUndefined()
}

function osAction(decision: 'approve' | 'deny'): ApprovalDecisionTarget {
  const item = notification()
  return {
    agentRef: AGENT,
    chatId: item.chatId ?? '',
    teamId: item.teamId,
    taskId: item.approval!.taskId,
    requestId: item.approval!.requestId,
    decision,
    source: 'desktop_notification',
  }
}

async function bell(decision: 'approve' | 'deny') {
  const item = notification()
  return decision === 'approve'
    ? current().handleApproveNotification(item)
    : current().handleDenyNotification(item)
}

describe('a catalog re-seed without descriptor', () => {
  it('after a team round trip the bell decides the request: one approve, resolved as approved', async () => {
    await reseededAfterTeamRoundTrip()
    approveMock().mockResolvedValue(await applied())
    await act(async () => {
      await bell('approve')
    })
    await settle()
    expect(rpcs()).toEqual(['approve t1/r1'])
    expect(notification().approvalState).toBe('approved')
    expect(toasts()).toContain('Approved request for agent-a.')
    expect(toasts()).not.toContain('That request was already handled.')
  })

  it('the OS notification decides it the same way', async () => {
    await reseededAfterTeamRoundTrip()
    approveMock().mockResolvedValue(await applied())
    await act(async () => {
      await current().decideApproval(osAction('approve'))
    })
    await settle()
    expect(rpcs()).toEqual(['approve t1/r1'])
    expect(notification().approvalState).toBe('approved')
  })

  it('a Deny on a request another device approved resolves neutral: no buttons, no "Denied"', async () => {
    await reseededAfterTeamRoundTrip()
    denyMock().mockResolvedValue(await alreadyDecided())
    await act(async () => {
      await bell('deny')
    })
    await settle()
    expect(rpcs()).toEqual(['deny t1/r1'])
    expect(panel()).toEqual({ buttons: false, deniedPill: false })
    expect(toasts()).toContain('That request was already decided.')
  })

  it('once resolved neutral, the bell decides nothing more', async () => {
    await reseededAfterTeamRoundTrip()
    denyMock().mockResolvedValue(await alreadyDecided())
    await act(async () => {
      await bell('deny')
    })
    await settle()
    await act(async () => {
      await current().handleApproveNotification(notification())
    })
    await settle()
    expect(rpcs()).toEqual(['deny t1/r1'])
    expect(panel().buttons).toBe(false)
  })

  it('the RPC fails and the reconcile finds the Host idle: the badge goes idle, the notification stays open', async () => {
    await reseededAfterTeamRoundTrip()
    const failure = await upstreamFailure()
    approveMock().mockRejectedValue(failure)
    hostC1 = { state: 'idle' }
    await act(async () => {
      await bell('approve')
    })
    await waitFor(() => expect(badge()).toBe('idle'), SLOW)
    await settle()
    expect(badge()).toBe('idle')
    expect(rpcs()).toEqual(['approve t1/r1'])
    expect(panel().buttons).toBe(true)
    expect(toasts().some(text => text.startsWith('Failed to approve request'))).toBe(true)
  })

  it('a Deny the Host already took, with the Host idle: the badge settles idle and the notification resolves neutral', async () => {
    await reseededAfterTeamRoundTrip()
    denyMock().mockResolvedValue(await alreadyDecided())
    hostC1 = { state: 'idle' }
    await act(async () => {
      await bell('deny')
    })
    await waitFor(() => expect(badge()).toBe('idle'), SLOW)
    await settle()
    expect(badge()).toBe('idle')
    expect(panel()).toEqual({ buttons: false, deniedPill: false })
  })

  it.each(['applied first', 'refused first'] as const)(
    'Deny from the bell and from the OS (%s): two RPCs, the pill says Denied',
    async order => {
      await reseededAfterTeamRoundTrip()
      const bellAnswer = deferred<ApprovalDecisionResult>()
      const osAnswer = deferred<ApprovalDecisionResult>()
      denyMock()
        .mockImplementationOnce(() => bellAnswer.promise)
        .mockImplementationOnce(() => osAnswer.promise)
      let decisions: Promise<unknown>[] = []
      act(() => {
        decisions = [bell('deny'), current().decideApproval(osAction('deny'))]
      })
      await settle()
      const [okAnswer, refused] = [await applied(), await alreadyDecided()]
      if (order === 'applied first') {
        await act(async () => bellAnswer.resolve(okAnswer))
        await settle()
        await act(async () => osAnswer.resolve(refused))
      } else {
        await act(async () => osAnswer.resolve(refused))
        await settle()
        await act(async () => bellAnswer.resolve(okAnswer))
      }
      await act(async () => {
        await Promise.all(decisions)
      })
      await settle()
      expect(rpcs()).toEqual(['deny t1/r1', 'deny t1/r1'])
      expect(panel()).toEqual({ buttons: false, deniedPill: true })
    }
  )

  it('both answers resolve in the same tick: the pill says Denied', async () => {
    await reseededAfterTeamRoundTrip()
    const bellAnswer = deferred<ApprovalDecisionResult>()
    const osAnswer = deferred<ApprovalDecisionResult>()
    denyMock()
      .mockImplementationOnce(() => bellAnswer.promise)
      .mockImplementationOnce(() => osAnswer.promise)
    let decisions: Promise<unknown>[] = []
    act(() => {
      decisions = [bell('deny'), current().decideApproval(osAction('deny'))]
    })
    await settle()
    const [okAnswer, refused] = [await applied(), await alreadyDecided()]
    await act(async () => {
      osAnswer.resolve(refused)
      bellAnswer.resolve(okAnswer)
      await Promise.all(decisions)
    })
    await settle()
    expect(rpcs()).toEqual(['deny t1/r1', 'deny t1/r1'])
    expect(panel()).toEqual({ buttons: false, deniedPill: true })
  })

  it.each(['card first', 'bell first'] as const)(
    'an Approve from the bell in flight, the chat opened, Deny on its card (%s answered first): the pill follows the Host',
    async order => {
      await reseededAfterTeamRoundTrip()
      const bellAnswer = deferred<ApprovalDecisionResult>()
      approveMock().mockImplementationOnce(() => bellAnswer.promise)
      let bellDecision: Promise<unknown> = Promise.resolve()
      act(() => {
        bellDecision = bell('approve')
      })
      await settle()
      // The chat's read lands before the approve: the Host still awaits r1.
      hostC1 = {
        state: 'awaiting_approval',
        activeTaskId: 't1',
        pendingApproval: { requestId: 'r1', displayName: 'search tool' },
      }
      await open('c1')
      await waitFor(() => expect(badge()).toBe('awaiting_approval'), SLOW)
      const cardAnswer = deferred<ApprovalDecisionResult>()
      denyMock().mockImplementationOnce(() => cardAnswer.promise)
      let cardDecision: Promise<unknown> = Promise.resolve()
      act(() => {
        cardDecision = current().decideApproval({
          agentRef: AGENT,
          chatId: 'c1',
          taskId: 't1',
          requestId: 'r1',
          decision: 'deny',
          source: 'in_chat',
        })
      })
      await settle()
      const [okAnswer, refused] = [await applied(), await alreadyDecided()]
      if (order === 'card first') {
        await act(async () => cardAnswer.resolve(okAnswer))
        await settle()
        await act(async () => bellAnswer.resolve(refused))
      } else {
        await act(async () => bellAnswer.resolve(refused))
        await settle()
        await act(async () => cardAnswer.resolve(okAnswer))
      }
      await act(async () => {
        await Promise.all([bellDecision, cardDecision])
      })
      await settle()
      expect(rpcs()).toEqual(['approve t1/r1', 'deny t1/r1'])
      expect(panel()).toEqual({ buttons: false, deniedPill: true })
    }
  )
})
