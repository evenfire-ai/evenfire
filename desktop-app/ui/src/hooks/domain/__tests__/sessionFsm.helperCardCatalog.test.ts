/**
 * A catalog page over a helper's card this device holds. The Host keeps the
 * card for ten minutes, but never stores it in the session: the catalog lists
 * the card's task as `processing` the whole time. A page past the outbox grace
 * must not drop the card on its own, or a decision made then is refused here
 * (`not_awaiting`) while the Host still waits for it. The page asks for a read
 * of the live session instead, and the Host's answer keeps, replaces or drops
 * the card.
 *
 * Through the real store, the real reconcile gate (its live and idle branches
 * dispatch as `useAgentChatController.ts` does) and the real `decideApproval`.
 * The card is the committed helper card fixture; the Host's session view of it
 * is that payload without its task id (`sessionStateView` returns the stored
 * card, which the broker kept as the stream carried it), parsed by the real
 * RPC client. Pages are encoded by the catalog contract's producer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { buildSessionCatalogPage } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { CATALOG_USER_ID, dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { PendingApprovalLite, SessionMessagesResult } from '../../../../../src/types'
import { type DecideApprovalDeps, decideApproval } from '../approvalDecision'
import { createReconcileChat } from '../reconcileChat'
import {
  type SessionFsmEffect,
  createSessionFsmStore,
  projectSessionState,
  seedCatalogSnapshots,
  settleIdleSnapshot,
} from '../sessionFsm'
import { serverSessionMessages } from './__fixtures__/catalogFixtures'
import helperCardSuspended from './__fixtures__/helperCardSuspended.json'

const AGENT = 'agent-x'
const CHAT = 'chat-1'
const KEY = makeTaskKey(AGENT, CHAT)
const TASK_ID = helperCardSuspended.data.taskId
const REQUEST_ID = helperCardSuspended.data.requestId
const { taskId: _cardTask, alwaysApproveAllowed, ...cardFields } = helperCardSuspended.data
// The JSON import widens the fixture's `false` to boolean.
if (alwaysApproveAllowed !== false) throw new Error('the helper card fixture allows always-approve')
/** The Host's session view of the open card: the stored card, the stream's payload. */
const openCardView: PendingApprovalLite = { ...cardFields, alwaysApproveAllowed }
/** The broker's next queued card, shown once the first one is settled. */
const NEXT_REQUEST_ID = `${REQUEST_ID}-next`
const T0 = Date.UTC(2026, 11, 18, 12)
/** The Host's card expiry (`HELPER_CARD_EXPIRY_MS`). */
const CARD_EXPIRY_MS = 10 * 60_000

afterEach(() => {
  vi.restoreAllMocks()
})

/** The live session as the Host's messages route answers it. */
type HostView = Partial<Pick<SessionMessagesResult, 'state' | 'activeTaskId' | 'pendingApproval'>>
const cardOpen = (): HostView => ({
  state: 'awaiting_approval',
  activeTaskId: TASK_ID,
  pendingApproval: openCardView,
})
const cardGone = (): HostView => ({ state: 'processing', activeTaskId: TASK_ID })
const nextCard = (): HostView => ({
  state: 'awaiting_approval',
  activeTaskId: TASK_ID,
  pendingApproval: { ...openCardView, requestId: NEXT_REQUEST_ID },
})
const taskEnded = (): HostView => ({ state: 'idle' })

function world() {
  let now = T0
  let seq = 0
  let host: HostView = cardOpen()
  const fsm = createSessionFsmStore({ now: () => now, currentCatalogSequence: () => seq })
  const loadSessionMessages = vi.fn(async (agentRef: string, chatId: string) =>
    serverSessionMessages(agentRef, chatId, host)
  )
  const reconcile = createReconcileChat({
    fsm,
    loadSessionMessages,
    attachLiveTask: async (chatKey, resp, snapshotEpoch) => {
      fsm.dispatch(chatKey, {
        type: 'SERVER_SNAPSHOT',
        state: resp.state ?? 'idle',
        activeTaskId: resp.activeTaskId,
        pendingApproval: resp.pendingApproval,
        tokens: resp.tokens,
        snapshotEpoch,
      })
      return 'reconcile_rejoined'
    },
    settleIdle: async (chatKey, resp, snapshotEpoch) => {
      fsm.dispatch(chatKey, settleIdleSnapshot(resp, snapshotEpoch))
      return 'noop'
    },
    revokeAccess: () => undefined,
    holdAccess: () => undefined,
    isNetworkError: () => false,
    isHttp404: () => false,
    isAuthorizationError: () => false,
    isConfirmedHostAccessRevoked: () => false,
    telemetry: () => undefined,
  })
  const runs: Promise<unknown>[] = []
  /** The `schedule_reconcile` case of the chat controller's effects runner. */
  const runEffects = (chatKey: string, effects: SessionFsmEffect[]) => {
    for (const effect of effects) {
      if (effect.type === 'schedule_reconcile') {
        runs.push(reconcile(chatKey, { reason: effect.reason }))
      }
    }
  }
  const approve = vi.fn<DecideApprovalDeps['approve']>(async () => ({ success: true }))
  return {
    fsm,
    loadSessionMessages,
    approve,
    at(ms: number) {
      now = ms
    },
    hostShows(view: HostView) {
      host = view
    },
    /** The card reaches this device on the parent's stream. */
    cardArrives() {
      fsm.dispatch(KEY, { type: 'SEND_STARTED', taskId: TASK_ID })
      fsm.dispatch(KEY, { type: 'TASK_CREATED', taskId: TASK_ID })
      fsm.dispatch(KEY, {
        type: 'STREAM_SUSPENDED',
        taskId: TASK_ID,
        approval: openCardView,
      })
    },
    /** A focus refresh: one page for the chat, issued now. */
    page(row: { state: string; activeTaskId: string | null }) {
      seq += 1
      const { items } = buildSessionCatalogPage(
        [dbRow(AGENT, CHAT, now, { ...row, pendingApproval: false })],
        { userId: CATALOG_USER_ID, teamId: null, agent: null, limit: 1 }
      )
      seedCatalogSnapshots(fsm, items, { issueSeq: seq, issuedAt: now }, runEffects)
    },
    async readsSettled() {
      await Promise.all(runs.splice(0))
    },
    decide(requestId: string) {
      return decideApproval(
        {
          fsm,
          approve,
          deny: vi.fn(async () => ({ success: true })),
          reconcile: vi.fn(),
          resolveApprovalNotification: vi.fn(),
          pushToast: vi.fn(),
        },
        {
          agentRef: AGENT,
          chatId: CHAT,
          taskId: TASK_ID,
          requestId,
          decision: 'approve',
          source: 'in_chat',
        }
      )
    },
  }
}

const card = (w: ReturnType<typeof world>) => {
  const entry = w.fsm.getState(KEY)
  return entry ? projectSessionState(entry) : undefined
}

const stillShowsCard = (w: ReturnType<typeof world>, requestId = REQUEST_ID) =>
  expect(card(w)).toMatchObject({
    state: 'awaiting_approval',
    activeTaskId: TASK_ID,
    pendingApproval: { requestId, displayName: openCardView.displayName },
  })

describe('a catalog page over a helper card this device holds', () => {
  it('guard: inside the grace (grace − 1 ms) the page is held, the Host is not read, and the decision reaches the Host', async () => {
    const w = world()
    w.cardArrives()

    w.at(T0 + CATALOG_LAG_GRACE_MS - 1)
    w.page({ state: 'processing', activeTaskId: TASK_ID })
    await w.readsSettled()

    expect(w.loadSessionMessages).not.toHaveBeenCalled()
    stillShowsCard(w)
    expect(await w.decide(REQUEST_ID)).toBe('ok')
    expect(w.approve).toHaveBeenCalledWith(expect.objectContaining({ requestId: REQUEST_ID }))
  })

  it.each([
    ['just past the grace (grace + 1 ms)', CATALOG_LAG_GRACE_MS + 1],
    ['near the card expiry (599 s)', CARD_EXPIRY_MS - 1_000],
  ])(
    '%s, a page showing the task processing keeps the card until the live session answers; the Host still holds it, so the decision reaches the Host',
    async (_when, ms) => {
      const w = world()
      w.cardArrives()

      w.at(T0 + ms)
      w.page({ state: 'processing', activeTaskId: TASK_ID })

      // The page alone does not drop the card: it asked for one Host read.
      stillShowsCard(w)
      expect(w.loadSessionMessages).toHaveBeenCalledTimes(1)
      expect(w.loadSessionMessages).toHaveBeenCalledWith(AGENT, CHAT, undefined, expect.anything())

      await w.readsSettled()
      stillShowsCard(w)

      expect(await w.decide(REQUEST_ID)).toBe('ok')
      expect(w.approve).toHaveBeenCalledTimes(1)
      expect(w.approve).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: TASK_ID, requestId: REQUEST_ID })
      )
    }
  )

  it('the read is local activity: a second page of the same refresh is held and reads nothing more', async () => {
    const w = world()
    w.cardArrives()

    w.at(T0 + CATALOG_LAG_GRACE_MS + 1)
    w.page({ state: 'processing', activeTaskId: TASK_ID })
    w.page({ state: 'processing', activeTaskId: TASK_ID })
    await w.readsSettled()

    expect(w.loadSessionMessages).toHaveBeenCalledTimes(1)
    stillShowsCard(w)
  })

  it('an expired card: the Host no longer shows it, so the read drops it and a decision is refused here', async () => {
    const w = world()
    w.cardArrives()
    w.hostShows(cardGone())

    w.at(T0 + CARD_EXPIRY_MS + 1_000)
    w.page({ state: 'processing', activeTaskId: TASK_ID })
    await w.readsSettled()

    expect(w.loadSessionMessages).toHaveBeenCalledTimes(1)
    expect(card(w)).toMatchObject({ state: 'processing', activeTaskId: TASK_ID })
    expect(card(w)?.pendingApproval).toBeUndefined()
    expect(await w.decide(REQUEST_ID)).toBe('not_awaiting')
    expect(w.approve).not.toHaveBeenCalled()
  })

  it('the Host shows the next queued card: the read replaces the card with it', async () => {
    const w = world()
    w.cardArrives()
    w.hostShows(nextCard())

    w.at(T0 + CATALOG_LAG_GRACE_MS + 1)
    w.page({ state: 'processing', activeTaskId: TASK_ID })
    await w.readsSettled()

    stillShowsCard(w, NEXT_REQUEST_ID)
    expect(await w.decide(REQUEST_ID)).toBe('not_awaiting')
    expect(await w.decide(NEXT_REQUEST_ID)).toBe('ok')
    expect(w.approve).toHaveBeenCalledTimes(1)
    expect(w.approve).toHaveBeenCalledWith(expect.objectContaining({ requestId: NEXT_REQUEST_ID }))
  })

  // Known limit: an idle read never lowers a phase this device follows
  // (`SERVER_SNAPSHOT`), so the card stays until the next page past the grace.
  it('the task ended before the read: the card stays, a click still reaches the Host, and the next terminal page clears it', async () => {
    const w = world()
    w.cardArrives()
    w.hostShows(taskEnded())

    w.at(T0 + CATALOG_LAG_GRACE_MS + 1)
    w.page({ state: 'processing', activeTaskId: TASK_ID })
    await w.readsSettled()

    expect(w.loadSessionMessages).toHaveBeenCalledTimes(1)
    stillShowsCard(w)
    expect(await w.decide(REQUEST_ID)).toBe('ok')
    expect(w.approve).toHaveBeenCalledTimes(1)

    w.at(T0 + 2 * CATALOG_LAG_GRACE_MS + 2)
    w.page({ state: 'idle', activeTaskId: null })
    await w.readsSettled()

    expect(w.loadSessionMessages).toHaveBeenCalledTimes(1)
    expect(card(w)).toMatchObject({ state: 'idle', activeTaskId: undefined })
  })

  it.each([
    [
      'another task',
      { state: 'processing', activeTaskId: 'fixture-helper-card-task-next' },
      { state: 'processing', activeTaskId: 'fixture-helper-card-task-next' },
    ],
    ['a terminal state', { state: 'idle', activeTaskId: null }, { state: 'idle' }],
  ] as const)(
    'as before, a page past the grace for %s drops the card without reading the Host',
    async (_label, row, badge) => {
      const w = world()
      w.cardArrives()

      w.at(T0 + CATALOG_LAG_GRACE_MS + 1)
      w.page(row)
      await w.readsSettled()

      expect(w.loadSessionMessages).not.toHaveBeenCalled()
      expect(card(w)).toMatchObject(badge)
      expect(card(w)?.pendingApproval).toBeUndefined()
      expect(await w.decide(REQUEST_ID)).toBe('not_awaiting')
      expect(w.approve).not.toHaveBeenCalled()
    }
  )
})
