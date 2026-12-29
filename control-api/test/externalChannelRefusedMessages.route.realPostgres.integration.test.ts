import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import { initDb } from '../src/db.js'
import { rootLogger } from '../src/observability/logger.js'
import { excludeMember } from '../src/services/externalChannelExclusionService.js'
import type { ExternalChannelExclusionScope } from '../src/services/externalChannelExclusions.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import {
  INSERT_REFUSED_MESSAGE,
  type RefusedMessagesDatabase,
  openRefusedMessagesDatabase,
} from './helpers/refusedMessagesDatabase.js'
import {
  ACCESS_DENIED,
  type Access,
  type Answer,
  CHANNEL,
  HOST,
  MEDIA,
  type Medium,
  NAMESPACE,
  NOT_LINKED,
  OTHER_HOST,
  type RefusedMessagesHarness,
  SENDERS,
  refusal,
  refusedMessagesHarness,
} from './helpers/refusedMessagesHarness.js'
import { TEAMS_FIXTURE } from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

vi.mock('../src/db.js', async importOriginal =>
  (await import('./helpers/refusedMessagesDatabase.js')).onRefusedMessagesDatabase(
    await importOriginal()
  )
)

// The body mcp-host sends for one Slack message of channel-reader. Its test
// routes.authorizeMessageCopy.test.ts compares it with the one the real code sends.
const FIXTURE_NAME = 'refusedMessageResolveBody.json'
const FIXTURE_TEXT = readFileSync(new URL(`./fixtures/${FIXTURE_NAME}`, import.meta.url), 'utf8')
const RESOLVE_BODY = JSON.parse(FIXTURE_TEXT) as {
  providerIdentity: {
    medium: 'slack'
    providerUserId: string
    providerWorkspaceId: string
    providerChannelId: string
    providerTarget: { hostRef: string; communicationChannelName: string }
  }
  message: { id: string; text: string }
}

const EMAIL = 'sender@example.test'
const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL

it('uses the same resolve body as mcp-host', () => {
  const copy = new URL(`../../mcp-host/src/__tests__/fixtures/${FIXTURE_NAME}`, import.meta.url)
  expect(readFileSync(copy, 'utf8')).toBe(FIXTURE_TEXT)
})

describe.skipIf(!adminUrl)('refused messages in the resolve route (real PostgreSQL)', () => {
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

  /** The parts of a stored row that a test compares. */
  async function stored(): Promise<Array<Record<string, unknown>>> {
    return (await database.rows()).map(({ refused_at: _refusedAt, ...row }) => row)
  }

  function expectedRow(uid: string, medium: Medium, id: string, text: string, reason: string) {
    return {
      channel_uid: uid,
      medium,
      conversation_id: SENDERS[medium].conversation,
      message_id: id,
      provider_scope_id: SENDERS[medium].scope,
      provider_account_id: SENDERS[medium].account,
      reason,
      message_text: text,
    }
  }

  describe('stores each refused message', () => {
    it('from the body that mcp-host sends for a message of channel-reader', async () => {
      const { providerIdentity, message } = RESOLVE_BODY
      const { communicationChannelName, hostRef } = providerIdentity.providerTarget
      const uid = harness.setChannel({ name: communicationChannelName, hostRef })

      expect(await harness.resolveBody(RESOLVE_BODY, [hostRef])).toEqual(NOT_LINKED)

      expect(await stored()).toEqual([
        {
          channel_uid: uid,
          medium: 'slack',
          conversation_id: providerIdentity.providerChannelId,
          message_id: message.id,
          provider_scope_id: providerIdentity.providerWorkspaceId,
          provider_account_id: providerIdentity.providerUserId,
          reason: 'medium_account_not_found',
          message_text: message.text,
        },
      ])
    })

    type ProviderRefusal = { name: string; medium: Medium; answer: Answer; reason: string } & {
      prepare?: () => void
      conversation?: string
    }
    const providerRefusals: ProviderRefusal[] = [
      ...MEDIA.map(medium => ({
        name: `${medium}: a sender without a link, in a private chat`,
        medium,
        answer: NOT_LINKED,
        reason: 'medium_account_not_found',
      })),
      {
        name: 'slack: the token cannot read emails',
        medium: 'slack',
        answer: refusal(403, 'lookup_permission_missing'),
        reason: 'lookup_permission_missing',
        prepare: () => {
          harness.slack.scopes = 'users:read'
        },
      },
      {
        name: 'slack: the email lookup fails',
        medium: 'slack',
        answer: refusal(502, 'email_lookup_failed'),
        reason: 'email_lookup_failed',
        prepare: () => {
          harness.slack.usersInfoStatus = 500
        },
      },
    ]
    it.each(providerRefusals)('$name', async ({ medium, answer, reason, prepare }) => {
      const uid = harness.setChannel()
      prepare?.()

      await expect(harness.send(medium, { id: 'm-1', text: 'Hello there' })).resolves.toEqual(
        answer
      )
      expect(await stored()).toEqual([expectedRow(uid, medium, 'm-1', 'Hello there', reason)])
    })

    it('telegram: a linked person in a group the channel does not have', async () => {
      const uid = harness.setChannel()
      await harness.link('telegram', await harness.addUser({ agent: HOST }))

      await expect(
        harness.send('telegram', { id: '41', text: 'Hello group' }, { conversation: '-100999' })
      ).resolves.toEqual(refusal(403, 'communication_channel_not_allowed'))
      expect(await stored()).toEqual([
        {
          ...expectedRow(uid, 'telegram', '41', 'Hello group', 'communication_channel_not_allowed'),
          conversation_id: '-100999',
        },
      ])
    })

    it('teams: a sender without a directory user id keeps the ids of the request', async () => {
      const uid = harness.setChannel()
      const { providerDirectoryUserId, ...identity } = harness.identity('teams')
      expect(providerDirectoryUserId).toBe(TEAMS_FIXTURE.objectUserId)

      await expect(
        harness.resolveBody({
          providerIdentity: identity,
          message: { id: 'm-guest', text: 'Hello from outside' },
        })
      ).resolves.toEqual(NOT_LINKED)
      expect(await stored()).toEqual([
        {
          ...expectedRow(uid, 'teams', 'm-guest', 'Hello from outside', 'medium_account_not_found'),
          provider_account_id: SENDERS.teams.id,
        },
      ])
    })

    it.each(['slack', 'telegram'] as const)(
      '%s: spaces around the ids, which the length check does not count, are not stored',
      async medium => {
        const uid = harness.setChannel()
        const identity = harness.identity(medium)
        const spaces = ' '.repeat(1_000)

        await expect(
          harness.resolveBody({
            providerIdentity: {
              ...identity,
              providerUserId: `${spaces}${SENDERS[medium].id}${spaces}`,
              providerChannelId: `${spaces}${SENDERS[medium].conversation}${spaces}`,
            },
            message: { id: '1', text: 'Hello' },
          })
        ).resolves.toEqual(NOT_LINKED)
        expect(await stored()).toEqual([
          expectedRow(uid, medium, '1', 'Hello', 'medium_account_not_found'),
        ])
      }
    )

    const accessCases: Array<{
      name: string
      agent: boolean
      access: Access
      reason: string
    }> = [
      {
        name: 'without the agent, on an open channel',
        agent: false,
        access: { mode: 'workspace' },
        reason: 'agent_missing',
      },
      {
        name: 'without the agent, and not on the list either',
        agent: false,
        access: { users: [] },
        reason: 'agent_missing',
      },
      {
        name: 'with the agent and not on the list',
        agent: true,
        access: { users: [] },
        reason: 'channel_missing',
      },
    ]
    describe.each(MEDIA)('%s: a linked person', medium => {
      it.each(accessCases)('$name', async ({ agent, access, reason }) => {
        const uid = harness.setChannel({ access })
        await harness.link(medium, await harness.addUser(agent ? { agent: HOST } : {}))

        await expect(harness.send(medium, { id: 'm-1', text: 'Hello' })).resolves.toEqual(
          ACCESS_DENIED
        )
        expect(await stored()).toEqual([expectedRow(uid, medium, 'm-1', 'Hello', reason)])
      })
    })
    describe.each(['slack', 'teams'] as const)('%s: a person matched by email', medium => {
      it.each(accessCases)('$name, at the first lookup and remembered', async scenario => {
        const uid = harness.setChannel({ access: scenario.access })
        harness.emails[medium] = EMAIL
        await harness.addUser({ email: EMAIL, ...(scenario.agent ? { agent: HOST } : {}) })

        for (const id of ['m-1', 'm-2']) {
          await expect(harness.send(medium, { id, text: 'Hello' })).resolves.toEqual(ACCESS_DENIED)
        }
        const remembered = await database.pool.query(
          'SELECT attempt_count, outcome FROM external_channel_unmatched_senders'
        )
        // attempt_count counts lookups: the second message was answered from the first one's row.
        expect(remembered.rows).toEqual([{ attempt_count: 1, outcome: 'match_denied' }])
        expect(await stored()).toEqual([
          expectedRow(uid, medium, 'm-1', 'Hello', scenario.reason),
          expectedRow(uid, medium, 'm-2', 'Hello', scenario.reason),
        ])
      })
    })

    describe('an excluded person', () => {
      const exclude = async (userId: string, scope: ExternalChannelExclusionScope) =>
        expect(await excludeMember({ userId, scope, createdBy: 'operator-1' })).toMatchObject({
          kind: 'excluded',
        })

      it.each(MEDIA)('%s: whose link the exclusion ended', async medium => {
        const uid = harness.setChannel({ access: { mode: 'workspace' } })
        const userId = await harness.addUser({ agent: HOST })
        await harness.link(medium, userId)
        await exclude(userId, { kind: 'all_channels' })

        await expect(harness.send(medium, { id: 'm-1', text: 'Hello' })).resolves.toEqual(
          ACCESS_DENIED
        )
        expect(await stored()).toEqual([expectedRow(uid, medium, 'm-1', 'Hello', 'excluded')])
      })

      it.each(['slack', 'teams'] as const)(
        '%s: matched by email, at the first lookup and remembered',
        async medium => {
          const uid = harness.setChannel({ access: { mode: 'workspace' } })
          harness.emails[medium] = EMAIL
          await exclude(await harness.addUser({ email: EMAIL, agent: HOST }), {
            kind: 'all_channels',
          })

          for (const id of ['m-1', 'm-2']) {
            await expect(harness.send(medium, { id, text: 'Hello' })).resolves.toEqual(
              ACCESS_DENIED
            )
          }
          expect(await stored()).toEqual([
            expectedRow(uid, medium, 'm-1', 'Hello', 'excluded'),
            expectedRow(uid, medium, 'm-2', 'Hello', 'excluded'),
          ])
        }
      )

      it('an exclusion of another provider changes nothing', async () => {
        const uid = harness.setChannel({ access: { mode: 'workspace' } })
        const userId = await harness.addUser()
        await harness.link('slack', userId)
        await exclude(userId, { kind: 'telegram' })

        await expect(harness.send('slack', { id: 'm-1', text: 'Hello' })).resolves.toEqual(
          ACCESS_DENIED
        )
        expect(await stored()).toEqual([expectedRow(uid, 'slack', 'm-1', 'Hello', 'agent_missing')])
      })
    })

    it('with a password in the text, which no log shows', async () => {
      harness.setChannel()
      const text = 'My sign-in code is fixture-7391-placeholder, please reset it'
      const output = capturePinoOutput()
      try {
        for (const medium of MEDIA) {
          await expect(harness.send(medium, { id: 'm-1', text })).resolves.toEqual(NOT_LINKED)
        }
        rootLogger.info('capture witness')
      } finally {
        output.restore()
      }
      expect(output.lines.join('')).toContain('capture witness')
      expect(output.lines.join('')).not.toContain('fixture-7391')
      expect((await database.rows()).map(row => row.message_text)).toEqual([text, text, text])
    })
  })

  describe('stores nothing when no message was refused', () => {
    /** The last request of each test: it proves that the same setup stores a refusal. */
    async function expectOnlyThisRowIsStored(): Promise<void> {
      harness.setChannel({ name: 'channel-witness' })
      await expect(
        harness.send(
          'telegram',
          { id: 'witness', text: 'Stored' },
          { channel: 'channel-witness', sender: '700999' }
        )
      ).resolves.toEqual(NOT_LINKED)
      expect((await database.rows()).map(row => row.message_id)).toEqual(['witness'])
    }

    it('a refusal without a copy: no read of the owner and no row', async () => {
      harness.setChannel()
      const body = { providerIdentity: harness.identity('telegram') }

      await expect(harness.resolveBody(body)).resolves.toEqual(NOT_LINKED)
      expect(harness.reads).toEqual([])

      await expectOnlyThisRowIsStored()
      expect(harness.reads).toEqual(['channel-witness'])
    })

    it.each(MEDIA)(
      '%s: an accepted sender, with the reads of a request without a copy',
      async m => {
        harness.setChannel()
        const user = await harness.addUser({ agent: HOST })
        await harness.link(m, user)
        const accepted = { status: 200, text: JSON.stringify({ userId: user }) }
        // The first message of a linked sender projects its account row.
        await expect(
          harness.resolveBody({ providerIdentity: harness.identity(m) })
        ).resolves.toEqual(accepted)
        harness.reads.length = 0
        await harness.resolveBody({ providerIdentity: harness.identity(m) })
        const withoutCopy = [...harness.reads]
        harness.reads.length = 0

        await expect(harness.send(m, { id: 'm-1', text: 'Hello' })).resolves.toEqual(accepted)
        expect(harness.reads).toEqual(withoutCopy)
        expect(withoutCopy.length).toBeGreaterThan(0)

        await expectOnlyThisRowIsStored()
      }
    )

    it.each([
      ['null', null],
      ['a string', 'Hello'],
      ['a list', ['m-1', 'Hello']],
      ['no id', { text: 'Hello' }],
      ['no text', { id: 'm-1' }],
      ['an empty id', { id: '', text: 'Hello' }],
      ['an id of 257 units', { id: 'm'.repeat(257), text: 'Hello' }],
      ['a number as the id', { id: 1, text: 'Hello' }],
      ['a text of 301 units', { id: 'm-1', text: 'a'.repeat(301) }],
    ])('a copy that is not one: %s', async (_name, message) => {
      harness.setChannel()
      await expect(
        harness.resolveBody({ providerIdentity: harness.identity('slack'), message })
      ).resolves.toEqual(refusal(400, 'invalid_message'))

      await expectOnlyThisRowIsStored()
    })

    it.each(MEDIA)('%s: a channel that is gone or belongs to another Host', async medium => {
      await expect(harness.send(medium, { id: 'm-1', text: 'Hello' })).resolves.toMatchObject({
        status: medium === 'telegram' ? 404 : 403,
      })
      harness.setChannel({ hostRef: OTHER_HOST })
      await expect(harness.send(medium, { id: 'm-2', text: 'Hello' })).resolves.toMatchObject({
        status: medium === 'telegram' ? 404 : 403,
      })
      expect(harness.reads).toContain(CHANNEL)

      await expectOnlyThisRowIsStored()
    })

    it('a Host that is not of the caller, a target without a channel, another medium', async () => {
      harness.setChannel()
      const message = { id: 'm-1', text: 'Hello' }
      const identity = harness.identity('telegram')
      await expect(
        harness.resolveBody({ providerIdentity: identity, message }, [OTHER_HOST])
      ).resolves.toEqual(ACCESS_DENIED)
      await expect(
        harness.resolveBody({
          providerIdentity: {
            ...identity,
            providerTarget: { hostRef: HOST, communicationChannelNamespace: NAMESPACE },
          },
          message,
        })
      ).resolves.toEqual(NOT_LINKED)
      await expect(
        harness.resolveBody({ providerIdentity: { ...identity, medium: 'email' }, message })
      ).resolves.toMatchObject({ status: 500 })

      await expectOnlyThisRowIsStored()
    })
  })

  describe('answers as today when the message cannot be stored', () => {
    const message = { id: 'private-id-771', text: 'The text of the sender' }

    async function warningsOf(send: () => Promise<Answer>) {
      const output = capturePinoOutput()
      try {
        await expect(send()).resolves.toEqual(NOT_LINKED)
      } finally {
        output.restore()
      }
      const text = output.lines.join('')
      for (const hidden of [message.id, message.text, SENDERS.telegram.id]) {
        expect(text).not.toContain(hidden)
      }
      return output
        .records()
        .filter(record => record.event === 'external_channel_refused_message_not_stored')
    }

    it('after a failed read of the owner', async () => {
      harness.setChannel()
      let failed = 0
      harness.onNextRead(() => {
        failed += 1
        throw Object.assign(new Error(`apiserver refused ${message.text}`), { statusCode: 500 })
      })

      const warnings = await warningsOf(() => harness.send('telegram', message))

      expect(failed).toBe(1)
      expect(warnings).toEqual([
        expect.objectContaining({
          level: expect.anything(),
          communicationChannelRef: `${NAMESPACE}/${CHANNEL}`,
          medium: 'telegram',
          reason: 'medium_account_not_found',
        }),
      ])
      expect(await stored()).toEqual([])
    })

    it('after a read of the owner that does not end', async () => {
      harness.setChannel()
      let aborted = 0
      harness.onNextRead(async signal => {
        if (!signal) throw new Error('fixture: the read has no time limit')
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()))
        aborted += 1
        signal.throwIfAborted()
      })

      const warnings = await warningsOf(() => harness.send('telegram', message))

      expect(aborted).toBe(1)
      expect(warnings).toEqual([expect.objectContaining({ errorClass: 'TimeoutError' })])
      expect(await stored()).toEqual([])
    })

    it('after a failed insert', async () => {
      harness.setChannel()
      let failed = 0
      database.on('before', INSERT_REFUSED_MESSAGE, () => {
        failed += 1
        throw Object.assign(new Error(`Failing row contains (${message.text})`), { code: '53100' })
      })

      const warnings = await warningsOf(() => harness.send('telegram', message))

      expect(failed).toBe(1)
      expect(warnings).toEqual([expect.objectContaining({ errorClass: '53100' })])
      expect(await stored()).toEqual([])
    })

    it.each(MEDIA)('%s: the answer comes after the row', async medium => {
      harness.setChannel()
      let release = () => {}
      const reached = new Promise<void>(inserted => {
        database.on('after', INSERT_REFUSED_MESSAGE, () => {
          inserted()
          return new Promise<void>(resolve => {
            release = resolve
          })
        })
      })
      let answered = false
      const answer = harness.send(medium, message).then(result => {
        answered = true
        return result
      })

      await reached
      expect(await database.rows()).toHaveLength(1)
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(answered).toBe(false)
      release()
      await expect(answer).resolves.toEqual(NOT_LINKED)
    })

    it('known gap: while the table is locked, the answer waits', async () => {
      harness.setChannel()
      const locker = await database.pool.connect()
      let answered = false
      try {
        await locker.query('BEGIN')
        await locker.query('LOCK TABLE external_channel_refused_messages IN ACCESS EXCLUSIVE MODE')
        const answer = harness.send('telegram', message).then(result => {
          answered = true
          return result
        })
        await vi.waitFor(async () => {
          const waiting = await database.pool.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND query LIKE '%INSERT INTO external_channel_refused_messages%'
                AND pid <> pg_backend_pid()`
          )
          expect(waiting.rowCount).toBe(1)
        })
        expect(answered).toBe(false)
        await locker.query('COMMIT')
        await expect(answer).resolves.toEqual(NOT_LINKED)
      } finally {
        locker.release(true)
      }
      expect(await database.rows()).toHaveLength(1)
    })
  })
})
