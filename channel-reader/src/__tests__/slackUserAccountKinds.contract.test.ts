/**
 * S16 (R2-L8, channel-reader half): every row of
 * tests/contracts/slack-user-account-kinds.json gets its "full member" verdict
 * from the reader: the real SlackAdapter parses the row's `users.info` user
 * (a stub WebClient answers `{ ok: true, user: row.user }`), and
 * `isFullWorkspaceMember` judges the account against the bot's workspace.
 * control-api reads the same table through its email link
 * (control-api/test/slackUserAccountKinds.contract.realPostgres.integration.test.ts),
 * so the two services give the same verdict on every row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SlackAdapter } from '../channels/slack'
import { isFullWorkspaceMember } from '../slackContextRead'
import { newSlackUserLookupBudget } from '../slackNames'

const slackState = vi.hoisted(() => ({
  instances: [] as Array<{
    auth: { test: ReturnType<typeof vi.fn> }
    users: { info: ReturnType<typeof vi.fn> }
  }>,
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    const instance = {
      auth: {
        test: vi.fn().mockResolvedValue({ ok: true, user: 'bot', user_id: 'U_BOT', team_id: 'T1' }),
      },
      users: {
        info: vi.fn().mockRejectedValue(new Error('users.info stub: no answer set by this test')),
      },
    }
    slackState.instances.push(instance)
    return instance
  }),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const ACCOUNT_KINDS_PATH = path.join(
  __dirname,
  '../../../tests/contracts/slack-user-account-kinds.json'
)

type AccountKindRow = {
  name: string
  botWorkspaceId: string
  user: Record<string, unknown> & { id: string }
  fullMember: boolean
}

const ACCOUNT_FLAGS = ['is_bot', 'is_restricted', 'is_ultra_restricted', 'deleted'] as const

function accountKindRows(): AccountKindRow[] {
  const table = JSON.parse(readFileSync(ACCOUNT_KINDS_PATH, 'utf8')) as { rows: AccountKindRow[] }
  return table.rows
}

beforeEach(() => {
  slackState.instances.length = 0
})

describe('slack user account kinds contract (R2-L8, channel-reader half)', () => {
  const rows = accountKindRows()

  it('the table has at least 10 rows, both verdicts, and only boolean flags', () => {
    expect(rows.length).toBeGreaterThanOrEqual(10)
    expect(rows.some(row => row.fullMember)).toBe(true)
    expect(rows.some(row => !row.fullMember)).toBe(true)
    for (const row of rows) {
      expect(typeof row.user.id).toBe('string')
      expect(typeof row.botWorkspaceId).toBe('string')
      for (const flag of ACCOUNT_FLAGS) {
        if (flag in row.user) expect(typeof row.user[flag], `${row.name} ${flag}`).toBe('boolean')
      }
    }
  })

  it.each(rows.map(row => [row.name, row] as const))(
    'every row gets its verdict from the reader: %s',
    async (_name, row) => {
      const adapter = new SlackAdapter()
      await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
      expect(slackState.instances).toHaveLength(5)
      const readClient = slackState.instances[3]!
      readClient.users.info.mockResolvedValue({ ok: true, user: row.user })

      const accounts = await adapter.readUserAccounts([row.user.id], newSlackUserLookupBudget())

      // Witness: the reader asked Slack about the row's id and parsed an account.
      expect(readClient.users.info).toHaveBeenCalledWith({ user: row.user.id })
      expect(accounts.has(row.user.id)).toBe(true)
      const account = accounts.get(row.user.id)!
      expect(account).not.toBeNull()
      expect(isFullWorkspaceMember(account, row.botWorkspaceId)).toBe(row.fullMember)
    }
  )
})
