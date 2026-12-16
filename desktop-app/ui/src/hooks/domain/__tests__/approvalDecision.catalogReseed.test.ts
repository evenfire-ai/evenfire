/**
 * Step 1 of `decideApproval` over entries the session catalog seeded, on the
 * real store. Pages come from the contract's producer; Host answers are the
 * real RPC client's (see `approvalDecision.catalogReseed.scenarios.test.tsx`
 * for the surfaces wired through the app controller).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { buildSessionCatalogPage } from '@clerum/session-catalog-contract'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import {
  CATALOG_USER_ID,
  dbRow,
  suspendedHostRow,
} from '@lib/__tests__/__fixtures__/catalogFeedPages'
import {
  type ApprovalDecisionTarget,
  type DecideApprovalDeps,
  decideApproval,
} from '../approvalDecision'
import { type SessionFsmStore, createSessionFsmStore, seedCatalogSnapshots } from '../sessionFsm'
import { deferred } from './__fixtures__/catalogFixtures'

const AGENT = 'agent-a'
const CHAT = 'c1'
const KEY = makeTaskKey(AGENT, CHAT)
const T0 = Date.UTC(2026, 11, 16, 9)

let now = T0
let seq = 0
let fsm: SessionFsmStore

beforeEach(() => {
  now = T0
  seq = 0
  fsm = createSessionFsmStore({ now: () => now })
})

function page(row: SessionCatalogDbRow) {
  const { items } = buildSessionCatalogPage([row], {
    userId: CATALOG_USER_ID,
    teamId: null,
    agent: null,
    limit: 1,
  })
  seq += 1
  seedCatalogSnapshots(fsm, items, { issueSeq: seq, issuedAt: now })
}

const awaitingRow = () => suspendedHostRow(AGENT, CHAT, now - 1000, { activeTaskId: 't1' })

function suspendedHere(requestId: string) {
  fsm.dispatch(KEY, {
    type: 'STREAM_SUSPENDED',
    taskId: 't1',
    approval: { requestId, displayName: 'search tool' },
  })
}

function buildDeps(overrides: Partial<DecideApprovalDeps> = {}): DecideApprovalDeps {
  return {
    fsm,
    approve: vi.fn(async () => ({ success: true })),
    deny: vi.fn(async () => ({ success: true })),
    reconcile: vi.fn(),
    resolveApprovalNotification: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  }
}

const bell = (requestId = 'r1'): ApprovalDecisionTarget => ({
  agentRef: AGENT,
  chatId: CHAT,
  taskId: 't1',
  requestId,
  decision: 'approve',
  source: 'inapp_bell',
})

function expectRefused(deps: DecideApprovalDeps, settled: unknown) {
  expect(settled).toBe('not_awaiting')
  expect(deps.approve).not.toHaveBeenCalled()
  expect(deps.pushToast).toHaveBeenCalledWith('That request was already handled.', 'info')
  expect(deps.resolveApprovalNotification).not.toHaveBeenCalled()
}

describe('1899-R3-H2: step 1 over catalog-seeded entries (C18-2)', () => {
  it('S-18-b3: a held chat reset and re-seeded past the grace: the bell sends one approve and leaves the badge', async () => {
    suspendedHere('r1')
    fsm.dispatch(KEY, { type: 'RESET' })
    now += CATALOG_LAG_GRACE_MS + 1
    page(awaitingRow())
    expect(fsm.getState(KEY)).toMatchObject({ phase: 'awaiting_approval', source: 'catalog' })
    expect(fsm.getState(KEY)?.pendingApproval).toBeUndefined()

    const deps = buildDeps()
    expect(await decideApproval(deps, bell())).toBe('ok')
    expect(deps.approve).toHaveBeenCalledTimes(1)
    // No optimistic dispatch: the badge waits for the reconcile.
    expect(fsm.getState(KEY)).toMatchObject({ phase: 'awaiting_approval', source: 'catalog' })
    expect(deps.reconcile).toHaveBeenCalledWith(KEY, 'approval_decided', 't1')
  })

  it('S-18-b4: a decision in flight refuses a second surface', async () => {
    suspendedHere('r1')
    const answer = deferred<{ success: boolean }>()
    const deps = buildDeps({ approve: vi.fn(() => answer.promise) })
    const first = decideApproval(deps, { ...bell(), source: 'in_chat' })
    expect(fsm.getState(KEY)?.decision).toMatchObject({ requestId: 'r1', superseded: false })
    const second = await decideApproval(deps, bell())
    expect(second).toBe('not_awaiting')
    expect(deps.approve).toHaveBeenCalledTimes(1)
    answer.resolve({ success: true })
    expect(await first).toBe('ok')
  })

  it('S-18-b5: a descriptor of another request refuses the stale one', async () => {
    suspendedHere('r2')
    const deps = buildDeps()
    expectRefused(deps, await decideApproval(deps, bell('r1')))
  })

  describe('S-18-b12: an entry that is not awaiting refuses, as before', () => {
    it.each([
      [
        'processing from the catalog',
        () => page(dbRow(AGENT, CHAT, now - 1000, { state: 'processing', activeTaskId: 't1' })),
      ],
      [
        'idle from the catalog',
        () => {
          page(awaitingRow())
          now += 1000
          page(dbRow(AGENT, CHAT, now - 500, { state: 'idle' }))
        },
      ],
      ['sending another task', () => fsm.dispatch(KEY, { type: 'SEND_STARTED', taskId: 't2' })],
      [
        'offline with the same descriptor',
        () => {
          suspendedHere('r1')
          fsm.dispatch(KEY, { type: 'WENT_OFFLINE' })
        },
      ],
      [
        'processing followed here',
        () => {
          fsm.dispatch(KEY, { type: 'SEND_STARTED', taskId: 't1' })
          fsm.dispatch(KEY, { type: 'TASK_CREATED', taskId: 't1' })
        },
      ],
    ] as const)('%s', async (_label, stage) => {
      stage()
      expect(fsm.getState(KEY)).toBeDefined()
      expect(fsm.getState(KEY)?.phase).not.toBe('awaiting_approval')
      const deps = buildDeps()
      expectRefused(deps, await decideApproval(deps, bell()))
    })

    it('processing with a decision a stream event superseded', async () => {
      suspendedHere('r1')
      const answer = deferred<{ success: boolean }>()
      const deps = buildDeps({ approve: vi.fn(() => answer.promise) })
      const first = decideApproval(deps, { ...bell(), source: 'in_chat' })
      fsm.dispatch(KEY, { type: 'STREAM_RESUMED', taskId: 't1' })
      expect(fsm.getState(KEY)).toMatchObject({
        phase: 'processing',
        decision: { superseded: true },
      })
      const later = buildDeps()
      expectRefused(later, await decideApproval(later, bell()))
      answer.resolve({ success: true })
      await first
    })
  })
})
