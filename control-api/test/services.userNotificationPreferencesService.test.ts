import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/db.js', () => ({
  pool: {
    query: vi.fn(),
  },
}))

const { pool } = await import('../src/db.js')
const { getUserNotificationPreferences, upsertUserNotificationPreferences } =
  await import('../src/services/userNotificationPreferencesService.js')

describe('userNotificationPreferencesService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns defaults when no preference row exists', async () => {
    vi.mocked(pool.query)
      .mockResolvedValueOnce({ rows: [] } as never)
      .mockResolvedValueOnce({ rows: [{ medium: 'telegram' }, { medium: 'slack' }] } as never)

    const result = await getUserNotificationPreferences('user-1')

    expect(result).toEqual({
      preferredMedium: null,
      preferredAccountId: null,
      channelFallbackEnabled: false,
      verifiedMedia: ['telegram', 'slack'],
    })
    expect(pool.query).toHaveBeenCalledTimes(2)
  })

  it('rejects unverified preferred mediums', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({ rows: [] } as never)

    await expect(
      upsertUserNotificationPreferences('user-1', {
        preferredMedium: 'slack',
        channelFallbackEnabled: true,
      })
    ).rejects.toThrow('preferred_medium_not_verified')
  })

  it('keeps the stored medium when preferredMedium is absent', async () => {
    vi.mocked(pool.query)
      // INSERT ... RETURNING user_id: one row written.
      .mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }], rowCount: 1 } as never)
      .mockResolvedValueOnce({
        rows: [
          { preferredMedium: 'telegram', preferredAccountId: null, channelFallbackEnabled: false },
        ],
      } as never)
      .mockResolvedValueOnce({ rows: [{ medium: 'telegram' }] } as never)

    const result = await upsertUserNotificationPreferences('user-1', {
      channelFallbackEnabled: false,
    })

    expect(result.preferredMedium).toBe('telegram')
    const calls = vi.mocked(pool.query).mock.calls.map(([sql]) => String(sql))
    // Witness: the write ran exactly once.
    expect(
      calls.filter(sql => sql.includes('INSERT INTO user_notification_preferences'))
    ).toHaveLength(1)
    // No medium verification query: the medium was not named.
    expect(calls.filter(sql => sql.includes('AND medium = $2'))).toHaveLength(0)
    const params = upsertParams()
    expect(params).toHaveLength(8)
    // mediumNamed=false: the UPDATE arm keeps the stored medium.
    expect(params[6]).toBe(false)
    // fallbackNamed=true: the named false is written.
    expect(params[7]).toBe(true)
  })

  it('rejects non-boolean channelFallbackEnabled without coercion', async () => {
    await expect(
      upsertUserNotificationPreferences('user-1', {
        preferredMedium: null,
        channelFallbackEnabled: 'true' as unknown as boolean,
      })
    ).rejects.toThrow('invalid_channel_fallback_enabled')

    expect(pool.query).not.toHaveBeenCalled()
  })

  it('persists channelFallbackEnabled false when the body names the medium and the fallback', async () => {
    vi.mocked(pool.query)
      // INSERT ... RETURNING user_id: one row written.
      .mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }], rowCount: 1 } as never)
      .mockResolvedValueOnce({
        rows: [
          {
            preferredMedium: null,
            channelFallbackEnabled: false,
          },
        ],
      } as never)
      .mockResolvedValueOnce({ rows: [] } as never)

    const result = await upsertUserNotificationPreferences('user-1', {
      preferredMedium: null,
      channelFallbackEnabled: false,
    })

    expect(result.channelFallbackEnabled).toBe(false)
    // INSERT params: userId, preferredMedium, preferredAccountId, channelFallbackEnabled,
    // accountProvided, optIn, mediumNamed, fallbackNamed. accountProvided=false here
    // (preferredAccountId was not in the input) so the stored preferred_account_id is
    // preserved by the ON CONFLICT CASE; optIn=false because no channelFallbackOptIn
    // marker was sent; mediumNamed=true and fallbackNamed=true because both fields were
    // in the input, so the UPDATE arm writes them.
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_notification_preferences'),
      ['user-1', null, null, false, false, false, true, true]
    )
  })

  const ACCT_ID = '22222222-2222-2222-2222-222222222222'

  it('persists a preferred account id after validating ownership', async () => {
    vi.mocked(pool.query)
      // getVerifiedMediumAccountById ownership check (account belongs to user, active)
      .mockResolvedValueOnce({
        rows: [{ id: ACCT_ID, userId: 'user-1', medium: 'telegram' }],
      } as never)
      // INSERT ... RETURNING user_id: one row written (stored true, R74 shape).
      .mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }], rowCount: 1 } as never)
      // getUserNotificationPreferences: prefs + media
      .mockResolvedValueOnce({
        rows: [
          { preferredMedium: null, preferredAccountId: ACCT_ID, channelFallbackEnabled: true },
        ],
      } as never)
      .mockResolvedValueOnce({ rows: [{ medium: 'telegram' }] } as never)

    const result = await upsertUserNotificationPreferences('user-1', {
      preferredMedium: null,
      preferredAccountId: ACCT_ID,
      channelFallbackEnabled: true,
    })

    expect(result.preferredAccountId).toBe(ACCT_ID)
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO user_notification_preferences'),
      ['user-1', null, ACCT_ID, true, true, false, true, true]
    )
  })

  it('rejects a preferred account id that does not belong to the user or is disabled', async () => {
    // Valid UUID shape so it passes the regex and reaches the ownership lookup,
    // which returns no row (not owned / disabled / missing).
    vi.mocked(pool.query).mockResolvedValueOnce({ rows: [] } as never)

    await expect(
      upsertUserNotificationPreferences('user-1', {
        preferredMedium: null,
        preferredAccountId: '11111111-1111-1111-1111-111111111111',
        channelFallbackEnabled: true,
      })
    ).rejects.toThrow('preferred_account_not_found')

    expect(pool.query).toHaveBeenCalledOnce()
  })

  it('rejects a non-uuid preferred account id without a db lookup', async () => {
    await expect(
      upsertUserNotificationPreferences('user-1', {
        preferredMedium: null,
        preferredAccountId: 'not-a-uuid',
        channelFallbackEnabled: true,
      })
    ).rejects.toThrow('preferred_account_not_found')

    expect(pool.query).not.toHaveBeenCalled()
  })

  function mockOptInWrite() {
    vi.mocked(pool.query)
      .mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }], rowCount: 1 } as never)
      .mockResolvedValueOnce({
        rows: [{ preferredMedium: null, preferredAccountId: null, channelFallbackEnabled: true }],
      } as never)
      .mockResolvedValueOnce({ rows: [] } as never)
  }

  function upsertParams(): unknown[] {
    const call = vi
      .mocked(pool.query)
      .mock.calls.find(([sql]) => String(sql).includes('INSERT INTO user_notification_preferences'))
    if (!call) throw new Error('the upsert was not queried')
    return call[1] as unknown[]
  }

  it('rejects a non-boolean opt-in marker before any query', async () => {
    for (const marker of ['true', 1, null]) {
      vi.mocked(pool.query).mockClear()
      await expect(
        upsertUserNotificationPreferences('user-1', {
          preferredMedium: null,
          channelFallbackEnabled: true,
          channelFallbackOptIn: marker,
        })
      ).rejects.toThrow('invalid_channel_fallback_opt_in')
      expect(pool.query).not.toHaveBeenCalled()
    }

    vi.mocked(pool.query).mockClear()
    mockOptInWrite()
    await expect(
      upsertUserNotificationPreferences('user-1', {
        preferredMedium: null,
        channelFallbackEnabled: true,
        channelFallbackOptIn: true,
      })
    ).resolves.toMatchObject({ channelFallbackEnabled: true })
    expect(vi.mocked(pool.query).mock.calls.length).toBeGreaterThan(0)
    const params = upsertParams()
    expect(params).toHaveLength(8)
    expect(params[5]).toBe(true)
  })

  it('throws channel_fallback_opt_in_required when the conditional upsert writes nothing', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)

    await expect(
      upsertUserNotificationPreferences('user-1', {
        preferredMedium: null,
        channelFallbackEnabled: true,
      })
    ).rejects.toThrow('channel_fallback_opt_in_required')
    // Only the upsert ran: the GET that follows a successful write was not queried.
    expect(pool.query).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(pool.query).mock.calls[0]![0])).toContain(
      'INSERT INTO user_notification_preferences'
    )

    vi.mocked(pool.query).mockClear()
    mockOptInWrite()
    await expect(
      upsertUserNotificationPreferences('user-1', {
        preferredMedium: null,
        channelFallbackEnabled: true,
        channelFallbackOptIn: true,
      })
    ).resolves.toMatchObject({ channelFallbackEnabled: true })
    expect(vi.mocked(pool.query).mock.calls.length).toBeGreaterThan(0)
    const params = upsertParams()
    expect(params).toHaveLength(8)
    expect(params[5]).toBe(true)
  })
})
