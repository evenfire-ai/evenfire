// @vitest-environment jsdom
/**
 * A catalog badge lags on purpose, so opening its chat reads the Host and that
 * read decides the badge: an `idle` from the Host lowers it, any other answer
 * the idle branch settles leaves it to the catalog. Controller scenarios go
 * through the real `settleIdle`; store scenarios build the snapshot with the
 * same `settleIdleSnapshot`. Pages come from the contract's producer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext/types'
import { act, waitFor } from '@testing-library/react'
import { buildSessionCatalogPage } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { CATALOG_USER_ID, dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import {
  type SessionFsmStore,
  createSessionFsmStore,
  seedCatalogSnapshots,
  seedSessionSnapshots,
  settleIdleSnapshot,
} from '../sessionFsm'
import { deferred } from './__fixtures__/catalogFixtures'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = 'agent-x'
const CHAT = 'chat-c'
const OTHER = 'chat-d'
const KEY = makeTaskKey(AGENT, CHAT)
const MIN = 60_000

type PageRow = { state: 'idle' | 'processing' | 'awaiting_approval'; task?: string }

function seedPage(fsm: SessionFsmStore, row: PageRow, issueSeq: number, issuedAt: number) {
  const { items } = buildSessionCatalogPage(
    [
      dbRow(AGENT, CHAT, issuedAt, {
        state: row.state,
        activeTaskId: row.task ?? null,
        pendingApproval: row.state === 'awaiting_approval',
      }),
    ],
    { userId: CATALOG_USER_ID, teamId: null, agent: null, limit: 1 }
  )
  seedCatalogSnapshots(fsm, items, { issueSeq, issuedAt })
}

function view(fsm: SessionFsmStore) {
  const entry = fsm.getState(KEY)
  return { phase: entry?.phase ?? 'idle', source: entry?.source }
}

describe('store: the Host read over a catalog badge', () => {
  const T0 = Date.UTC(2026, 11, 16, 9)
  let now = T0
  let fsm: SessionFsmStore
  beforeEach(() => {
    now = T0
    fsm = createSessionFsmStore({ now: () => now })
  })

  it('S-18-a1 (send in the gap): the idle read before a send is dropped, the send stands', () => {
    seedPage(fsm, { state: 'awaiting_approval', task: 't1' }, 1, now)
    const readEpoch = fsm.getState(KEY)!.epoch
    fsm.dispatch(KEY, { type: 'SEND_STARTED' })
    fsm.dispatch(KEY, settleIdleSnapshot({ state: 'idle' }, readEpoch))
    expect(view(fsm)).toEqual({ phase: 'sending', source: 'local' })
  })

  it('S-18-a4: once the Host lowered the badge, a lagging page within the grace does not raise it', () => {
    seedPage(fsm, { state: 'awaiting_approval', task: 't1' }, 1, now)
    fsm.dispatch(KEY, settleIdleSnapshot({ state: 'idle' }, fsm.getState(KEY)!.epoch))
    expect(view(fsm)).toEqual({ phase: 'idle', source: 'local' })
    now += MIN
    seedPage(fsm, { state: 'awaiting_approval', task: 't1' }, 2, now)
    expect(view(fsm).phase).toBe('idle')
  })

  it('S-18-a5 (a): an idle without epoch or mark leaves a catalog badge and its clock alone', () => {
    seedPage(fsm, { state: 'processing', task: 't1' }, 1, now)
    const clock = fsm.getCatalogClock(KEY)
    now += MIN
    seedSessionSnapshots(fsm, AGENT, [{ chatId: CHAT, state: 'idle' }])
    expect(view(fsm)).toEqual({ phase: 'processing', source: 'catalog' })
    expect(fsm.getCatalogClock(KEY)).toEqual(clock)
  })

  it('S-18-a8: an idle without epoch never lowers a chat this device follows', () => {
    fsm.dispatch(KEY, { type: 'SEND_STARTED', taskId: 't1' })
    fsm.dispatch(KEY, { type: 'TASK_CREATED', taskId: 't1' })
    seedSessionSnapshots(fsm, AGENT, [{ chatId: CHAT, state: 'idle' }])
    expect(view(fsm)).toEqual({ phase: 'processing', source: undefined })
  })
})

describe('controller: opening a chat with a catalog badge', () => {
  let clerum: MockClerum
  let onResume: (() => void) | null = null

  beforeEach(() => {
    clerum = installMockClerum()
    onResume = null
    ;(window.clerum as unknown as { system: unknown }).system = {
      onResume: (callback: () => void) => {
        onResume = callback
        return () => undefined
      },
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    uninstallMockClerum()
  })

  async function mount() {
    const rendered = renderController()
    await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())
    await waitFor(() => expect(onResume).not.toBeNull())
    return { ...rendered, fsm: rendered.result.current.sessionFsmStore }
  }

  function hostAnswers(answer: { state?: string; activeTaskId?: string }) {
    clerum.rpc.loadSessionMessages.mockImplementation(
      async (_host: unknown, _agent: unknown, chatId: string) =>
        ({ agent: AGENT, chatId, turns: [], ...answer }) as never
    )
  }

  const readsOf = (chatId: string) =>
    clerum.rpc.loadSessionMessages.mock.calls.filter(call => call[2] === chatId).length

  async function open(
    result: Awaited<ReturnType<typeof mount>>['result'],
    fsm: SessionFsmStore,
    chatId: string
  ) {
    const before = readsOf(chatId)
    await act(async () => {
      await result.current.switchToChat(AGENT, chatId)
    })
    await waitFor(() => expect(readsOf(chatId)).toBeGreaterThan(before))
    await waitFor(() => expect(fsm.getState(makeTaskKey(AGENT, chatId))?.syncing).not.toBe(true))
  }

  /** Switches away and fires `system:resume`; returns the Host reads of CHAT it caused. */
  async function resumeReads(
    result: Awaited<ReturnType<typeof mount>>['result'],
    fsm: SessionFsmStore
  ) {
    hostAnswers({ state: 'idle' })
    await open(result, fsm, OTHER)
    const before = readsOf(CHAT)
    // A followed chat resumes in the same tick: once its read lands, CHAT's would have too.
    const probe = makeTaskKey(AGENT, OTHER)
    act(() => {
      fsm.dispatch(probe, { type: 'SEND_STARTED', taskId: 'probe' })
      fsm.dispatch(probe, { type: 'TASK_CREATED', taskId: 'probe' })
    })
    const probeReads = readsOf(OTHER)
    act(() => onResume!())
    await waitFor(() => expect(readsOf(OTHER)).toBeGreaterThan(probeReads))
    return readsOf(CHAT) - before
  }

  it.each([
    ['awaiting_approval', 'S-18-a1'],
    ['processing', 'S-18-a2'],
  ] as const)(
    '%s badge, Host idle (%s): the badge goes idle and the chat is followed here',
    async (state, _scenario) => {
      const { result, fsm } = await mount()
      act(() => seedPage(fsm, { state, task: 't1' }, 1, Date.now()))
      expect(view(fsm)).toEqual({ phase: state, source: 'catalog' })
      hostAnswers({ state: 'idle' })
      await open(result, fsm, CHAT)
      expect(view(fsm)).toEqual({ phase: 'idle', source: 'local' })
      expect(result.current.sessionStateByChatKey[KEY]?.state ?? 'idle').toBe('idle')
    }
  )

  it('S-18-a11 (a): the real settleIdle marks a Host idle, so the badge goes idle', async () => {
    const { result, fsm } = await mount()
    act(() => seedPage(fsm, { state: 'awaiting_approval', task: 't1' }, 1, Date.now()))
    hostAnswers({ state: 'idle' })
    await open(result, fsm, CHAT)
    expect(view(fsm).phase).toBe('idle')
  })

  it.each([
    ['awaiting_approval without a task', { state: 'awaiting_approval' }],
    ['processing without a task', { state: 'processing' }],
    ['no state', {}],
  ] as const)(
    'S-18-a10 / S-18-a11 (b): Host %s keeps the catalog badge, resume skips it, a page past the grace lands',
    async (_label, answer) => {
      const { result, fsm } = await mount()
      act(() => seedPage(fsm, { state: 'awaiting_approval', task: 't1' }, 1, Date.now()))
      hostAnswers(answer)
      await open(result, fsm, CHAT)
      expect(view(fsm)).toEqual({ phase: 'awaiting_approval', source: 'catalog' })
      expect(result.current.sessionStateByChatKey[KEY]?.state).toBe('awaiting_approval')

      expect(await resumeReads(result, fsm)).toBe(0)

      act(() => seedPage(fsm, { state: 'idle' }, 2, Date.now() + CATALOG_LAG_GRACE_MS))
      expect(view(fsm).phase).toBe('idle')
    }
  )

  it('S-18-a5 (b): an idle read of an earlier incarnation of the chat leaves the new badge', async () => {
    const { result, fsm } = await mount()
    // Two finished sends: the entry this device follows is at epoch 2.
    act(() => {
      for (const task of ['t0', 't1']) {
        fsm.dispatch(KEY, { type: 'SEND_STARTED', taskId: task })
        fsm.dispatch(KEY, { type: 'STREAM_TERMINAL', taskId: task, status: 'completed' })
      }
    })
    expect(fsm.getState(KEY)?.epoch).toBe(2)
    const read = deferred<unknown>()
    clerum.rpc.loadSessionMessages.mockImplementation(() => read.promise as never)
    let opened: Promise<unknown> = Promise.resolve()
    act(() => {
      opened = result.current.switchToChat(AGENT, CHAT)
    })
    await waitFor(() => expect(readsOf(CHAT)).toBe(1))
    // While the read is out, the chat is torn down and a page raises a new badge.
    act(() => {
      fsm.dispatch(KEY, { type: 'CHAT_DELETED' })
      seedPage(fsm, { state: 'awaiting_approval', task: 't2' }, 1, Date.now())
    })
    expect(view(fsm)).toEqual({ phase: 'awaiting_approval', source: 'catalog' })
    await act(async () => {
      read.resolve({ agent: AGENT, chatId: CHAT, turns: [], state: 'idle' })
      await opened
    })
    await waitFor(() => expect(fsm.getState(KEY)?.syncing).not.toBe(true))
    expect(view(fsm)).toEqual({ phase: 'awaiting_approval', source: 'catalog' })
    expect(fsm.getState(KEY)?.activeTaskId).toBe('t2')

    expect(await resumeReads(result, fsm)).toBe(0)
  })
})
