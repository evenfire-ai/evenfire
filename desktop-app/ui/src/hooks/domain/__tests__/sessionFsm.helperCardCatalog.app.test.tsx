// @vitest-environment jsdom
/**
 * A helper's card, then a focus refresh of the session catalog, through the
 * REAL app controller: the card arrives on the parent's stream (the committed
 * helper card fixture), the catalog lists the session as the Host's outbox
 * does (its stored state, `processing`, since a helper's card is never stored),
 * and the feeds publish that row past or inside the outbox grace. The Host's
 * read answers as its messages route does: the open card as `awaiting_approval`
 * with the stored card (the fixture's payload), or `processing` once the card
 * is gone. The observables are the Host reads, the badge and its card, and the
 * approve RPC an in-chat decision sends.
 *
 * Time: only `Date` is faked, so the outbox grace and the feeds' head cooldown
 * move with the system time while promises and `waitFor` run for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { RpcProxyClient } from '../../../../../src/rpcProxyClient'
import type {
  ApprovalDecisionResult,
  PendingApprovalLite,
  SessionMessagesResult,
} from '../../../../../src/types'
import {
  type RenderAppControllerResult,
  extendMockClerumForAppController,
  renderAppController,
} from './__fixtures__/appControllerHarness'
import { serverSessionMessages } from './__fixtures__/catalogFixtures'
import helperCardSuspended from './__fixtures__/helperCardSuspended.json'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = 'agent-a'
const KEY = `${AGENT}::c1`
const TASK_ID = helperCardSuspended.data.taskId
const REQUEST_ID = helperCardSuspended.data.requestId
const { taskId: _cardTask, alwaysApproveAllowed, ...cardFields } = helperCardSuspended.data
// The JSON import widens the fixture's `false` to boolean.
if (alwaysApproveAllowed !== false) throw new Error('the helper card fixture allows always-approve')
/** The Host's session view of the open card: the stored card, the stream's payload. */
const openCardView: PendingApprovalLite = { ...cardFields, alwaysApproveAllowed }
const BOOT = Date.parse('2026-05-04T09:00:00Z')
/** The Host's card expiry (`HELPER_CARD_EXPIRY_MS`). */
const CARD_EXPIRY_MS = 10 * 60_000
const SLOW = { timeout: 5000 } as const

let clerum: MockClerum
let app: RenderAppControllerResult | null = null
/** What the Host's messages route answers for c1. */
let hostC1: Partial<SessionMessagesResult> = {}

beforeEach(() => {
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(BOOT)
  clerum = installMockClerum()
  hostC1 = { state: 'processing', activeTaskId: TASK_ID }
  clerum.rpc.loadSessionMessages.mockImplementation(
    async (_host: unknown, _agent: unknown, chatId: string) =>
      chatId === 'c1'
        ? serverSessionMessages(AGENT, 'c1', hostC1)
        : serverSessionMessages(AGENT, chatId, { state: 'idle' })
  )
})

afterEach(() => {
  app?.unmount()
  app = null
  vi.restoreAllMocks()
  vi.useRealTimers()
  uninstallMockClerum()
})

async function settle(times = 3) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

const current = () => app!.result.current
const readsOfC1 = () =>
  clerum.rpc.loadSessionMessages.mock.calls.filter(call => call[2] === 'c1').length
const badge = () => current().sessionStateByChatKey[KEY]

type RpcMock = ReturnType<typeof vi.fn>
const approveMock = () => (clerum.rpc as unknown as { approveToolCall: RpcMock }).approveToolCall

/** The Host applying a decision, through the real RPC client. */
async function applied(): Promise<ApprovalDecisionResult> {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(JSON.stringify({ success: true }), {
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

/** c1's task runs a helper whose card reaches this device on the parent's stream. */
async function cardShownHere() {
  clerum.catalogServer.setRows([
    dbRow(AGENT, 'c1', BOOT - 60_000, { state: 'processing', activeTaskId: TASK_ID }),
    dbRow(AGENT, 'c2', BOOT - 120_000, { state: 'idle' }),
  ])
  extendMockClerumForAppController(clerum, { agentNames: [AGENT] })
  app = renderAppController()
  await waitFor(() => expect(current().booting).toBe(false), SLOW)
  await waitFor(() => expect(current().isAuthenticated).toBe(true), SLOW)
  await waitFor(() => expect(current().initialExperienceLoading).toBe(false), SLOW)
  act(() => {
    current().handleSelectChatAgent(AGENT, { chatId: 'c1' })
  })
  await waitFor(() => expect(current().activeChatId).toBe('c1'), SLOW)
  await waitFor(() => expect(clerum.hasProgressHandler(TASK_ID)).toBe(true), SLOW)
  await act(async () => {
    clerum.emitTaskProgress(TASK_ID, { type: 'open', taskId: TASK_ID, hostRef: AGENT })
    clerum.emitTaskProgress(TASK_ID, helperCardSuspended)
  })
  await settle()
  expect(badge()).toMatchObject({
    state: 'awaiting_approval',
    pendingApproval: { requestId: REQUEST_ID },
  })
  // While the card is open, the Host's session view shows it.
  hostC1 = { state: 'awaiting_approval', activeTaskId: TASK_ID, pendingApproval: openCardView }
}

/** The window regains focus `ms` after the card: the feeds' heads publish c1's row. */
async function focusRefreshAt(ms: number) {
  const before = clerum.catalogServer.calls.length
  vi.setSystemTime(BOOT + ms)
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await waitFor(() => expect(clerum.catalogServer.calls.length).toBeGreaterThan(before), SLOW)
  await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(0), SLOW)
  await settle(4)
}

function decideInChat() {
  return current().decideApproval({
    agentRef: AGENT,
    chatId: 'c1',
    taskId: TASK_ID,
    requestId: REQUEST_ID,
    decision: 'approve',
    source: 'in_chat',
  })
}

describe('a focus refresh over a helper card this device holds', () => {
  it.each([
    ['inside the grace (grace − 1 ms): no Host read', CATALOG_LAG_GRACE_MS - 1, 0],
    ['just past the grace (grace + 1 ms): one Host read', CATALOG_LAG_GRACE_MS + 1, 1],
    ['near the card expiry (599 s): one Host read', CARD_EXPIRY_MS - 1_000, 1],
  ] as const)(
    '%s; the Host still holds the card, so the card stays, the stream stays attached and the decision reaches the Host',
    async (_when, ms, reads) => {
      await cardShownHere()
      const readsBefore = readsOfC1()
      const subscriptionsBefore = clerum.rpc.subscribeTaskProgress.mock.calls.length

      await focusRefreshAt(ms)

      expect(readsOfC1() - readsBefore).toBe(reads)
      // The read re-attaches the task the stream already follows: no new subscription.
      expect(clerum.rpc.subscribeTaskProgress.mock.calls.length).toBe(subscriptionsBefore)
      expect(clerum.hasProgressHandler(TASK_ID)).toBe(true)
      expect(badge()).toMatchObject({
        state: 'awaiting_approval',
        activeTaskId: TASK_ID,
        pendingApproval: { requestId: REQUEST_ID, displayName: openCardView.displayName },
      })
      approveMock().mockImplementation(async () => {
        // The Host settles the card: its session view drops it.
        hostC1 = { state: 'processing', activeTaskId: TASK_ID }
        return applied()
      })
      let settlement: unknown
      await act(async () => {
        settlement = await decideInChat()
      })
      expect(settlement).toBe('ok')
      expect(approveMock().mock.calls.map(call => `${call[1]}/${call[2]}`)).toEqual([
        `${TASK_ID}/${REQUEST_ID}`,
      ])

      // The same stream still ends the turn.
      hostC1 = { state: 'idle' }
      await act(async () => {
        clerum.emitTaskProgress(TASK_ID, {
          type: 'terminal',
          data: { taskId: TASK_ID, status: 'completed' },
        })
      })
      await waitFor(() => expect(badge()?.state ?? 'idle').toBe('idle'), SLOW)
    }
  )

  it('an expired card: the Host no longer shows it, so the read drops it and the decision is refused here', async () => {
    await cardShownHere()
    hostC1 = { state: 'processing', activeTaskId: TASK_ID }
    const readsBefore = readsOfC1()

    await focusRefreshAt(CARD_EXPIRY_MS + 1_000)

    expect(readsOfC1() - readsBefore).toBe(1)
    await waitFor(() => expect(badge()?.state).toBe('processing'), SLOW)
    expect(badge()?.pendingApproval).toBeUndefined()
    let settlement: unknown
    await act(async () => {
      settlement = await decideInChat()
    })
    expect(settlement).toBe('not_awaiting')
    expect(approveMock()).not.toHaveBeenCalled()
  })
})
