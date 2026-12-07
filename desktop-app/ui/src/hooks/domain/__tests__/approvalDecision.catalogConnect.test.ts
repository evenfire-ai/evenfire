import { describe, expect, it, vi } from 'vitest'
import { buildSessionCatalogPage, parseSessionCatalogPage } from '@clerum/session-catalog-contract'
import { CATALOG_USER_ID, suspendedHostRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { type ApprovalDecisionTarget, decideApproval } from '../approvalDecision'
import { createSessionFsmStore, seedCatalogSnapshots } from '../sessionFsm'

/**
 * S-169f (A3-187): the request a catalog page named for a connect is decided
 * only by that connect's completion. The store is the real one, seeded by a
 * page the contract encodes and parses; only the approval RPC is faked.
 */

const AGENT = 'agent-a'
const CHAT = 'c1'
const T0 = Date.UTC(2026, 4, 4, 9)

function seededStore() {
  const fsm = createSessionFsmStore({ now: () => T0, currentCatalogSequence: () => 1 })
  const parsed = parseSessionCatalogPage(
    buildSessionCatalogPage(
      [
        suspendedHostRow(AGENT, CHAT, T0 - 60_000, {
          activeTaskId: 't1',
          pendingConnect: { mcpServerName: 'monday', requestId: 'r1' },
        }),
      ],
      { userId: CATALOG_USER_ID, teamId: null, agent: null, limit: 1 }
    )
  )
  if (!parsed.ok) throw new Error(`page did not parse (${parsed.reason})`)
  seedCatalogSnapshots(fsm, parsed.items, { issueSeq: 1, issuedAt: T0 })
  return fsm
}

function deps(fsm: ReturnType<typeof createSessionFsmStore>) {
  return {
    fsm,
    approve: vi.fn(async () => ({ success: true })),
    deny: vi.fn(async () => ({ success: true })),
    reconcile: vi.fn(),
    resolveApprovalNotification: vi.fn(),
    pushToast: vi.fn(),
  }
}

const target = (source: ApprovalDecisionTarget['source']): ApprovalDecisionTarget => ({
  agentRef: AGENT,
  chatId: CHAT,
  taskId: 't1',
  requestId: 'r1',
  decision: 'approve',
  source,
})

describe('deciding the request of a catalog connect (S-169f)', () => {
  it.each(['inapp_bell', 'desktop_notification', 'in_chat', 'placeholder'] as const)(
    'refuses %s without an RPC',
    async source => {
      const d = deps(seededStore())
      await expect(decideApproval(d, target(source))).resolves.toBe('not_awaiting')
      expect(d.approve).not.toHaveBeenCalled()
      expect(d.fsm.getState(`${AGENT}::${CHAT}`)?.phase).toBe('awaiting_approval')
      // A click on the card re-derives the chat; the bell and the OS notification do not.
      if (source === 'in_chat' || source === 'placeholder') {
        expect(d.reconcile).toHaveBeenCalledTimes(1)
        expect(d.reconcile).toHaveBeenCalledWith(`${AGENT}::${CHAT}`, 'stale_approval_card', 't1')
      } else {
        expect(d.reconcile).not.toHaveBeenCalled()
      }
    }
  )

  it('lets the connect completion decide it with one RPC', async () => {
    const d = deps(seededStore())
    await expect(decideApproval(d, target('connect_completed'))).resolves.toBe('ok')
    expect(d.approve).toHaveBeenCalledTimes(1)
    expect(d.approve).toHaveBeenCalledWith(target('connect_completed'))
  })

  it('refuses the connect completion while the entry is offline', async () => {
    const d = deps(seededStore())
    d.fsm.dispatch(`${AGENT}::${CHAT}`, { type: 'WENT_OFFLINE' })
    await expect(decideApproval(d, target('connect_completed'))).resolves.toBe('not_awaiting')
    expect(d.approve).not.toHaveBeenCalled()
    expect(d.reconcile).not.toHaveBeenCalled()
  })

  it('refuses the connect completion for another request of the task', async () => {
    const d = deps(seededStore())
    await expect(
      decideApproval(d, { ...target('connect_completed'), requestId: 'r2' })
    ).resolves.toBe('not_awaiting')
    expect(d.approve).not.toHaveBeenCalled()
    expect(d.reconcile).not.toHaveBeenCalled()
  })

  it('refuses the connect completion for another task', async () => {
    const d = deps(seededStore())
    await expect(decideApproval(d, { ...target('connect_completed'), taskId: 't2' })).resolves.toBe(
      'not_awaiting'
    )
    expect(d.approve).not.toHaveBeenCalled()
    expect(d.reconcile).not.toHaveBeenCalled()
  })
})
