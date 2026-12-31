import { type Mock, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { DbClient } from '../src/db.js'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const ADMIN_ID = '22222222-2222-4222-8222-222222222222'
const MANAGER_ID = '33333333-3333-4333-8333-333333333333'
const OPERATION_ID = '44444444-4444-4444-8444-444444444444'

const mocks = vi.hoisted(() => {
  const txQuery = vi.fn()
  return {
    txQuery,
    withTransaction: vi.fn(
      async <T>(work: (db: DbClient) => Promise<T>): Promise<T> => work({ query: txQuery })
    ),
    retireParentInTransaction: vi.fn(),
    lockMemberAccessWriters: vi.fn(),
    endMemberRequestsInTransaction: vi.fn(),
    endAcceptedInvitationsInTransaction: vi.fn(),
    endMemberGrantsInTransaction: vi.fn(),
    revokeAllUserSessions: vi.fn(),
  }
})

vi.mock('../src/db.js', () => ({
  pool: { query: vi.fn() },
  withTransaction: mocks.withTransaction,
}))

vi.mock('../src/services/gfsDesktopOperatorLinkService.js', () => {
  class GfsDesktopOperatorLinkError extends Error {
    constructor(
      readonly code: string,
      message: string
    ) {
      super(message)
      this.name = 'GfsDesktopOperatorLinkError'
    }
  }
  return {
    GfsDesktopOperatorLinkError,
    gfsDesktopOperatorLinkService: {
      retireParentInTransaction: mocks.retireParentInTransaction,
    },
  }
})

// The end of the access and the session revocation have their own suites. Here
// only their calls count, so the statements below are those of users.ts.
vi.mock('../src/services/directory/memberAccessEnd.js', () => ({
  lockMemberAccessWriters: mocks.lockMemberAccessWriters,
  endMemberRequestsInTransaction: mocks.endMemberRequestsInTransaction,
  endAcceptedInvitationsInTransaction: mocks.endAcceptedInvitationsInTransaction,
  endMemberGrantsInTransaction: mocks.endMemberGrantsInTransaction,
}))

vi.mock('../src/services/auth/userSessionService.js', () => ({
  revokeAllUserSessions: mocks.revokeAllUserSessions,
}))

const accessEnd = [
  mocks.lockMemberAccessWriters,
  mocks.endMemberRequestsInTransaction,
  mocks.endAcceptedInvitationsInTransaction,
  mocks.endMemberGrantsInTransaction,
]

/** When the only call of a mock ran, or the call of `txQuery` with this index. */
function orderOf(mock: Mock, index?: number): number {
  if (index === undefined) expect(mock).toHaveBeenCalledOnce()
  return mock.mock.invocationCallOrder[index ?? 0]!
}

function expectAscending(orders: number[]): void {
  expect(orders).toEqual([...orders].sort((a, b) => a - b))
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function fingerprint(actor: object, reason: string, idempotencyKey: string): string {
  const idempotencyKeyHash = hash(idempotencyKey)
  return hash(
    JSON.stringify({
      operation: 'retire_desktop_user',
      actor,
      targetUserId: USER_ID,
      reason,
      idempotencyKeyHash,
    })
  )
}

function activeUser(version = 1) {
  return {
    rows: [{ id: USER_ID, lifecycle_state: 'active', lifecycle_version: version }],
    rowCount: 1,
  }
}

describe('retireDesktopUser', () => {
  beforeEach(() => {
    mocks.txQuery.mockReset()
    mocks.retireParentInTransaction.mockReset()
    for (const mock of accessEnd) mock.mockReset()
    mocks.revokeAllUserSessions.mockReset()
    mocks.withTransaction.mockReset()
    mocks.withTransaction.mockImplementation(
      async <T>(work: (db: DbClient) => Promise<T>): Promise<T> => work({ query: mocks.txQuery })
    )
  })

  it('retires an active linked user atomically with exact control-admin actor and audit correlation', async () => {
    const { retireDesktopUser } = await import('../src/services/directory/users.js')
    const authorize = vi.fn(async () => {
      const [sql, params] = mocks.txQuery.mock.calls.at(-1) ?? []
      expect(String(sql)).toContain('FROM users')
      expect(String(sql)).toContain('FOR UPDATE')
      expect(params).toEqual([USER_ID])
    })
    mocks.txQuery
      .mockResolvedValueOnce({ rows: [{ id: OPERATION_ID }], rowCount: 1 })
      .mockResolvedValueOnce(activeUser())
      .mockResolvedValueOnce({ rows: [{ has_operator_link_history: true }], rowCount: 1 })
      // The user's active identities, read before and again under the key locks,
      // then the lock of the user's account rows.
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ lifecycle_version: 2 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
    mocks.retireParentInTransaction.mockResolvedValueOnce(true)

    await expect(
      retireDesktopUser(
        { kind: 'control_admin', controlAdminId: ADMIN_ID },
        USER_ID,
        'policy retirement',
        'idem-admin-1',
        'request-admin-1',
        { authorize }
      )
    ).resolves.toEqual({
      id: USER_ID,
      outcome: 'retired',
      operationId: OPERATION_ID,
      lifecycleVersion: 2,
      replayed: false,
    })
    expect(authorize).toHaveBeenCalledOnce()

    expect(mocks.retireParentInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: 'desktop_user',
        parentId: USER_ID,
        actor: { kind: 'control_admin', controlAdminId: ADMIN_ID },
        reason: 'policy retirement',
        requestId: 'request-admin-1',
        operationId: OPERATION_ID,
      })
    )
    const userUpdate = String(mocks.txQuery.mock.calls[8]?.[0])
    expect(userUpdate).toContain("lifecycle_state = 'retired'")
    expect(String(mocks.txQuery.mock.calls[6]?.[0])).toContain(
      'UPDATE workflow_approval_medium_accounts'
    )
    expect(String(mocks.txQuery.mock.calls[7]?.[0])).toContain(
      'UPDATE workflow_approval_medium_challenges'
    )
    expect(userUpdate).toContain('retired_by_control_admin_id = $4::uuid')
    expect(userUpdate).toContain('retired_by_desktop_user_id = $5::uuid')
    expect(userUpdate).toContain('lifecycle_version = $8')
    expect(mocks.txQuery.mock.calls[8]?.[1]).toEqual([
      USER_ID,
      'policy retirement',
      'control_admin',
      ADMIN_ID,
      null,
      'request-admin-1',
      OPERATION_ID,
      1,
    ])

    const db = expect.objectContaining({ query: mocks.txQuery })
    // The client for the locks runs its statements in the same transaction.
    const locks = expect.objectContaining({ query: expect.any(Function) })
    expect(mocks.lockMemberAccessWriters).toHaveBeenCalledWith(locks, USER_ID)
    expect(mocks.endMemberRequestsInTransaction).toHaveBeenCalledWith(locks, USER_ID)
    expect(mocks.endMemberGrantsInTransaction).toHaveBeenCalledWith(db, {
      userId: USER_ID,
      actor: { kind: 'control_admin', controlAdminId: ADMIN_ID },
      requestId: 'request-admin-1',
    })
    // With the version of the transition, so that it does not advance again.
    expect(mocks.revokeAllUserSessions).toHaveBeenCalledWith(
      USER_ID,
      'member_removed',
      locks,
      undefined,
      2
    )
    expectAscending([
      orderOf(mocks.txQuery, 0), // the operation claim
      orderOf(mocks.lockMemberAccessWriters),
      orderOf(mocks.txQuery, 1), // the user FOR UPDATE
      orderOf(authorize),
      orderOf(mocks.txQuery, 7), // the last statement for approval media
      orderOf(mocks.endMemberRequestsInTransaction),
      orderOf(mocks.retireParentInTransaction),
      orderOf(mocks.endMemberGrantsInTransaction),
      orderOf(mocks.txQuery, 8), // the user transition
      orderOf(mocks.revokeAllUserSessions),
      orderOf(mocks.txQuery, 9), // the completion
    ])
    const statements = mocks.txQuery.mock.calls.length
    for (const client of [
      mocks.lockMemberAccessWriters.mock.calls[0]![0],
      mocks.endMemberRequestsInTransaction.mock.calls[0]![0],
      mocks.revokeAllUserSessions.mock.calls[0]![2],
    ] as DbClient[]) {
      await client.query('SELECT $1', ['fixture'])
      expect(mocks.txQuery).toHaveBeenLastCalledWith('SELECT $1', ['fixture'])
    }
    expect(mocks.txQuery).toHaveBeenCalledTimes(statements + 3)
    expect(String(mocks.txQuery.mock.calls[9]?.[0])).toContain("outcome = 'retired'")
    expect(mocks.endAcceptedInvitationsInTransaction).not.toHaveBeenCalled()
  })

  describe.each(['55P03', '40P01', '57014'])('when a lock fails with %s', code => {
    const failure = Object.assign(new Error('fixture lock failure'), { code })
    const remove = async (unifiedAccounts: boolean) => {
      const { retireDesktopUser } = await import('../src/services/directory/users.js')
      mocks.txQuery.mockRejectedValueOnce(failure)
      return retireDesktopUser(
        { kind: 'platform_user', desktopUserId: MANAGER_ID },
        USER_ID,
        'manager retirement',
        'idem-busy-1',
        null,
        { db: { query: mocks.txQuery }, unifiedAccounts }
      )
    }

    it('ends as busy with old accounts', async () => {
      await expect(remove(false)).rejects.toMatchObject({ code: 'removal_busy', cause: failure })
    })

    it('leaves the error to the caller with unified accounts', async () => {
      await expect(remove(true)).rejects.toBe(failure)
    })
  })

  it('keeps a platform-user actor distinct from a Control Admin', async () => {
    const { retireDesktopUser } = await import('../src/services/directory/users.js')
    mocks.txQuery
      .mockResolvedValueOnce({ rows: [{ id: OPERATION_ID }], rowCount: 1 })
      .mockResolvedValueOnce(activeUser())
      .mockResolvedValueOnce({ rows: [{ has_operator_link_history: true }], rowCount: 1 })
      // The user's active identities, read before and again under the key locks,
      // then the lock of the user's account rows.
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ lifecycle_version: 2 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
    mocks.retireParentInTransaction.mockResolvedValueOnce(true)

    await retireDesktopUser(
      { kind: 'platform_user', desktopUserId: MANAGER_ID },
      USER_ID,
      'manager retirement',
      'idem-user-1',
      'request-user-1'
    )

    expect(mocks.retireParentInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        actor: { kind: 'platform_user', desktopUserId: MANAGER_ID },
      })
    )
    expect(mocks.txQuery.mock.calls[8]?.[1]).toEqual([
      USER_ID,
      'manager retirement',
      'platform_user',
      null,
      MANAGER_ID,
      'request-user-1',
      OPERATION_ID,
      1,
    ])
    expect(mocks.endMemberGrantsInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actor: { kind: 'platform_user', desktopUserId: MANAGER_ID } })
    )
  })

  it('returns the stored terminal outcome for an identical idempotency retry without re-emitting events', async () => {
    const { retireDesktopUser } = await import('../src/services/directory/users.js')
    const actor = { kind: 'control_admin' as const, controlAdminId: ADMIN_ID }
    const authorize = vi.fn(async () => undefined)
    mocks.txQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }).mockResolvedValueOnce({
      rows: [
        {
          id: OPERATION_ID,
          request_fingerprint: fingerprint(actor, 'policy retirement', 'idem-retry-1'),
          status: 'completed',
          outcome: 'retired',
          lifecycle_version: 2,
        },
      ],
      rowCount: 1,
    })

    await expect(
      retireDesktopUser(actor, USER_ID, 'policy retirement', 'idem-retry-1', 'request-retry-2', {
        authorize,
      })
    ).resolves.toEqual({
      id: USER_ID,
      outcome: 'retired',
      operationId: OPERATION_ID,
      lifecycleVersion: 2,
      replayed: true,
    })
    expect(mocks.retireParentInTransaction).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
    for (const mock of accessEnd) expect(mock).not.toHaveBeenCalled()
    expect(mocks.revokeAllUserSessions).not.toHaveBeenCalled()
    expect(String(mocks.txQuery.mock.calls[0]?.[0])).toContain('ON CONFLICT DO NOTHING')
    expect(String(mocks.txQuery.mock.calls[1]?.[0])).toContain('FOR UPDATE')
  })

  it('fails a stale or conflicting replay closed before it can re-emit lifecycle evidence', async () => {
    const { retireDesktopUser, DesktopUserRetirementError } =
      await import('../src/services/directory/users.js')
    const actor = { kind: 'control_admin' as const, controlAdminId: ADMIN_ID }
    mocks.txQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }).mockResolvedValueOnce({
      rows: [
        {
          id: OPERATION_ID,
          request_fingerprint: fingerprint(actor, 'first reason', 'idem-conflict-1'),
          status: 'completed',
          outcome: 'retired',
          lifecycle_version: 2,
        },
      ],
      rowCount: 1,
    })

    await expect(
      retireDesktopUser(actor, USER_ID, 'different reason', 'idem-conflict-1', 'request-conflict')
    ).rejects.toMatchObject<Partial<InstanceType<typeof DesktopUserRetirementError>>>({
      code: 'idempotency_conflict',
    })
    expect(mocks.retireParentInTransaction).not.toHaveBeenCalled()
  })

  it('keeps the legacy hard-delete only for users with no operator-link or OIDC-link history while OIDC member sign-in is off, and persists its replay result', async () => {
    const { retireDesktopUser } = await import('../src/services/directory/users.js')
    mocks.txQuery
      .mockResolvedValueOnce({ rows: [{ id: OPERATION_ID }], rowCount: 1 })
      .mockResolvedValueOnce(activeUser())
      .mockResolvedValueOnce({ rows: [{ has_operator_link_history: false }], rowCount: 1 })
      // The user's active identities, read before and again under the key locks,
      // then the lock of the user's account rows.
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: USER_ID }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })

    await expect(
      retireDesktopUser(
        { kind: 'control_admin', controlAdminId: ADMIN_ID },
        USER_ID,
        'no link history',
        'idem-delete-1',
        'request-delete-1'
      )
    ).resolves.toEqual({
      id: USER_ID,
      outcome: 'deleted',
      operationId: OPERATION_ID,
      lifecycleVersion: null,
      replayed: false,
    })
    expect(mocks.retireParentInTransaction).not.toHaveBeenCalled()
    expect(String(mocks.txQuery.mock.calls[8]?.[0])).toContain('DELETE FROM users')
    expect(String(mocks.txQuery.mock.calls[9]?.[0])).toContain("outcome = 'deleted'")
    expect(mocks.endMemberGrantsInTransaction).toHaveBeenCalledWith(expect.anything(), {
      userId: USER_ID,
      actor: { kind: 'control_admin', controlAdminId: ADMIN_ID },
      requestId: 'request-delete-1',
    })
    expectAscending([
      orderOf(mocks.lockMemberAccessWriters),
      orderOf(mocks.txQuery, 1), // the user FOR UPDATE
      orderOf(mocks.txQuery, 7), // the last statement for approval media
      orderOf(mocks.endMemberRequestsInTransaction),
      orderOf(mocks.endAcceptedInvitationsInTransaction),
      orderOf(mocks.endMemberGrantsInTransaction),
      orderOf(mocks.txQuery, 8), // the DELETE
    ])
    // The session rows go with the user row.
    expect(mocks.revokeAllUserSessions).not.toHaveBeenCalled()
  })

  it('retires a user after the Control UI already revoked the operator generation', async () => {
    const { retireDesktopUser } = await import('../src/services/directory/users.js')
    mocks.txQuery
      .mockResolvedValueOnce({ rows: [{ id: OPERATION_ID }], rowCount: 1 })
      .mockResolvedValueOnce(activeUser())
      .mockResolvedValueOnce({ rows: [{ has_operator_link_history: true }], rowCount: 1 })
      // The user's active identities, read before and again under the key locks,
      // then the lock of the user's account rows.
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ lifecycle_version: 2 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
    mocks.retireParentInTransaction.mockResolvedValueOnce(true)

    await expect(
      retireDesktopUser(
        { kind: 'control_admin', controlAdminId: ADMIN_ID },
        USER_ID,
        'retire after operator revoke',
        'idem-tombstone-1',
        'request-tombstone-1'
      )
    ).resolves.toMatchObject({
      id: USER_ID,
      outcome: 'retired',
      operationId: OPERATION_ID,
      lifecycleVersion: 2,
      replayed: false,
    })
    expect(mocks.txQuery.mock.calls.map(([sql]) => String(sql))).toEqual(
      expect.arrayContaining([expect.stringContaining("lifecycle_state = 'retired'")])
    )
  })

  it('rolls the whole operation back when governed evidence fails before the CAS user transition', async () => {
    const { retireDesktopUser } = await import('../src/services/directory/users.js')
    const transactionState = { committed: false, rolledBack: false }
    mocks.withTransaction.mockImplementationOnce(
      async <T>(work: (db: DbClient) => Promise<T>): Promise<T> => {
        try {
          const value = await work({ query: mocks.txQuery })
          transactionState.committed = true
          return value
        } catch (error) {
          transactionState.rolledBack = true
          throw error
        }
      }
    )
    mocks.txQuery
      .mockResolvedValueOnce({ rows: [{ id: OPERATION_ID }], rowCount: 1 })
      .mockResolvedValueOnce(activeUser())
      .mockResolvedValueOnce({ rows: [{ has_operator_link_history: true }], rowCount: 1 })
      // The user's active identities, read before and again under the key locks,
      // then the lock of the user's account rows.
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
    mocks.retireParentInTransaction.mockRejectedValueOnce(new Error('audit unavailable'))

    await expect(
      retireDesktopUser(
        { kind: 'control_admin', controlAdminId: ADMIN_ID },
        USER_ID,
        'evidence must commit',
        'idem-rollback-1',
        'request-rollback-1'
      )
    ).rejects.toThrow('audit unavailable')
    expect(transactionState).toEqual({ committed: false, rolledBack: true })
    expect(mocks.txQuery.mock.calls.map(([sql]) => String(sql))).not.toContainEqual(
      expect.stringContaining("lifecycle_state = 'retired'")
    )
    // The operation claim, the user FOR UPDATE, the history read and the five
    // statements for approval media ran, and nothing after them.
    expect(mocks.txQuery).toHaveBeenCalledTimes(8)
    expect(mocks.endMemberRequestsInTransaction).toHaveBeenCalledOnce()
    expect(mocks.endMemberGrantsInTransaction).not.toHaveBeenCalled()
    expect(mocks.revokeAllUserSessions).not.toHaveBeenCalled()
  })

  it('fails closed on a stale lifecycle row version and does not complete the outcome record', async () => {
    const { retireDesktopUser } = await import('../src/services/directory/users.js')
    mocks.txQuery
      .mockResolvedValueOnce({ rows: [{ id: OPERATION_ID }], rowCount: 1 })
      .mockResolvedValueOnce(activeUser(7))
      .mockResolvedValueOnce({ rows: [{ has_operator_link_history: true }], rowCount: 1 })
      // The user's active identities, read before and again under the key locks,
      // then the lock of the user's account rows.
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    mocks.retireParentInTransaction.mockResolvedValueOnce(true)

    await expect(
      retireDesktopUser(
        { kind: 'control_admin', controlAdminId: ADMIN_ID },
        USER_ID,
        'stale lifecycle',
        'idem-cas-1',
        'request-cas-1'
      )
    ).rejects.toMatchObject({ code: 'retirement_conflict' })
    expect(mocks.txQuery).toHaveBeenCalledTimes(9)
    expect(String(mocks.txQuery.mock.calls[8]?.[0])).toContain('lifecycle_version = $8')
    expect(mocks.endMemberGrantsInTransaction).toHaveBeenCalledOnce()
    expect(mocks.revokeAllUserSessions).not.toHaveBeenCalled()
  })

  it('rejects an actor with the wrong typed identity field before opening a transaction', async () => {
    const { retireDesktopUser } = await import('../src/services/directory/users.js')

    await expect(
      retireDesktopUser(
        { kind: 'control_admin', desktopUserId: ADMIN_ID } as never,
        USER_ID,
        'invalid actor',
        'idem-invalid-actor',
        null
      )
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(mocks.withTransaction).not.toHaveBeenCalled()
  })

  it('retains an unlinked user as retired inside the caller transaction when asked to', async () => {
    const { retireDesktopUserInTransaction } = await import('../src/services/directory/users.js')
    mocks.retireParentInTransaction.mockResolvedValueOnce(false)
    mocks.txQuery
      .mockResolvedValueOnce({ rows: [{ id: OPERATION_ID }], rowCount: 1 })
      .mockResolvedValueOnce(activeUser())
      .mockResolvedValueOnce({ rows: [{ has_operator_link_history: false }], rowCount: 1 })
      // The user's active identities, read before and again under the key locks,
      // then the lock of the user's account rows.
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ lifecycle_version: 2 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })

    await expect(
      retireDesktopUserInTransaction(
        { query: mocks.txQuery },
        {
          actor: { kind: 'control_admin', controlAdminId: ADMIN_ID },
          userId: USER_ID,
          reason: 'control_admin_replaced',
          idempotencyKey: 'control_admin_replaced:invitation-1',
          requestId: null,
          retainWithoutLinkHistory: true,
        }
      )
    ).resolves.toEqual({
      id: USER_ID,
      outcome: 'retired',
      operationId: OPERATION_ID,
      lifecycleVersion: 2,
      replayed: false,
    })
    expect(mocks.withTransaction).not.toHaveBeenCalled()
    const sqls = mocks.txQuery.mock.calls.map(([sql]) => String(sql))
    expect(sqls.some(sql => sql.includes('DELETE FROM users'))).toBe(false)
    expect(sqls[3]).toContain('FROM external_channel_identities')
    expect(sqls[3]).not.toContain('FOR UPDATE')
    expect(sqls[4]).toContain('FROM external_channel_identities')
    expect(sqls[4]).toContain('FOR UPDATE')
    expect(sqls[5]).toContain('FROM workflow_approval_medium_accounts')
    expect(sqls[5]).toMatch(/ORDER BY id\s+FOR NO KEY UPDATE/)
    expect(sqls[6]).toContain('UPDATE workflow_approval_medium_accounts')
    expect(sqls[7]).toContain('UPDATE workflow_approval_medium_challenges')
    expect(sqls[8]).toContain("SET lifecycle_state = 'retired'")
    expect(sqls[9]).toContain("outcome = 'retired'")
  })
})
