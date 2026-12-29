import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import {
  type ThreadKey,
  insertThreadParticipation,
  markThreadShared,
  readThreadState,
} from '../src/services/communicationChannelThreadParticipation.js'
import { type FakeSlackWebApi, startFakeSlackWebApi } from './helpers/fakeSlackWebApi.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  BOT_A,
  BOT_B,
  CHANNEL,
  PERSON,
  type SlackApp,
  nextTs,
  seedSlackApp,
  slackMessage,
  verifySlackEvent,
} from './helpers/slackVerifyHarness.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// C6 S2 (X1, X2): thread participation states on real PostgreSQL, through the
// store and through the reader's verify route, for two Slack apps A and B in
// one channel. After each step: the rows read back and the answered state.

const routeTestState = vi.hoisted(() => ({ databasePool: null as unknown }))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = routeTestState.databasePool
        if (!target || typeof target !== 'object') {
          throw new Error('realpg_test_database_pool_not_bound')
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }
  )
  return {
    ...actual,
    pool: testPool,
    corePool: testPool,
    rateLimitPool: testPool,
    withTransaction: <T>(work: (db: DbClient) => Promise<T>) =>
      actual.withTransaction(work, testPool as unknown as Pool),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

type Row = { ref: string; shared: boolean }

describeRealPostgres('Slack thread participation states (S2)', () => {
  let adminPool: Pool
  let pool: Pool
  let fake: FakeSlackWebApi
  let previousSlackApiRoot: string
  const database = `thread_participation_${randomBytes(6).toString('hex')}`

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    fake = await startFakeSlackWebApi()
    previousSlackApiRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = fake.baseUrl
  })

  afterAll(async () => {
    config.workflowApprovalSlackApiRoot = previousSlackApiRoot
    await fake?.close()
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  async function rows(threadRootId: string, conversationId = CHANNEL): Promise<Row[]> {
    const result = await pool.query<Row>(
      `SELECT communication_channel_ref AS ref, shared_since IS NOT NULL AS shared
         FROM communication_channel_thread_participation
        WHERE conversation_id = $1 AND thread_root_id = $2
        ORDER BY communication_channel_ref`,
      [conversationId, threadRootId]
    )
    return result.rows
  }

  describe('store', () => {
    const refA = 'channels/store-a'
    const refB = 'channels/store-b'
    const key = (ref: string, threadRootId: string): ThreadKey => ({
      communicationChannelRef: ref,
      conversationId: CHANNEL,
      threadRootId,
    })

    it('none, then sole after the insert; a second insert keeps one row (R47)', async () => {
      const root = nextTs()
      expect(await readThreadState(pool, key(refA, root))).toBe('none')
      expect(await rows(root)).toEqual([])
      await insertThreadParticipation(pool, key(refA, root), { shared: false })
      await insertThreadParticipation(pool, key(refA, root), { shared: false })
      expect(await rows(root)).toEqual([{ ref: refA, shared: false }])
      expect(await readThreadState(pool, key(refA, root))).toBe('sole')
    })

    it('another channel row makes it shared for both; no row stays none (R19, R47, R50)', async () => {
      const root = nextTs()
      await insertThreadParticipation(pool, key(refB, root), { shared: false })
      expect(await readThreadState(pool, key(refB, root))).toBe('sole')
      await insertThreadParticipation(pool, key(refA, root), { shared: false })
      expect(await rows(root)).toEqual([
        { ref: refA, shared: false },
        { ref: refB, shared: false },
      ])
      expect(await readThreadState(pool, key(refA, root))).toBe('shared')
      expect(await readThreadState(pool, key(refB, root))).toBe('shared')
      expect(await readThreadState(pool, key('channels/store-c', root))).toBe('none')
    })

    it('shared_since makes it shared and is never cleared (R15, R54)', async () => {
      const root = nextTs()
      await insertThreadParticipation(pool, key(refA, root), { shared: false })
      await markThreadShared(pool, key(refA, root))
      expect(await rows(root)).toEqual([{ ref: refA, shared: true }])
      expect(await readThreadState(pool, key(refA, root))).toBe('shared')
      await insertThreadParticipation(pool, key(refA, root), { shared: false })
      await markThreadShared(pool, key(refA, root))
      expect(await rows(root)).toEqual([{ ref: refA, shared: true }])
      expect(await readThreadState(pool, key(refA, root))).toBe('shared')
    })

    it('marking shared without a row writes nothing', async () => {
      const root = nextTs()
      await markThreadShared(pool, key(refA, root))
      expect(await rows(root)).toEqual([])
      expect(await readThreadState(pool, key(refA, root))).toBe('none')
    })

    it('another conversation with the same root is another thread', async () => {
      const root = nextTs()
      await insertThreadParticipation(pool, key(refB, root), { shared: false })
      const other: ThreadKey = {
        communicationChannelRef: refA,
        conversationId: 'C0CHANNEL02',
        threadRootId: root,
      }
      await insertThreadParticipation(pool, other, { shared: false })
      expect(await readThreadState(pool, other)).toBe('sole')
      expect(await rows(root, 'C0CHANNEL02')).toEqual([{ ref: refA, shared: false }])
    })

    // The deployed control-api connects as control_api_runtime
    // (deploy/scripts/provision-control-api-runtime-roles.sh), so the store
    // must work under that role, and no runtime role may delete a row.
    async function asRole<T>(
      role: string,
      work: (db: Pick<DbClient, 'query'>) => Promise<T>
    ): Promise<T | { refused: string }> {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`SET LOCAL ROLE ${role}`)
        return await work(client as unknown as Pick<DbClient, 'query'>).catch(
          (error: { code?: unknown }) => {
            if (typeof error.code !== 'string') throw error
            return { refused: error.code }
          }
        )
      } finally {
        try {
          await client.query('ROLLBACK')
        } finally {
          client.release()
        }
      }
    }

    it('control_api_runtime inserts, reads and marks shared, and cannot delete', async () => {
      const root = nextTs()
      const states = await asRole('control_api_runtime', async db => {
        await insertThreadParticipation(db, key(refA, root), { shared: false })
        const before = await readThreadState(db, key(refA, root))
        await markThreadShared(db, key(refA, root))
        const after = await readThreadState(db, key(refA, root))
        return { before, after }
      })
      expect(states).toEqual({ before: 'sole', after: 'shared' })
      await insertThreadParticipation(pool, key(refA, root), { shared: false })
      const deleted = await asRole('control_api_runtime', db =>
        db.query(
          'DELETE FROM communication_channel_thread_participation WHERE thread_root_id = $1',
          [root]
        )
      )
      expect(deleted).toEqual({ refused: '42501' })
      expect(await rows(root)).toEqual([{ ref: refA, shared: false }])
    })

    it.each(['workflow_recipes_runtime', 'trace_maintenance_runtime'])(
      '%s cannot read the table',
      async role => {
        const read = await asRole(role, db => readThreadState(db, key(refA, nextTs())))
        expect(read).toEqual({ refused: '42501' })
        // Liveness: the same read as the control-api role answers.
        expect(
          await asRole('control_api_runtime', db => readThreadState(db, key(refA, nextTs())))
        ).toBe('none')
      }
    )
  })

  describe('verify route sequences', () => {
    let gateway: MockGateway
    let app: ReturnType<typeof createApp>
    let appA: SlackApp
    let appB: SlackApp

    beforeEach(async () => {
      fake.reset()
      gateway = new MockGateway('channels')
      app = createApp(gateway as never)
      appA = await seedSlackApp(gateway, fake, 'slack-a', BOT_A)
      appB = await seedSlackApp(gateway, fake, 'slack-b', BOT_B)
      fake.user(appA.token, BOT_B, { kind: 'user', isBot: true })
      fake.user(appB.token, BOT_A, { kind: 'user', isBot: true })
      fake.user(appA.token, PERSON, { kind: 'user', isBot: false })
      fake.user(appB.token, PERSON, { kind: 'user', isBot: false })
    })

    async function stateOf(slackApp: SlackApp, payload: unknown, opensThread: boolean) {
      const response = await verifySlackEvent(app, slackApp, payload, { opensThread })
      expect(response.status).toBe(200)
      expect(response.body.botUserId).toBe(slackApp.botUserId)
      return response.body.threadState as string
    }

    function reply(root: string, text: string, parentUserId?: string) {
      return slackMessage({ ts: nextTs(), threadTs: root, text, parentUserId })
    }

    it('R12: a reply in a thread A was never addressed in is none, no row', async () => {
      const root = nextTs()
      expect(await stateOf(appA, reply(root, 'any news?', PERSON), true)).toBe('none')
      expect(await rows(root)).toEqual([])
    })

    it('R13, R47: a top-level mention of A opens it; an unmentioned reply is sole', async () => {
      const root = nextTs()
      const opening = slackMessage({ ts: root, text: `<@${BOT_A}> summarize this` })
      expect(await stateOf(appA, opening, true)).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(await stateOf(appA, reply(root, 'and the totals?', PERSON), true)).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    it('R15, R17, R18, R54: naming B in a sole thread shares it, and it stays shared', async () => {
      const root = nextTs()
      await stateOf(appA, slackMessage({ ts: root, text: `<@${BOT_A}> start` }), true)
      expect(await stateOf(appA, reply(root, `<@${BOT_B}> your turn`, PERSON), true)).toBe('shared')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      // R17: an unmentioned reply: shared for A, none for B (B has no row).
      const unmentioned = reply(root, 'thanks', PERSON)
      expect(await stateOf(appA, unmentioned, true)).toBe('shared')
      expect(await stateOf(appB, unmentioned, true)).toBe('none')
      // R18: a mention of A in the shared thread.
      expect(await stateOf(appA, reply(root, `<@${BOT_A}> again`, PERSON), true)).toBe('shared')
      // R54: anything else.
      expect(await stateOf(appA, reply(root, `<@${PERSON}> fyi`, PERSON), true)).toBe('shared')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
    })

    it('R19: the first mention of A where B already has a row is shared from the start', async () => {
      const root = nextTs()
      expect(await stateOf(appB, slackMessage({ ts: root, text: `<@${BOT_B}> open` }), true)).toBe(
        'sole'
      )
      expect(await stateOf(appA, reply(root, `<@${BOT_A}> join in`, PERSON), true)).toBe('shared')
      expect(await rows(root)).toEqual([
        { ref: appA.ref, shared: false },
        { ref: appB.ref, shared: false },
      ])
    })

    it('R20, R76: rows outlive a removed channel and a recreated one reads them', async () => {
      const root = nextTs()
      await stateOf(appB, slackMessage({ ts: root, text: `<@${BOT_B}> open` }), true)
      await stateOf(appA, reply(root, `<@${BOT_A}> join in`, PERSON), true)
      await gateway.deleteResource('communicationchannels', 'slack-b', 'channels')
      expect(await stateOf(appA, reply(root, 'still there?', PERSON), true)).toBe('shared')
      expect(await rows(root)).toHaveLength(2)
      // R76: the same namespace and name again reads the old rows.
      const recreated = await seedSlackApp(gateway, fake, 'slack-b', BOT_B)
      expect(await stateOf(recreated, reply(root, 'back again', PERSON), true)).toBe('shared')
      expect(await rows(root)).toHaveLength(2)
    })

    it('R21, R48: a first reply under a top-level post by A writes A row in the same call', async () => {
      const root = nextTs()
      expect(await stateOf(appA, reply(root, 'what does this mean?', BOT_A), true)).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    it('R48: the same with B row already there is shared', async () => {
      const root = nextTs()
      await stateOf(appB, slackMessage({ ts: root, text: `<@${BOT_B}> open` }), true)
      expect(await stateOf(appA, reply(root, 'what does this mean?', BOT_A), true)).toBe('shared')
    })

    it('R21b, R49: a first reply under a post by A naming only B writes and shares at once', async () => {
      const root = nextTs()
      expect(await stateOf(appA, reply(root, `<@${BOT_B}> can you check?`, BOT_A), true)).toBe(
        'shared'
      )
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(fake.usersInfoCalls(BOT_B)).toHaveLength(1)
    })

    it('R22: a reply under a post by A read through root.user is as R21', async () => {
      const root = nextTs()
      const payload = slackMessage({
        ts: nextTs(),
        threadTs: root,
        text: 'is this the weekly result?',
        rootUser: BOT_A,
      })
      expect(await stateOf(appA, payload, true)).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    it('R23: an older thread is none until one mention, then sole', async () => {
      const root = nextTs()
      expect(await stateOf(appA, reply(root, 'older chat', PERSON), true)).toBe('none')
      expect(await rows(root)).toEqual([])
      expect(await stateOf(appA, reply(root, `<@${BOT_A}> help`, PERSON), true)).toBe('sole')
      expect(await stateOf(appA, reply(root, 'more detail', PERSON), true)).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    it('R50: a top-level mention of A and B is shared for both at rest', async () => {
      const root = nextTs()
      const both = slackMessage({ ts: root, text: `<@${BOT_A}> <@${BOT_B}> compare notes` })
      expect(await stateOf(appA, both, true)).toBe('shared')
      expect(await stateOf(appB, both, true)).toBe('shared')
      expect(await rows(root)).toEqual([
        { ref: appA.ref, shared: true },
        { ref: appB.ref, shared: false },
      ])
      expect(await stateOf(appA, reply(root, 'ok', PERSON), true)).toBe('shared')
      expect(await stateOf(appB, reply(root, 'ok', PERSON), true)).toBe('shared')
    })

    it('R88, R89: a bot addressed before A followed the thread does not share it; A follows alone', async () => {
      const root = nextTs()
      // B (or a bot of another installation) was addressed before A followed the
      // thread and has no row; nobody names it again.
      expect(await stateOf(appA, reply(root, 'any update here?', BOT_A), true)).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(fake.usersInfoCalls()).toHaveLength(0)
    })

    it('R89 (E1): <@C> summarize, <@A> you too, thanks is none -> sole -> sole with C a bot without a channel here', async () => {
      const root = nextTs()
      // C is a bot of another installation; it has no channel here.
      const botC = 'U0BOTC00003'
      fake.user(appA.token, botC, { kind: 'user', isBot: true })
      expect(
        await stateOf(appA, slackMessage({ ts: root, text: `<@${botC}> summarize` }), true)
      ).toBe('none')
      expect(await rows(root)).toEqual([])
      expect(await stateOf(appA, reply(root, `<@${BOT_A}> you too`, PERSON), true)).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(await stateOf(appA, reply(root, 'thanks', PERSON), true)).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(fake.usersInfoCalls()).toHaveLength(0)
    })

    it('R99: a credential change to another app token keeps A rows (key is the channel ref)', async () => {
      const root = nextTs()
      await stateOf(appA, slackMessage({ ts: root, text: `<@${BOT_A}> open` }), true)
      const rotatedToken = `xoxb-fixture-rotated-${randomBytes(4).toString('hex')}`
      gateway.seedSecret('slack-a-credentials', 'channels', {
        data: {
          'slack-bot-token': Buffer.from(rotatedToken).toString('base64'),
          'slack-signing-secret': Buffer.from(appA.signingSecret).toString('base64'),
        },
      })
      fake.botIdentity(rotatedToken, 'T0FIXTURE1', 'U0BOTC00003')
      const rotated: SlackApp = { ...appA, token: rotatedToken, botUserId: 'U0BOTC00003' }
      expect(await stateOf(rotated, reply(root, 'next question', PERSON), true)).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })
  })
})
