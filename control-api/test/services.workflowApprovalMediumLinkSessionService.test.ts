import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pool, withTransaction } from '../src/db.js'
import { EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS } from '../src/services/advisoryLockClasses.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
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

  // A create whose first code is free runs three statements: the delete of
  // Slack and Teams sessions kept past their retention, the retire of an
  // expired session that holds the code, then the insert.
  function queueCreateAnswers() {
    mockedPoolQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({
        rows: [{ id: 'session-1', expiresAt: '2026-06-16T12:00:00.000Z' }],
        rowCount: 1,
      })
  }

  function insertParameters(): unknown {
    expect(mockedPoolQuery).toHaveBeenCalledTimes(3)
    const [deleteSql, deleteParameters] = mockedPoolQuery.mock.calls[0]!
    const [retireSql, retireParameters] = mockedPoolQuery.mock.calls[1]!
    const [insertSql, parameters] = mockedPoolQuery.mock.calls[2]!
    expect(deleteSql).toContain('DELETE FROM workflow_approval_medium_challenges')
    expect(deleteSql).toContain("medium IN ('slack', 'teams')")
    expect(deleteParameters).toEqual([24])
    expect(retireSql).toContain('UPDATE workflow_approval_medium_challenges')
    expect(insertSql).toContain('INSERT INTO workflow_approval_medium_challenges')
    expect(insertSql).toContain('ON CONFLICT (medium, code_hash)')
    expect(insertSql).not.toContain('reply_in_threads')
    // Both statements name the same medium and code.
    expect(retireParameters).toEqual([parameters[1], parameters[5]])
    return parameters
  }

  it('creates Slack reader-driven link sessions scoped to a workspace and a channel', async () => {
    queueCreateAnswers()

    await expect(
      createMediumLinkSession({
        userId: 'user-1',
        medium: 'slack',
        providerWorkspaceId: 'T123',
        communicationChannelRef: 'channels/slack-a',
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
      'channels/slack-a',
      expect.stringMatching(/^reader-link-sha256:/),
      120,
    ])
  })

  it('creates Teams link sessions scoped to a tenant and a channel', async () => {
    queueCreateAnswers()

    await createMediumLinkSession({
      userId: 'user-1',
      medium: 'teams',
      providerWorkspaceId: '11111111-1111-4111-8111-111111111111',
      communicationChannelRef: 'channels/teams-a',
    })

    expect(insertParameters()).toEqual([
      'user-1',
      'teams',
      '__reader_link__',
      '11111111-1111-4111-8111-111111111111',
      'channels/teams-a',
      expect.stringMatching(/^reader-link-sha256:/),
      120,
    ])
  })

  it.each([
    [
      'a Slack session without a workspace',
      { medium: 'slack', providerWorkspaceId: ' ', communicationChannelRef: 'channels/slack-a' },
      'slack_workspace_id_required',
    ],
    [
      'a Teams session without a tenant',
      { medium: 'teams', providerWorkspaceId: '', communicationChannelRef: 'channels/teams-a' },
      'teams_tenant_id_required',
    ],
    [
      'a session without a channel ref',
      { medium: 'slack', providerWorkspaceId: 'T123', communicationChannelRef: ' ' },
      'communication_channel_ref_required',
    ],
    [
      'a workspace longer than 256 characters',
      {
        medium: 'slack',
        providerWorkspaceId: 'T'.repeat(257),
        communicationChannelRef: 'channels/slack-a',
      },
      'invalid_provider_workspace_id',
    ],
    [
      'a channel ref longer than 256 characters',
      { medium: 'slack', providerWorkspaceId: 'T123', communicationChannelRef: 'c'.repeat(257) },
      'invalid_provider_workspace_id',
    ],
  ] as const)('rejects %s before drawing a code', async (_label, input, error) => {
    await expect(createMediumLinkSession({ userId: 'user-1', ...input })).rejects.toThrow(error)

    expect(mockedPoolQuery).not.toHaveBeenCalled()
  })

  it('rejects the create when the insert fails', async () => {
    mockedPoolQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockRejectedValueOnce(new Error('connection lost'))

    await expect(
      createMediumLinkSession({
        userId: 'user-1',
        medium: 'slack',
        providerWorkspaceId: 'T123',
        communicationChannelRef: 'channels/slack-a',
      })
    ).rejects.toThrow('connection lost')

    // The failed insert is not a held code: no other code is drawn.
    expect(mockedPoolQuery).toHaveBeenCalledTimes(3)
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
        adapter: null,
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
        adapter: slackChannelMediumAdapter,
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
        adapter: slackChannelMediumAdapter,
      })
    ).resolves.toEqual({ ok: false, error: 'slack_workspace_id_required' })

    expect(mockedWithTransaction).not.toHaveBeenCalled()
  })

  // The confirm reads the session unlocked, locks the session's user, takes the
  // key lock, re-reads the session `FOR UPDATE`, reads the exclusions of the
  // member and of the key, then writes the key identity,
  // the account and last the delete of the remembered senders. The fake answers
  // by statement so each test names what it returns.
  function scriptedConfirmDb(answers: {
    sessionWorkspace: string | null
    sessionChannelRef?: string | null
    identities?: Array<Record<string, unknown>>
    identityHolder?: string
    existingAccount?: Record<string, unknown>
    insertedAccount?: Record<string, unknown>
  }) {
    const session = {
      id: 'session-1',
      userId: 'user-1',
      providerWorkspaceId: answers.sessionWorkspace,
      communicationChannelRef:
        answers.sessionChannelRef === undefined ? 'channels/slack-a' : answers.sessionChannelRef,
      isExpired: false,
      consumedAt: null,
    }
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM workflow_approval_medium_challenges') && !sql.includes('FOR UPDATE')) {
        return { rows: [{ id: 'session-1', userId: 'user-1' }], rowCount: 1 }
      }
      if (sql.includes('FROM users WHERE id = $1')) return { rows: [{}], rowCount: 1 }
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [{}], rowCount: 1 }
      if (sql.includes('FROM workflow_approval_medium_challenges')) {
        return { rows: [session], rowCount: 1 }
      }
      // Nobody is excluded, and no administrator removed the key.
      if (sql.includes('"hasActive"')) {
        return {
          rows: [{ hasActive: false, lastHolderExcluded: false, hasBlockingEnd: false }],
          rowCount: 1,
        }
      }
      if (sql.includes('FROM external_channel_exclusions')) return { rows: [], rowCount: 0 }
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
        adapter: slackChannelMediumAdapter,
      })
    ).resolves.toEqual({ ok: false, error: 'link_session_workspace_mismatch' })

    // Witness: the locked session read ran, after the session peek, the user
    // lock and the key lock; nothing after it did.
    expect(callsMatching(db, 'FOR UPDATE')).toHaveLength(1)
    expect(callsMatching(db, 'pg_advisory_xact_lock')).toHaveLength(1)
    expect(db.query).toHaveBeenCalledTimes(4)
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
        adapter: slackChannelMediumAdapter,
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
      'slack',
      'T123',
      'U123',
      'code',
    ])
    expect(callsMatching(db, 'INSERT INTO workflow_approval_medium_accounts')[0]?.[1]).toEqual([
      'user-1',
      'slack',
      'U123',
      null,
      'T123',
      'D123',
      'channels/slack-a',
    ])
    expect(callsMatching(db, 'UPDATE workflow_approval_medium_challenges')[0]?.[1]).toEqual([
      'session-1',
    ])
  })

  it('takes its locks in the order every writer of an identity key follows', async () => {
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
        adapter: slackChannelMediumAdapter,
      })
    ).resolves.toEqual({ ok: true, account: slackAccount })

    expect(callsMatching(db, 'pg_advisory_xact_lock').map(call => call[1])).toEqual([
      [EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS, 'slack:T123:U123'],
    ])
    const lockSteps = [
      'FOR SHARE',
      'pg_advisory_xact_lock',
      'FROM workflow_approval_medium_challenges',
      'FROM external_channel_identities',
      'INSERT INTO workflow_approval_medium_accounts',
      'DELETE FROM external_channel_unmatched_senders',
    ]
    // The first statement is the unlocked session peek.
    const statements = db.query.mock.calls.slice(1).map(call => String(call[0]))
    const positions = lockSteps.map(step => statements.findIndex(sql => sql.includes(step)))
    expect(positions).not.toContain(-1)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
  })

  it.each([
    ['without a workspace', { sessionWorkspace: null }, 'link_session_workspace_mismatch'],
    [
      'without a channel ref',
      { sessionWorkspace: 'T123', sessionChannelRef: null },
      'link_session_channel_mismatch',
    ],
    [
      'issued for another channel',
      { sessionWorkspace: 'T123', sessionChannelRef: 'channels/slack-b' },
      'link_session_channel_mismatch',
    ],
  ] as const)('refuses a Slack session %s without consuming it', async (_label, answers, error) => {
    const db = scriptedConfirmDb({ ...answers, insertedAccount: slackAccount })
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
        adapter: slackChannelMediumAdapter,
      })
    ).resolves.toEqual({ ok: false, error })

    // Witness: the locked session read ran; no write followed it.
    expect(callsMatching(db, 'FOR UPDATE')).toHaveLength(1)
    expect(callsMatching(db, 'UPDATE workflow_approval_medium_challenges')).toHaveLength(0)
    expect(callsMatching(db, 'workflow_approval_medium_accounts')).toHaveLength(0)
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
        adapter: slackChannelMediumAdapter,
      })
    ).resolves.toEqual({ ok: false, error: 'medium_identity_already_bound' })

    // Witness: the key's identities were read under lock.
    expect(callsMatching(db, 'FROM external_channel_identities')).toHaveLength(1)
    expect(callsMatching(db, 'workflow_approval_medium_accounts')).toHaveLength(0)
  })
})
