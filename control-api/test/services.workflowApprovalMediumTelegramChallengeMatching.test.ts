import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pool } from '../src/db.js'
import {
  TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
  type TelegramProviderEventChallengeRow,
  findMatchingTelegramProviderEventChallenge,
  telegramProviderEventCodeHash,
  upsertVerifiedTelegramAccount,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'

vi.mock('../src/db.js', () => ({
  pool: { query: vi.fn() },
}))

const mockedQuery = vi.mocked(pool.query) as ReturnType<typeof vi.fn>
const ID = 'telegram:target'

function challengeRow(
  id: string,
  userId: string,
  overrides: Partial<TelegramProviderEventChallengeRow> = {}
): TelegramProviderEventChallengeRow {
  return {
    id,
    userId,
    userEmail: `${userId}@example.com`,
    targetId: ID,
    isExpired: false,
    consumedAt: null,
    ...overrides,
  }
}

describe('Telegram provider-event challenge matching', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedQuery.mockReset()
  })

  it("reads one challenge by exact hash for the named channels and the caller's Hosts", async () => {
    const active = challengeRow('challenge-active', 'user-current')
    mockedQuery.mockResolvedValueOnce({ rows: [active], rowCount: 1 })

    await expect(
      findMatchingTelegramProviderEventChallenge('123456', [ID], ['host-a'])
    ).resolves.toMatchObject({
      id: 'challenge-active',
      userId: 'user-current',
    })
    const [sql, params] = mockedQuery.mock.calls[0]!
    expect(params).toEqual([
      TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
      telegramProviderEventCodeHash('123456'),
      [ID],
      ['host-a'],
    ])
    expect(String(sql)).toContain('c.code_hash = $2')
    expect(String(sql)).toContain('provider_channel_id = ANY')
    expect(String(sql)).toContain('c.issuing_host_ref = ANY($4::text[])')
    expect(mockedQuery).toHaveBeenCalledTimes(1)
  })

  it('requires a server-derived communication channel ref before upserting Telegram accounts', async () => {
    const db = { query: vi.fn() }

    await expect(
      upsertVerifiedTelegramAccount(
        db as never,
        'user-1',
        {
          providerUserId: '777',
          providerChannelId: '777',
        },
        null
      )
    ).rejects.toThrow('telegram_channel_ref_required')

    expect(db.query).not.toHaveBeenCalled()
  })

  it('reactivates a disabled Telegram identity for the same user before inserting', async () => {
    const db = { query: vi.fn() }
    db.query
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ id: 'account-reactivated' }], rowCount: 1 })

    await expect(
      upsertVerifiedTelegramAccount(
        db as never,
        'user-1',
        {
          providerUserId: '777',
          providerChannelId: '777',
        },
        'channels/cc-a'
      )
    ).resolves.toEqual({ ok: true, accountId: 'account-reactivated' })

    expect(db.query).toHaveBeenCalledTimes(3)
    expect(db.query.mock.calls[2]![0]).toContain('disabled_at = NULL')
    expect(db.query.mock.calls[2]![0]).toContain('disabled_at IS NOT NULL')
  })

  it('treats an active Telegram identity owned by the same user as idempotent success', async () => {
    const db = { query: vi.fn() }
    db.query
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ id: 'account-existing', user_id: 'user-1' }], rowCount: 1 })

    await expect(
      upsertVerifiedTelegramAccount(
        db as never,
        'user-1',
        {
          providerUserId: '777',
          providerChannelId: '777',
        },
        'channels/cc-a'
      )
    ).resolves.toEqual({ ok: true, accountId: 'account-existing' })

    expect(db.query).toHaveBeenCalledTimes(2)
    expect(db.query.mock.calls[1]![0]).toContain('FOR UPDATE')
  })

  it('keeps failing closed when an active Telegram identity belongs to another user', async () => {
    const db = { query: vi.fn() }
    db.query
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ id: 'account-other', user_id: 'user-2' }], rowCount: 1 })

    await expect(
      upsertVerifiedTelegramAccount(
        db as never,
        'user-1',
        {
          providerUserId: '777',
          providerChannelId: '777',
        },
        'channels/cc-a'
      )
    ).resolves.toEqual({ ok: false, error: 'telegram_identity_already_verified' })
  })

  it('resolves a same-user insert race without aborting the transaction', async () => {
    const db = { query: vi.fn() }
    db.query
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ id: 'account-raced', user_id: 'user-1' }], rowCount: 1 })

    await expect(
      upsertVerifiedTelegramAccount(
        db as never,
        'user-1',
        {
          providerUserId: '777',
          providerChannelId: '777',
        },
        'channels/cc-a'
      )
    ).resolves.toEqual({ ok: true, accountId: 'account-raced' })

    expect(db.query.mock.calls[3]![0]).toContain('ON CONFLICT DO NOTHING')
  })
})
