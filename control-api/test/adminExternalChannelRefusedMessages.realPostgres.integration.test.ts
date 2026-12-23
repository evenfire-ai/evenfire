import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { initDb } from '../src/db.js'
import { disableIdentityByIdForUser } from '../src/services/externalChannelIdentityRevocationService.js'
import { pruneRefusedMessages } from '../src/services/externalChannelRefusedMessages.js'
import {
  DELETE_REFUSED_MESSAGES,
  INSERT_REFUSED_MESSAGE,
  type RefusedMessagesDatabase,
  openRefusedMessagesDatabase,
} from './helpers/refusedMessagesDatabase.js'
import {
  ACCESS_DENIED,
  type Medium,
  NOT_LINKED,
  type RefusedMessagesHarness,
  SENDERS,
  refusedMessagesHarness,
} from './helpers/refusedMessagesHarness.js'
import './realPostgres.requirement.ts'

vi.mock('../src/db.js', async importOriginal =>
  (await import('./helpers/refusedMessagesDatabase.js')).onRefusedMessagesDatabase(
    await importOriginal()
  )
)

const START_OF_TODAY = `date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`
const LIMIT = 1_000
const EMAIL = 'sender@example.test'
const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL

describe.skipIf(!adminUrl)('refused messages of a channel for Control UI (real PostgreSQL)', () => {
  const databaseName = `refused_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let database: RefusedMessagesDatabase
  let harness: RefusedMessagesHarness

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${databaseName}"`)
    database = await openRefusedMessagesDatabase(adminUrl!, databaseName, initDb)
  })
  beforeEach(async () => {
    await database.reset()
    harness = refusedMessagesHarness(database)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  afterAll(async () => {
    try {
      await database?.close()
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })

  const listedTexts = async (name?: string) =>
    (await harness.list(name)).body.messages.map(message => message.text)
  const listedUsers = async () =>
    (await harness.list()).body.messages.map(message => message.user?.userId ?? null)

  it('returns the whole answer for one refused message', async () => {
    harness.setChannel()
    await harness.send('slack', { id: 'm-1', text: 'Hello' }, { conversation: 'C0TITLED' })
    const [row] = await database.rows()
    const today = row!.refused_at.toISOString().slice(0, 10)

    await expect(harness.list()).resolves.toEqual({
      status: 200,
      body: {
        today,
        dailyLimit: LIMIT,
        days: [{ day: today, medium: 'slack', reason: 'medium_account_not_found', count: 1 }],
        messages: [
          {
            refusedAt: row!.refused_at.toISOString(),
            medium: 'slack',
            providerScopeId: SENDERS.slack.scope,
            providerAccountId: SENDERS.slack.account,
            user: null,
            conversationId: 'C0TITLED',
            conversationTitle: 'Invoices',
            reason: 'medium_account_not_found',
            text: 'Hello',
          },
        ],
        more: false,
      },
    })
  })

  it('gives the title of the conversation, or null when the channel has none for it', async () => {
    harness.setChannel()
    await harness.send('slack', { id: '1', text: 'titled' }, { conversation: 'C0TITLED' })
    await harness.send('slack', { id: '2', text: 'untitled' }, { conversation: 'C0UNTITLED' })
    await harness.send('slack', { id: '3', text: 'direct' })
    // The Telegram group has a title; the same id on Slack is another conversation.
    await harness.send('telegram', { id: '4', text: 'group' }, { conversation: '-100700' })
    await harness.send('slack', { id: '5', text: 'same id' }, { conversation: '-100700' })

    const { body } = await harness.list()
    expect(body.messages.map(({ text, conversationTitle }) => [text, conversationTitle])).toEqual([
      ['same id', null],
      ['group', 'Warehouse'],
      ['direct', null],
      ['untitled', null],
      ['titled', 'Invoices'],
    ])
  })

  describe('the Evenfire user of a message', () => {
    it.each(['slack', 'teams', 'telegram'] as const)(
      '%s: the person linked now, also when the link came after the refusal',
      async medium => {
        harness.setChannel()
        await expect(harness.send(medium, { id: '1', text: 'before' })).resolves.toEqual(NOT_LINKED)
        expect(await listedUsers()).toEqual([null])

        const user = await harness.addUser({ name: 'Linked person', email: EMAIL })
        await harness.link(medium, user)
        await expect(harness.send(medium, { id: '2', text: 'after' })).resolves.toEqual(
          ACCESS_DENIED
        )

        const { body } = await harness.list()
        const linked = { userId: user, name: 'Linked person', email: EMAIL }
        expect(body.messages.map(({ text, user: shown }) => [text, shown])).toEqual([
          ['after', linked],
          ['before', linked],
        ])
      }
    )

    it('teams: the directory user id of the request in upper case', async () => {
      harness.setChannel()
      const user = await harness.addUser()
      await harness.link('teams', user)
      const identity = harness.identity('teams')
      const upperCase = String(identity.providerDirectoryUserId).toUpperCase()
      expect(upperCase).not.toBe(identity.providerDirectoryUserId)

      await expect(
        harness.resolveBody({
          providerIdentity: { ...identity, providerDirectoryUserId: upperCase },
          message: { id: '1', text: 'Hello' },
        })
      ).resolves.toEqual(ACCESS_DENIED)
      expect(await listedUsers()).toEqual([user])
    })

    it('teams: nobody when the request had no directory user id', async () => {
      harness.setChannel()
      await harness.link('teams', await harness.addUser())
      const { providerDirectoryUserId: _directory, ...identity } = harness.identity('teams')
      await harness.resolveBody({
        providerIdentity: identity,
        message: { id: '1', text: 'Hello' },
      })
      const { body } = await harness.list()
      expect(body.messages).toEqual([
        expect.objectContaining({ providerAccountId: SENDERS.teams.id, user: null }),
      ])
    })

    it.each(['slack', 'teams'] as const)(
      '%s: the person the email matched and the channel refused',
      async medium => {
        harness.setChannel()
        harness.emails[medium] = EMAIL
        const user = await harness.addUser({ email: EMAIL })
        await expect(harness.send(medium, { id: '1', text: 'Hello' })).resolves.toEqual(
          ACCESS_DENIED
        )
        expect(await listedUsers()).toEqual([user])
      }
    )

    it('a person the email matched, refused in two channels, is shown in both', async () => {
      harness.emails.slack = EMAIL
      const user = await harness.addUser({ email: EMAIL })
      for (const channel of ['channel-a', 'channel-b']) {
        harness.setChannel({ name: channel })
        await expect(
          harness.send('slack', { id: '1', text: channel }, { channel })
        ).resolves.toEqual(ACCESS_DENIED)
      }
      for (const channel of ['channel-a', 'channel-b']) {
        const { status, body } = await harness.list(channel)
        expect(status).toBe(200)
        expect(body.messages.map(({ text, user: shown }) => [text, shown?.userId])).toEqual([
          [channel, user],
        ])
      }
    })

    it('slack: a person whose link ended is not shown', async () => {
      harness.setChannel()
      const user = await harness.addUser()
      await harness.link('slack', user)
      await harness.send('slack', { id: '1', text: 'Hello' })
      expect(await listedUsers()).toEqual([user])

      const identities = await database.pool.query<{ id: string }>(
        'SELECT id FROM external_channel_identities WHERE user_id = $1',
        [user]
      )
      await expect(
        disableIdentityByIdForUser({
          userId: user,
          identityId: identities.rows[0]!.id,
          reason: 'admin_removal',
        })
      ).resolves.toBe(true)
      expect(await listedUsers()).toEqual([null])
    })

    it('telegram: a person whose link ended is not shown', async () => {
      harness.setChannel()
      const user = await harness.addUser()
      await harness.link('telegram', user)
      await harness.send('telegram', { id: '1', text: 'Hello' })
      expect(await listedUsers()).toEqual([user])

      const ended = await database.pool.query(
        'UPDATE workflow_approval_medium_accounts SET disabled_at = now() WHERE user_id = $1',
        [user]
      )
      expect(ended.rowCount).toBe(1)
      expect(await listedUsers()).toEqual([null])
    })

    it.each([
      ['a linked person', false],
      ['a person matched by email', true],
    ])('%s who is no longer active is not shown, and the row stays', async (_name, matched) => {
      harness.setChannel()
      const user = await harness.addUser({ email: EMAIL })
      if (matched) harness.emails.slack = EMAIL
      else await harness.link('slack', user)
      await harness.send('slack', { id: '1', text: 'Hello' })
      expect(await listedUsers()).toEqual([user])

      await harness.retire(user)
      expect(await listedTexts()).toEqual(['Hello'])
      expect(await listedUsers()).toEqual([null])
    })

    it('telegram: an account with several rows gives each message once', async () => {
      harness.setChannel()
      const early = await harness.addUser({ name: 'Early' })
      const late = await harness.addUser({ name: 'Late' })
      const gone = await harness.addUser({ name: 'Gone' })
      await harness.link('telegram', early, {
        conversation: '-100700',
        verifiedAt: '2026-01-01T00:00:00Z',
      })
      await harness.link('telegram', late, {
        conversation: '-100701',
        verifiedAt: '2026-02-01T00:00:00Z',
      })
      await harness.link('telegram', gone, {
        conversation: '-100702',
        verifiedAt: '2026-03-01T00:00:00Z',
      })
      await harness.retire(gone)
      for (const conversation of ['-100700', '-100701', '-100702', '-100703']) {
        await harness.send('telegram', { id: '1', text: conversation }, { conversation })
      }

      const { body } = await harness.list()
      expect(body.messages.map(({ text, user }) => [text, user?.name])).toEqual([
        // No active row of the chat: the person whose link was verified last.
        ['-100703', 'Late'],
        ['-100702', 'Late'],
        ['-100701', 'Late'],
        ['-100700', 'Early'],
      ])
    })

    it('an account of another workspace with the same id is not the sender', async () => {
      harness.setChannel()
      await harness.send('slack', { id: '1', text: 'Hello' })
      const user = await harness.addUser()
      await database.pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'slack', 'T0OTHER', $2, 'code')`,
        [user, SENDERS.slack.account]
      )
      expect(await listedUsers()).toEqual([null])
      await harness.link('slack', user)
      expect(await listedUsers()).toEqual([user])
    })

    it('an account of another provider with the same id is not the sender', async () => {
      harness.setChannel()
      await harness.send('telegram', { id: '1', text: 'Hello' })
      const user = await harness.addUser()
      await database.pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'slack', $2, $3, 'code')`,
        [user, SENDERS.slack.scope, SENDERS.telegram.account]
      )
      expect(await listedUsers()).toEqual([null])
      await harness.link('telegram', user)
      expect(await listedUsers()).toEqual([user])
    })
  })

  it('lists the newest 200 messages, says that there are more, and counts all of them', async () => {
    const uid = harness.setChannel()
    await database.seedRows({ uid, count: 199, at: `now() - n * interval '1 millisecond'` })
    await harness.send('slack', { id: 'newest', text: 'newest' })
    const full = await harness.list()
    expect(full.body.messages).toHaveLength(200)
    expect(full.body.more).toBe(false)

    await database.seedRows({
      uid,
      count: 1,
      prefix: 'oldest-',
      at: `now() - interval '10 seconds'`,
    })
    const { body } = await harness.list()
    expect(body.messages).toHaveLength(200)
    expect(body.messages[0]!.text).toBe('newest')
    expect(body.messages[199]!.text).toBe('earlier message 199')
    expect(body.more).toBe(true)
    expect(body.days.reduce((total, day) => total + day.count, 0)).toBe(201)
  })

  it('counts by UTC day, provider and reason, for today and the 29 days before it', async () => {
    const uid = harness.setChannel()
    const seeds: Array<{ medium: Medium; count: number; reason?: string; at: string }> = [
      { medium: 'slack', count: 2, at: START_OF_TODAY },
      { medium: 'slack', count: 1, reason: 'agent_missing', at: START_OF_TODAY },
      { medium: 'teams', count: 3, at: START_OF_TODAY },
      { medium: 'slack', count: 4, at: `${START_OF_TODAY} - interval '1 millisecond'` },
      { medium: 'slack', count: 5, at: `${START_OF_TODAY} - interval '29 days'` },
      {
        medium: 'slack',
        count: 6,
        at: `${START_OF_TODAY} - interval '29 days' - interval '1 millisecond'`,
      },
    ]
    for (const [index, seed] of seeds.entries()) {
      await database.seedRows({ uid, prefix: `${index}-`, ...seed })
    }
    const dayBefore = async (days: number) =>
      (
        await database.pool.query<{ day: string }>(
          `SELECT to_char(now() AT TIME ZONE 'UTC' - $1 * interval '1 day', 'YYYY-MM-DD') AS day`,
          [days]
        )
      ).rows[0]!.day
    const today = await dayBefore(0)
    const notLinked = 'medium_account_not_found'

    // The session time zone changes no day.
    for (const timeZone of ['Etc/UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      await database.inTimeZone(timeZone, async () => {
        const { body } = await harness.list()
        expect(body.today, timeZone).toBe(today)
        expect(body.days, timeZone).toEqual([
          { day: today, medium: 'slack', reason: 'agent_missing', count: 1 },
          { day: today, medium: 'slack', reason: notLinked, count: 2 },
          { day: today, medium: 'teams', reason: notLinked, count: 3 },
          { day: await dayBefore(1), medium: 'slack', reason: notLinked, count: 4 },
          { day: await dayBefore(29), medium: 'slack', reason: notLinked, count: 5 },
        ])
        expect(body.messages, timeZone).toHaveLength(15)
      })
    }
  })

  describe('a deleted channel', () => {
    async function refuseOn(name: string, text: string): Promise<void> {
      await expect(harness.send('slack', { id: text, text }, { channel: name })).resolves.toEqual(
        NOT_LINKED
      )
    }

    it('loses its rows; another channel keeps its own', async () => {
      const uid = harness.setChannel()
      const other = harness.setChannel({ name: 'channel-b' })
      await refuseOn('channel-a', 'first')
      await refuseOn('channel-b', 'second')

      await expect(harness.deleteChannel()).resolves.toBe(200)

      expect(await database.rows(uid)).toEqual([])
      expect(await database.rows(other)).toHaveLength(1)
      expect((await harness.list()).status).toBe(404)
      expect(await listedTexts('channel-b')).toEqual(['second'])
    })

    it('a row inserted after the cleanup stays until the retention, and no read returns it', async () => {
      const uid = harness.setChannel()
      let deleted: number | null = null
      database.on('before', INSERT_REFUSED_MESSAGE, async () => {
        deleted = await harness.deleteChannel()
      })
      await refuseOn('channel-a', 'late')

      expect(deleted).toBe(200)
      expect(await database.rows(uid)).toHaveLength(1)
      harness.setChannel()
      expect(await listedTexts()).toEqual([])

      await database.pool.query(
        `UPDATE external_channel_refused_messages SET refused_at = now() - interval '31 days'`
      )
      expect(await pruneRefusedMessages()).toBe(1)
      expect(await database.rows()).toEqual([])
    })

    it.each([
      ['its cleanup fails', 200],
      ['it is deleted with kubectl', null],
    ])('%s: a new channel of the same name has none of the rows', async (_name, status) => {
      const uid = harness.setChannel()
      await database.seedRows({ uid, count: LIMIT })
      if (status === null) harness.removeChannel()
      else {
        database.on('before', DELETE_REFUSED_MESSAGES, () => {
          throw new Error('fixture: the database is gone')
        })
        await expect(harness.deleteChannel()).resolves.toBe(status)
        expect(database.pendingHooks()).toEqual([])
      }
      expect(await database.rows(uid)).toHaveLength(LIMIT)

      const created = harness.setChannel()
      expect(created).not.toBe(uid)
      expect((await harness.list()).body).toMatchObject({ days: [], messages: [], more: false })

      // The rows of the earlier channel do not count for the limit of the new one.
      await refuseOn('channel-a', 'new')
      expect(await listedTexts()).toEqual(['new'])
      expect(await database.rows(created)).toHaveLength(1)
    })

    it('a cleanup that runs after the name was used again leaves the new rows', async () => {
      const uid = harness.setChannel()
      await refuseOn('channel-a', 'old')
      let created = ''
      harness.afterNextDelete(async () => {
        created = harness.setChannel()
        await refuseOn('channel-a', 'new')
      })

      await expect(harness.deleteChannel()).resolves.toBe(200)

      expect(created).not.toBe('')
      expect(await database.rows(uid)).toEqual([])
      expect(await listedTexts()).toEqual(['new'])
    })
  })
})
