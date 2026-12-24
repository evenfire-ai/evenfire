import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { initDb } from '../src/db.js'
import {
  pruneRefusedMessages,
  recordRefusedMessage,
} from '../src/services/externalChannelRefusedMessages.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import {
  INSERT_REFUSED_MESSAGE,
  type RefusedMessagesDatabase,
  openRefusedMessagesDatabase,
} from './helpers/refusedMessagesDatabase.js'
import {
  ACCESS_DENIED,
  CHANNEL,
  HOST,
  NAMESPACE,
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
const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL

describe.skipIf(!adminUrl)('refused message rows (real PostgreSQL)', () => {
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

  const countRows = async (uid?: string) => (await database.rows(uid)).length
  const insertAttempts = () =>
    database.statements.filter(statement => INSERT_REFUSED_MESSAGE.test(statement)).length

  describe('one row per message and channel', () => {
    it('keeps the first reason, also when the message is accepted later (known gap)', async () => {
      harness.setChannel()
      const message = { id: 'm-1', text: 'Hello' }
      await expect(harness.send('slack', message)).resolves.toEqual(NOT_LINKED)
      const first = await database.rows()
      expect(first).toEqual([
        expect.objectContaining({ message_id: 'm-1', reason: 'medium_account_not_found' }),
      ])

      const user = await harness.addUser()
      await harness.link('slack', user)
      await expect(harness.send('slack', message)).resolves.toEqual(ACCESS_DENIED)
      expect(insertAttempts()).toBe(2)
      expect(await database.rows()).toEqual(first)

      await database.pool.query('INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)', [
        user,
        HOST,
      ])
      await expect(harness.send('slack', message)).resolves.toMatchObject({ status: 200 })
      expect(await database.rows()).toEqual(first)
    })

    it('an edited message is a second row, and the first keeps its text', async () => {
      harness.setChannel()
      await harness.send('slack', { id: '1764500000.000100', text: 'First text' })
      await harness.send('slack', {
        id: '1764500000.000100:edited:1764500009.000200',
        text: 'Second text',
      })
      expect((await database.rows()).map(row => row.message_text)).toEqual([
        'First text',
        'Second text',
      ])
    })

    it('two chats with the same message id, and one message seen by two channels', async () => {
      const uid = harness.setChannel()
      const other = harness.setChannel({ name: 'channel-b' })
      await harness.send('telegram', { id: '7', text: 'In private' })
      await harness.send('telegram', { id: '7', text: 'In the group' }, { conversation: '-100700' })
      await harness.send(
        'telegram',
        { id: '7', text: 'In the group' },
        { conversation: '-100700', channel: 'channel-b' }
      )
      expect((await database.rows(uid)).map(row => row.message_text)).toEqual([
        'In private',
        'In the group',
      ])
      expect((await database.rows(other)).map(row => row.message_text)).toEqual(['In the group'])
    })

    it('known gap: a second message with a stored key gets no row and no log', async () => {
      harness.setChannel()
      await harness.send('telegram', { id: '1', text: 'To the first bot' })
      const output = capturePinoOutput()
      try {
        await expect(
          harness.send('telegram', { id: '1', text: 'To the bot that replaced it' })
        ).resolves.toEqual(NOT_LINKED)
      } finally {
        output.restore()
      }
      expect(insertAttempts()).toBe(2)
      expect(
        output.records().filter(record => String(record.event).includes('refused_message'))
      ).toEqual([])
      expect((await database.rows()).map(row => row.message_text)).toEqual(['To the first bot'])
    })
  })

  it.each([
    ['a text of 300 units', 'a'.repeat(300), 'a'.repeat(300)],
    ['300 units in 150 characters', '😀'.repeat(150), '😀'.repeat(150)],
    ['the first 299 units and the mark', `${'a'.repeat(299)}…`, `${'a'.repeat(299)}…`],
    ['half of a surrogate pair', `${'a'.repeat(298)}\ud83d…`, `${'a'.repeat(298)}\ufffd…`],
    ['U+0000 inside', 'before\u0000after\u0000', 'beforeafter'],
    ['no text: only attachments', '', ''],
  ])('stores %s', async (_name, text, expected) => {
    harness.setChannel()
    await expect(harness.send('slack', { id: 'm-1', text })).resolves.toEqual(NOT_LINKED)
    expect((await database.rows()).map(row => row.message_text)).toEqual([expected])
  })

  it('stores a reason that the code does not know today', async () => {
    const uid = harness.setChannel()
    await recordRefusedMessage({
      gateway: harness.gateway,
      medium: 'slack',
      sender: {
        providerUserId: SENDERS.slack.id,
        providerWorkspaceId: SENDERS.slack.scope,
        providerDirectoryUserId: null,
      },
      conversationId: SENDERS.slack.conversation,
      target: {
        hostRef: HOST,
        communicationChannelNamespace: NAMESPACE,
        communicationChannelName: CHANNEL,
      },
      message: { id: 'm-1', text: 'Hello' },
      reason: 'a_reason_of_a_later_version',
    })
    expect((await database.rows(uid)).map(row => row.reason)).toEqual([
      'a_reason_of_a_later_version',
    ])
  })

  it('the retention deletes a row of 31 days and keeps one of 29', async () => {
    const uid = harness.setChannel()
    for (const days of [29, 31]) {
      await database.seedRows({
        uid,
        count: 1,
        prefix: `${days} days: `,
        at: `now() - interval '${days} days'`,
      })
    }
    expect(await pruneRefusedMessages()).toBe(1)
    expect((await database.rows()).map(row => row.message_id)).toEqual(['29 days: 1'])
  })

  describe('the limit of 1,000 rows per channel and day', () => {
    it.each([
      ['one provider', [{ medium: 'slack', count: LIMIT - 1 }]],
      [
        'two providers together',
        [
          { medium: 'slack', count: 600 },
          { medium: 'teams', count: 399 },
        ],
      ],
    ])('%s: row 1,000 is stored and row 1,001 is not', async (_name, seeds) => {
      const uid = harness.setChannel()
      const other = harness.setChannel({ name: 'channel-b' })
      for (const seed of seeds) await database.seedRows({ uid, ...seed })

      await expect(harness.send('telegram', { id: '1', text: 'Stored' })).resolves.toEqual(
        NOT_LINKED
      )
      expect(await countRows(uid)).toBe(LIMIT)
      await expect(harness.send('telegram', { id: '2', text: 'Not stored' })).resolves.toEqual(
        NOT_LINKED
      )
      expect(insertAttempts()).toBe(2)
      expect(await countRows(uid)).toBe(LIMIT)

      // The limit is of one channel.
      await harness.send('telegram', { id: '2', text: 'Stored' }, { channel: 'channel-b' })
      expect(await countRows(other)).toBe(1)
    })

    it('known gap: refusals at once stay within the limit plus those in flight', async () => {
      const uid = harness.setChannel()
      await database.seedRows({ uid, count: LIMIT - 1 })
      const inFlight = 5
      const answers = await Promise.all(
        Array.from({ length: inFlight }, (_, index) =>
          harness.send('telegram', { id: `at-once-${index}`, text: 'Hello' })
        )
      )
      expect(answers).toEqual(Array.from({ length: inFlight }, () => NOT_LINKED))
      const count = await countRows(uid)
      expect(count).toBeGreaterThanOrEqual(LIMIT)
      expect(count).toBeLessThanOrEqual(LIMIT + inFlight - 1)
    })

    // At any moment at least one of the two is on another date than UTC.
    it.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago'])(
      'counts UTC days when the session is on %s',
      async timeZone => {
        const uid = harness.setChannel()
        await database.inTimeZone(timeZone, async () => {
          await database.seedRows({
            uid,
            count: LIMIT,
            prefix: 'yesterday-',
            at: `${START_OF_TODAY} - interval '1 millisecond'`,
          })
          await harness.send('telegram', { id: '1', text: 'Stored: the first of today' })
          expect(await countRows(uid)).toBe(LIMIT + 1)

          await database.seedRows({
            uid,
            count: LIMIT - 1,
            prefix: 'today-',
            at: START_OF_TODAY,
          })
          await harness.send('telegram', { id: '2', text: 'Not stored: today is full' })
          expect(await countRows(uid)).toBe(2 * LIMIT)
        })
      }
    )
  })
})
