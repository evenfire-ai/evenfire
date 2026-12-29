import { describe, expect, it } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { buildSessionCatalogPage } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { CATALOG_USER_ID, dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import {
  type SessionFsmEffect,
  type SessionFsmStore,
  createSessionFsmStore,
  projectSessionState,
  seedCatalogSnapshots,
} from '../sessionFsm'

/**
 * The badge a session catalog page seeds, through the real store and its seed
 * helper. Items are encoded by the contract's producer; time is the store's
 * injected wall clock.
 */

const AGENT = 'agent-a'
const CHAT = 'chat-1'
const KEY = makeTaskKey(AGENT, CHAT)
const T0 = Date.UTC(2026, 11, 2, 12)
const MIN = 60_000

function harness() {
  let now = T0
  let seq = 0
  const fsm = createSessionFsmStore({ now: () => now, currentCatalogSequence: () => seq })
  return {
    fsm,
    at(ms: number) {
      now = ms
    },
    /** One catalog page for the chat, issued now with the next sequence. */
    page(row: { state?: string | null; activeTaskId?: string | null; pendingApproval?: boolean }) {
      const { items } = buildSessionCatalogPage(
        [
          dbRow(AGENT, CHAT, now, {
            state: row.state ?? 'idle',
            activeTaskId: row.activeTaskId ?? null,
            pendingApproval: row.pendingApproval ?? false,
          }),
        ],
        { userId: CATALOG_USER_ID, teamId: null, agent: null, limit: 1 }
      )
      seq += 1
      return { items, issueSeq: seq, issuedAt: now }
    },
  }
}

function seed(fsm: SessionFsmStore, page: ReturnType<ReturnType<typeof harness>['page']>) {
  seedCatalogSnapshots(fsm, page.items, page)
}

const badge = (fsm: SessionFsmStore) => {
  const entry = fsm.getState(KEY)
  return entry ? projectSessionState(entry) : undefined
}

const suspended = (requestId: string, taskId = 't1') => ({
  type: 'STREAM_SUSPENDED' as const,
  taskId,
  approval: { requestId, displayName: 'shell.exec' },
})

describe('CATALOG_SNAPSHOT seeding', () => {
  it('seeds an untouched chat with a pending approval as a badge without its descriptor', () => {
    const h = harness()

    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))

    expect(badge(h.fsm)).toMatchObject({ state: 'awaiting_approval', activeTaskId: 't1' })
    expect(badge(h.fsm)?.pendingApproval).toBeUndefined()
    expect(h.fsm.getState(KEY)?.source).toBe('catalog')
  })

  it('does not revive an approval decided here while the outbox may still lag', () => {
    const h = harness()
    h.fsm.dispatch(KEY, suspended('req-1'))
    h.fsm.dispatch(KEY, {
      type: 'APPROVAL_DECIDED',
      taskId: 't1',
      requestId: 'req-1',
      decision: 'approve',
    })

    h.at(T0 + 2 * MIN)
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))

    expect(badge(h.fsm)?.state).toBe('processing')
  })

  it('shows an approval raised on another device once the chat has been quiet here', () => {
    const h = harness()
    h.fsm.dispatch(KEY, { type: 'CHAT_OPENED' })

    h.at(T0 + CATALOG_LAG_GRACE_MS - 1)
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))
    expect(badge(h.fsm)).toBeUndefined()

    h.at(T0 + CATALOG_LAG_GRACE_MS)
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))
    expect(badge(h.fsm)?.state).toBe('awaiting_approval')
  })

  it('ignores a page issued before the last one applied, whatever order they resolve in', () => {
    const h = harness()
    const older = h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true })
    const newer = h.page({ state: 'idle' })

    seed(h.fsm, newer)
    seed(h.fsm, older)

    // The idle row needs no entry; the older page must not create one either.
    expect(badge(h.fsm)).toBeUndefined()
    expect(h.fsm.getCatalogClock(KEY).lastCatalogSeq).toBe(2)
  })

  it('lowers a badge the catalog seeded when a later page reports it idle', () => {
    const h = harness()
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))

    seed(h.fsm, h.page({ state: 'idle' }))

    expect(badge(h.fsm)?.state).toBe('idle')
  })

  it('does not notify the badge’s approval when it opens, and notifies a second one', () => {
    const h = harness()
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))

    expect(h.fsm.dispatch(KEY, suspended('req-1'))).toEqual([])
    expect(h.fsm.dispatch(KEY, suspended('req-1'))).toEqual([])
    expect(h.fsm.dispatch(KEY, suspended('req-2'))).toEqual([
      expect.objectContaining({ type: 'emit_approval_notification', requestId: 'req-2' }),
    ])
  })

  it('keeps the live approval of the same task: its card, its dedupe and its local source', () => {
    const h = harness()
    expect(h.fsm.dispatch(KEY, suspended('req-1'))).toHaveLength(1)

    h.at(T0 + 6 * MIN)
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))

    expect(badge(h.fsm)?.pendingApproval).toMatchObject({ requestId: 'req-1' })
    expect(h.fsm.getState(KEY)?.source).not.toBe('catalog')
    expect(h.fsm.getCatalogClock(KEY).lastCatalogSeq).toBe(1)
    expect(h.fsm.dispatch(KEY, suspended('req-2'))).toEqual([
      expect.objectContaining({ type: 'emit_approval_notification', requestId: 'req-2' }),
    ])
  })

  it('never shows the card of a previous task under another task’s badge', () => {
    const h = harness()
    h.fsm.dispatch(KEY, suspended('req-1', 't1'))

    h.at(T0 + 6 * MIN)
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't2', pendingApproval: true }))

    expect(badge(h.fsm)).toMatchObject({ state: 'awaiting_approval', activeTaskId: 't2' })
    expect(badge(h.fsm)?.pendingApproval).toBeUndefined()
  })

  it('arms the badge dedupe only for an entry that had no approval card', () => {
    const h = harness()
    h.fsm.dispatch(KEY, suspended('req-1', 't1'))

    h.at(T0 + 6 * MIN)
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't2', pendingApproval: true }))

    expect(h.fsm.dispatch(KEY, suspended('req-9', 't2'))).toEqual([
      expect.objectContaining({ type: 'emit_approval_notification', taskId: 't2' }),
    ])
  })

  // The catalog never lists a helper's card, so a page alone cannot tell an
  // approval resolved on another device from a card still open on the Host.
  it('drops the card of an approval resolved on another device once the live session confirms it', () => {
    const h = harness()
    h.fsm.dispatch(KEY, suspended('req-1'))

    h.at(T0 + 6 * MIN)
    const page = h.page({ state: 'processing', activeTaskId: 't1', pendingApproval: false })
    const effects: SessionFsmEffect[] = []
    seedCatalogSnapshots(h.fsm, page.items, page, (_chatKey, emitted) => effects.push(...emitted))

    expect(badge(h.fsm)).toMatchObject({
      state: 'awaiting_approval',
      pendingApproval: { requestId: 'req-1' },
    })
    expect(effects).toEqual([expect.objectContaining({ type: 'schedule_reconcile' })])

    h.fsm.dispatch(KEY, { type: 'SERVER_SNAPSHOT', state: 'processing', activeTaskId: 't1' })

    expect(badge(h.fsm)).toMatchObject({ state: 'processing', pendingApproval: undefined })
  })

  // A page applied by the general rule sets `catalog` even when it does not
  // change the phase: resume must not wake a Host for every chat once followed.
  it('marks a chat followed here as catalog when a later page reports the same task', () => {
    const h = harness()
    h.fsm.dispatch(KEY, { type: 'TASK_CREATED', taskId: 't1' })

    h.at(T0 + 6 * MIN)
    seed(h.fsm, h.page({ state: 'processing', activeTaskId: 't1' }))

    expect(h.fsm.getState(KEY)).toMatchObject({
      phase: 'processing',
      activeTaskId: 't1',
      source: 'catalog',
    })
  })

  it.each([
    ['a stream resume', { type: 'STREAM_RESUMED' as const, taskId: 't1' }],
    [
      'a reconcile snapshot',
      { type: 'SERVER_SNAPSHOT' as const, state: 'processing' as const, activeTaskId: 't1' },
    ],
  ])('hands a catalog entry back to this device on %s, even in the same phase', (_name, event) => {
    const h = harness()
    seed(h.fsm, h.page({ state: 'processing', activeTaskId: 't1' }))
    expect(h.fsm.getState(KEY)?.source).toBe('catalog')

    h.fsm.dispatch(KEY, event)

    expect(h.fsm.getState(KEY)).toMatchObject({ phase: 'processing', source: 'local' })
  })

  it('ignores an obsolete stream event: neither local life nor a stamp', () => {
    const h = harness()
    seed(h.fsm, h.page({ state: 'processing', activeTaskId: 't2' }))
    h.at(T0 + MIN)

    h.fsm.dispatch(KEY, { type: 'STREAM_RESUMED', taskId: 't1' })

    expect(h.fsm.getState(KEY)?.source).toBe('catalog')
    expect(h.fsm.getCatalogClock(KEY).lastLocalEventAt).toBeNull()
  })

  it.each([
    ['a page reporting the task processing', 'page'],
    ['an approval decided here', 'decided'],
    ['the stream resuming', 'resumed'],
  ])(
    'lets the next approval of the task notify once the badge approval ends by %s',
    (_name, how) => {
      const h = harness()
      seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))

      if (how === 'page') {
        seed(h.fsm, h.page({ state: 'processing', activeTaskId: 't1' }))
      } else if (how === 'decided') {
        h.fsm.dispatch(KEY, {
          type: 'APPROVAL_DECIDED',
          taskId: 't1',
          requestId: 'req-1',
          decision: 'approve',
        })
      } else {
        h.fsm.dispatch(KEY, { type: 'STREAM_RESUMED', taskId: 't1' })
      }

      expect(h.fsm.dispatch(KEY, suspended('req-2'))).toEqual([
        expect.objectContaining({ type: 'emit_approval_notification', requestId: 'req-2' }),
      ])
    }
  )

  it('keeps the badge dedupe while the chat only goes offline and back', () => {
    const h = harness()
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))

    h.fsm.dispatch(KEY, { type: 'WENT_OFFLINE' })
    h.fsm.dispatch(KEY, { type: 'BACK_ONLINE' })

    expect(h.fsm.dispatch(KEY, suspended('req-1'))).toEqual([])
  })

  it('drops the badge dedupe when a page names another task', () => {
    const h = harness()
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))

    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't2' }))

    expect(h.fsm.getState(KEY)?.notified).toBeUndefined()
  })

  it('does not re-render for the same page again, nor create an entry for an idle row', () => {
    const h = harness()
    seed(h.fsm, h.page({ state: 'processing', activeTaskId: 't1' }))
    const before = h.fsm.getSnapshot()
    let renders = 0
    h.fsm.subscribe(() => {
      renders += 1
    })

    seed(h.fsm, h.page({ state: 'processing', activeTaskId: 't1' }))
    seedCatalogSnapshots(
      h.fsm,
      buildSessionCatalogPage([dbRow(AGENT, 'idle-chat', T0)], {
        userId: CATALOG_USER_ID,
        teamId: null,
        agent: null,
        limit: 1,
      }).items,
      { issueSeq: 99, issuedAt: T0 }
    )

    expect(renders).toBe(0)
    expect(h.fsm.getSnapshot()).toBe(before)
  })
})

describe('catalog bookkeeping in the store', () => {
  it('outlives a reset of the entry, so a lagging page still cannot revive it', () => {
    const h = harness()
    h.fsm.dispatch(KEY, suspended('req-1'))
    h.fsm.dispatch(KEY, {
      type: 'APPROVAL_DECIDED',
      taskId: 't1',
      requestId: 'req-1',
      decision: 'approve',
    })
    h.at(T0 + MIN)
    h.fsm.dispatch(KEY, { type: 'RESET' })
    expect(h.fsm.getState(KEY)).toBeUndefined()

    h.at(T0 + 3 * MIN)
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))

    expect(badge(h.fsm)).toBeUndefined()
  })

  // A hold proves nothing newer than the catalog: the page after it still shows the badge.
  it('does not stamp a reset as local activity', () => {
    const h = harness()
    h.fsm.dispatch(KEY, suspended('req-1'))
    h.at(T0 + 6 * MIN)
    h.fsm.dispatch(KEY, { type: 'RESET' })

    h.at(T0 + 7 * MIN)
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't9', pendingApproval: true }))

    expect(badge(h.fsm)).toMatchObject({ state: 'awaiting_approval', activeTaskId: 't9' })
  })

  it('refuses a page requested before a scope change, and takes a newer one', () => {
    const h = harness()
    const before = h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true })

    h.fsm.reset()
    seed(h.fsm, before)
    expect(badge(h.fsm)).toBeUndefined()

    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))
    expect(badge(h.fsm)?.state).toBe('awaiting_approval')
  })

  it('refuses pages up to a floor raised without a reset', () => {
    const h = harness()
    const before = h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true })

    h.fsm.raiseCatalogSequenceFloor(before.issueSeq)
    seed(h.fsm, before)

    expect(badge(h.fsm)).toBeUndefined()
  })

  it('is dropped with the chat and with a new authority scope', () => {
    const h = harness()
    h.fsm.dispatch(KEY, { type: 'CHAT_OPENED' })
    h.fsm.dispatch(KEY, { type: 'CHAT_DELETED' })
    expect(h.fsm.getCatalogClock(KEY)).toEqual({ lastLocalEventAt: null, lastCatalogSeq: 0 })

    h.fsm.dispatch(KEY, { type: 'CHAT_OPENED' })
    h.fsm.reset()
    expect(h.fsm.getCatalogClock(KEY)).toEqual({ lastLocalEventAt: null, lastCatalogSeq: 0 })
  })

  it('stamps a local event that changes nothing visible without re-rendering', () => {
    const h = harness()
    seed(h.fsm, h.page({ state: 'awaiting_approval', activeTaskId: 't1', pendingApproval: true }))
    const before = h.fsm.getSnapshot()
    let notified = 0
    h.fsm.subscribe(() => {
      notified += 1
    })

    h.at(T0 + MIN)
    h.fsm.dispatch(KEY, { type: 'CHAT_OPENED' })

    expect(h.fsm.getSnapshot()).toBe(before)
    expect(notified).toBe(0)
    expect(h.fsm.getCatalogClock(KEY).lastLocalEventAt).toBe(T0 + MIN)
  })
})
