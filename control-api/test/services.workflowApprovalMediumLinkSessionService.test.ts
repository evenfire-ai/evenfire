import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pool, withTransaction } from '../src/db.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'

vi.mock('../src/config.js', () => ({
  config: {
    approvalMediumChallengeTtlSec: 900,
  },
}))

vi.mock('../src/db.js', () => ({
  pool: {
    query: vi.fn(),
  },
  withTransaction: vi.fn(),
}))

const mockedPoolQuery = vi.mocked(pool.query) as ReturnType<typeof vi.fn>
const mockedWithTransaction = vi.mocked(withTransaction)

describe('workflowApprovalMediumLinkSessionService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedPoolQuery.mockReset()
    mockedWithTransaction.mockReset()
  })

  // A create whose first code is free runs two statements: the retire of an
  // expired session that holds the code, then the insert.
  function queueCreateAnswers() {
    mockedPoolQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }).mockResolvedValueOnce({
      rows: [{ id: 'session-1', expiresAt: '2026-06-16T12:00:00.000Z' }],
      rowCount: 1,
    })
  }

  function insertParameters(): unknown {
    expect(mockedPoolQuery).toHaveBeenCalledTimes(2)
    const [retireSql, retireParameters] = mockedPoolQuery.mock.calls[0]!
    const [insertSql, parameters] = mockedPoolQuery.mock.calls[1]!
    expect(retireSql).toContain('UPDATE workflow_approval_medium_challenges')
    expect(insertSql).toContain('INSERT INTO workflow_approval_medium_challenges')
    expect(insertSql).toContain('ON CONFLICT (medium, code_hash)')
    // Both statements name the same medium and code.
    expect(retireParameters).toEqual([parameters[1], parameters[5]])
    return parameters
  }

  it('rejects Telegram reader-driven link sessions before storing a nonce', async () => {
    await expect(
      createMediumLinkSession({
        userId: 'user-1',
        medium: 'telegram',
      })
    ).rejects.toThrow('telegram_target_required')

    expect(mockedPoolQuery).not.toHaveBeenCalled()
  })

  it('creates Slack reader-driven link sessions scoped to a workspace', async () => {
    queueCreateAnswers()

    await expect(
      createMediumLinkSession({
        userId: 'user-1',
        medium: 'slack',
        providerWorkspaceId: 'T123',
      })
    ).resolves.toMatchObject({
      id: 'session-1',
      nonce: expect.stringMatching(/^\d{6}$/),
      expiresAt: '2026-06-16T12:00:00.000Z',
      deepLinkUrl: null,
    })

    expect(insertParameters()).toEqual([
      'user-1',
      'slack',
      '__reader_link__',
      'T123',
      null,
      expect.stringMatching(/^reader-link-sha256:/),
      120,
      null,
    ])
  })

  it('creates Slack reader-driven link sessions before the workspace is detected', async () => {
    queueCreateAnswers()

    await expect(
      createMediumLinkSession({
        userId: 'user-1',
        medium: 'slack',
      })
    ).resolves.toMatchObject({
      id: 'session-1',
      nonce: expect.stringMatching(/^\d{6}$/),
      expiresAt: '2026-06-16T12:00:00.000Z',
      deepLinkUrl: null,
    })

    expect(insertParameters()).toEqual([
      'user-1',
      'slack',
      '__reader_link__',
      null,
      null,
      expect.stringMatching(/^reader-link-sha256:/),
      120,
      null,
    ])
  })

  it('creates Teams link sessions without overwriting the channel thread preference by default', async () => {
    queueCreateAnswers()

    await createMediumLinkSession({
      userId: 'user-1',
      medium: 'teams',
    })

    expect(insertParameters()).toEqual([
      'user-1',
      'teams',
      '__reader_link__',
      null,
      null,
      expect.stringMatching(/^reader-link-sha256:/),
      120,
      null,
    ])
  })

  it('stores an explicit Teams thread reply opt-out', async () => {
    queueCreateAnswers()

    await createMediumLinkSession({
      userId: 'user-1',
      medium: 'teams',
      replyInThreads: false,
    })

    expect(insertParameters()).toEqual(expect.arrayContaining(['user-1', 'teams', false]))
  })

  it.each([
    ['an unsupported medium', { medium: 'email' }, 'unsupported_medium'],
    [
      'a workspace longer than 256 characters',
      { medium: 'slack', providerWorkspaceId: 'T'.repeat(257) },
      'invalid_provider_workspace_id',
    ],
    [
      'a channel ref longer than 256 characters',
      { medium: 'slack', communicationChannelRef: 'c'.repeat(257) },
      'invalid_provider_workspace_id',
    ],
    [
      'a thread preference that is not a boolean',
      { medium: 'teams', replyInThreads: 'yes' },
      'reply_in_threads_must_be_boolean',
    ],
  ])('rejects %s before drawing a code', async (_label, input, error) => {
    await expect(createMediumLinkSession({ userId: 'user-1', ...input })).rejects.toThrow(error)

    expect(mockedPoolQuery).not.toHaveBeenCalled()
  })

  it('rejects the create when the insert fails', async () => {
    mockedPoolQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockRejectedValueOnce(new Error('connection lost'))

    await expect(createMediumLinkSession({ userId: 'user-1', medium: 'slack' })).rejects.toThrow(
      'connection lost'
    )

    // The failed insert is not a held code: no other code is drawn.
    expect(mockedPoolQuery).toHaveBeenCalledTimes(2)
  })

  it('rejects Telegram link-session confirmations before reading the nonce', async () => {
    await expect(
      confirmMediumLinkSessionFromReader({
        nonce: '123456',
        identity: {
          medium: 'telegram',
          providerUserId: '123',
          providerChannelId: '456',
          communicationChannelRef: 'channels/cc-a',
        },
      })
    ).resolves.toEqual({ ok: false, error: 'telegram_target_required' })

    expect(mockedWithTransaction).not.toHaveBeenCalled()
  })

  it('requires a channel-scoped Slack target before reading the nonce', async () => {
    await expect(
      confirmMediumLinkSessionFromReader({
        nonce: '123456',
        identity: {
          medium: 'slack',
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
          providerChannelId: 'D123',
        },
      })
    ).resolves.toEqual({ ok: false, error: 'communication_channel_ref_required' })

    expect(mockedWithTransaction).not.toHaveBeenCalled()
  })

  it('requires a Slack workspace before reading the nonce', async () => {
    await expect(
      confirmMediumLinkSessionFromReader({
        nonce: '123456',
        identity: {
          medium: 'slack',
          providerUserId: 'U123',
          providerChannelId: 'D123',
          communicationChannelRef: 'channels/slack-a',
        },
      })
    ).resolves.toEqual({ ok: false, error: 'slack_workspace_id_required' })

    expect(mockedWithTransaction).not.toHaveBeenCalled()
  })

  // The confirm reads the session unlocked, locks the session's user, re-reads
  // the session `FOR UPDATE`, then writes the Slack identity before the account.
  // The fake answers by statement so each test names what it returns.
  function scriptedConfirmDb(answers: {
    sessionWorkspace: string | null
    identities?: Array<Record<string, unknown>>
    identityHolder?: string
    existingAccount?: Record<string, unknown>
    insertedAccount?: Record<string, unknown>
  }) {
    const session = {
      id: 'session-1',
      userId: 'user-1',
      providerWorkspaceId: answers.sessionWorkspace,
      isExpired: false,
      consumedAt: null,
    }
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM workflow_approval_medium_challenges') && !sql.includes('FOR UPDATE')) {
        return { rows: [{ id: 'session-1', userId: 'user-1' }], rowCount: 1 }
      }
      if (sql.includes('FROM users WHERE id = $1')) return { rows: [{}], rowCount: 1 }
      if (sql.includes('FROM workflow_approval_medium_challenges')) {
        return { rows: [session], rowCount: 1 }
      }
      if (sql.includes('FROM external_channel_identities') && sql.includes('FOR UPDATE')) {
        return { rows: answers.identities ?? [], rowCount: (answers.identities ?? []).length }
      }
      if (sql.includes('INSERT INTO external_channel_identities')) return { rows: [], rowCount: 1 }
      if (sql.includes('FROM external_channel_identities')) {
        return { rows: [{ userId: answers.identityHolder ?? 'user-1' }], rowCount: 1 }
      }
      if (sql.includes('DELETE FROM external_channel_unmatched_senders')) {
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM workflow_approval_medium_accounts') && sql.includes('FOR UPDATE')) {
        return answers.existingAccount
          ? { rows: [answers.existingAccount], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (sql.includes('INSERT INTO workflow_approval_medium_accounts')) {
        return { rows: [answers.insertedAccount], rowCount: 1 }
      }
      if (sql.includes('UPDATE workflow_approval_medium_challenges'))
        return { rows: [], rowCount: 1 }
      throw new Error(`unexpected statement: ${sql.slice(0, 80)}`)
    })
    return { query }
  }

  function callsMatching(db: { query: ReturnType<typeof vi.fn> }, fragment: string) {
    return db.query.mock.calls.filter(call => String(call[0]).includes(fragment))
  }

  const slackAccount = {
    id: 'account-1',
    userId: 'user-1',
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'D123',
  }

  it('rejects Slack link-session confirmations when the nonce workspace does not match', async () => {
    const db = scriptedConfirmDb({ sessionWorkspace: 'T999' })
    mockedWithTransaction.mockImplementation(async callback => callback(db as never))

    await expect(
      confirmMediumLinkSessionFromReader({
        nonce: '123456',
        identity: {
          medium: 'slack',
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
          providerChannelId: 'D123',
          communicationChannelRef: 'channels/slack-a',
        },
      })
    ).resolves.toEqual({ ok: false, error: 'link_session_workspace_mismatch' })

    // Witness: the locked session read ran; nothing after it did.
    expect(callsMatching(db, 'FOR UPDATE')).toHaveLength(1)
    expect(db.query).toHaveBeenCalledTimes(3)
    expect(callsMatching(db, 'external_channel_identities')).toHaveLength(0)
  })

  it('confirms Slack link sessions into channel-scoped verified accounts', async () => {
    const db = scriptedConfirmDb({ sessionWorkspace: 'T123', insertedAccount: slackAccount })
    mockedWithTransaction.mockImplementation(async callback => callback(db as never))

    await expect(
      confirmMediumLinkSessionFromReader({
        nonce: '123456',
        identity: {
          medium: 'slack',
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
          providerChannelId: 'D123',
          communicationChannelRef: 'channels/slack-a',
        },
      })
    ).resolves.toEqual({ ok: true, account: slackAccount })

    // One unlocked read chooses the session; the lock takes that row by id.
    const sessionReads = callsMatching(db, 'FROM workflow_approval_medium_challenges')
    expect(sessionReads).toHaveLength(2)
    expect(sessionReads[0]?.[0]).not.toContain('FOR UPDATE')
    expect(sessionReads[1]?.[0]).toContain('FOR UPDATE')
    expect(sessionReads[1]?.[1]).toEqual(['session-1'])

    expect(callsMatching(db, 'INSERT INTO external_channel_identities')[0]?.[1]).toEqual([
      'user-1',
      'T123',
      'U123',
      'code',
    ])
    expect(callsMatching(db, 'INSERT INTO workflow_approval_medium_accounts')[0]?.[1]).toEqual([
      'user-1',
      'slack',
      'U123',
      'T123',
      'D123',
      'channels/slack-a',
    ])
    expect(callsMatching(db, 'UPDATE workflow_approval_medium_challenges')[0]?.[1]).toEqual([
      'session-1',
    ])
  })

  it('confirms Slack link sessions when the nonce was created before workspace detection', async () => {
    const db = scriptedConfirmDb({ sessionWorkspace: null, insertedAccount: slackAccount })
    mockedWithTransaction.mockImplementation(async callback => callback(db as never))

    await expect(
      confirmMediumLinkSessionFromReader({
        nonce: '123456',
        identity: {
          medium: 'slack',
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
          providerChannelId: 'D123',
          communicationChannelRef: 'channels/slack-a',
        },
      })
    ).resolves.toEqual({ ok: true, account: slackAccount })

    expect(callsMatching(db, 'INSERT INTO workflow_approval_medium_accounts')[0]?.[1]).toEqual([
      'user-1',
      'slack',
      'U123',
      'T123',
      'D123',
      'channels/slack-a',
    ])
    expect(callsMatching(db, 'UPDATE workflow_approval_medium_challenges')[0]?.[1]).toEqual([
      'session-1',
    ])
  })

  it('refuses a Slack confirm when another user holds the key identity, before any account write', async () => {
    const db = scriptedConfirmDb({
      sessionWorkspace: 'T123',
      identities: [{ id: 'eci-1', userId: 'user-2', disabledAt: null, disabledReason: null }],
    })
    mockedWithTransaction.mockImplementation(async callback => callback(db as never))

    await expect(
      confirmMediumLinkSessionFromReader({
        nonce: '123456',
        identity: {
          medium: 'slack',
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
          providerChannelId: 'D123',
          communicationChannelRef: 'channels/slack-a',
        },
      })
    ).resolves.toEqual({ ok: false, error: 'medium_identity_already_bound' })

    // Witness: the key's identities were read under lock.
    expect(callsMatching(db, 'FROM external_channel_identities')).toHaveLength(1)
    expect(callsMatching(db, 'workflow_approval_medium_accounts')).toHaveLength(0)
  })
})
