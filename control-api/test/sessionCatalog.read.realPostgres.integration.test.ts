import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import fc from 'fast-check'
import { randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import request from 'supertest'
import {
  MAX_HIDE_ITEMS,
  type SessionCatalogItemV1,
  parseHideBatchResponse,
  parseSessionCatalogPage,
} from '@clerum/session-catalog-contract'
import { config } from '../src/config.js'
import { initDb } from '../src/db.js'
import type { Logger } from '../src/observability/logger.js'
import { sessionCatalogTitleUnreadableTotal } from '../src/observability/metrics.js'
import { createExternalSessionCatalogRouter } from '../src/routes/external/sessionCatalog.routes.js'
import {
  MAX_HIDDEN_SESSIONS_PER_USER,
  hideSessionCatalogItems,
  listSessionCatalogPage,
} from '../src/services/sessionCatalog/readService.js'
import { signExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import { expectContractFile } from './helpers/contractFixture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { grantUserAgent, readAll, readPage, revokeUserAgent } from './helpers/sessionCatalogRead.js'
import {
  SessionCatalogDatabase,
  TEST_TITLE_KEY,
  databaseUrl,
  dbId,
  deleteEvent,
  hostToken,
  postBatch,
  quoteIdent,
  session,
  upsertEvent,
} from './helpers/sessionCatalogRealPostgres.js'
import { pausingPool } from './helpers/sessionCatalogRebuildHarness.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// The session-token authority is the HTTP boundary of these routes; the
// catalog itself runs on the real database.
const authority = vi.hoisted(() => ({ validateLegacyUserSession: vi.fn() }))
vi.mock('../src/services/auth/userSessionService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/auth/userSessionService.js')>()),
  validateLegacyUserSession: authority.validateLegacyUserSession,
}))
// The per-user limiter's Postgres counter runs on its own pool, outside this
// suite's database. It answers "allowed" here, or "backend unavailable" when a
// test needs the limiter's own in-process counter to count for real.
const limiterBackend = vi.hoisted(() => ({ available: true }))
vi.mock('../src/services/rateLimiterService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/rateLimiterService.js')>()),
  checkAndIncrement: vi.fn(async () => ({
    allowed: limiterBackend.available,
    remaining: 99,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    count: 1,
    backendAvailable: limiterBackend.available,
  })),
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
/** What the external-rest-api relay test replays: the catalog limiter's real 429. */
const RATE_LIMITED_CONTRACT_FILE = fileURLToPath(
  new URL('./fixtures/session-catalog/control-api.rate-limited.json', import.meta.url)
)
const RETRY_AFTER_SENTINEL = 'FIXTURE_RETRY_AFTER'
/** What the external-rest-api relay test replays: the DELETE's real 409 at the hidden cap. */
const HIDDEN_LIMIT_CONTRACT_FILE = fileURLToPath(
  new URL('./fixtures/session-catalog/control-api.hidden-limit.json', import.meta.url)
)
const describeRealPostgres = adminUrl ? describe : describe.skip

function newHostRef(): string {
  return `host-${randomBytes(5).toString('hex')}`
}

describeRealPostgres('session catalog read and hide (C7/C8) on real PostgreSQL', () => {
  const database = `session_catalog_rd_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined
  let runtimePool: Pool | undefined
  let db!: SessionCatalogDatabase

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => pool!.connect() })
    runtimePool = new Pool({
      connectionString: databaseUrl(adminUrl, database),
      options: '-c role=control_api_runtime',
    })
    db = new SessionCatalogDatabase(pool, runtimePool)
  }, 60_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(runtimePool)
      await endPoolAndWaitForClients(pool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  // Rows only enter the catalog through the real ingest, as a Host writes them.
  async function ingest(hostRef: string, events: unknown[], epoch = `${dbId()}.1`) {
    const res = await postBatch(db.app(), { hostEpoch: epoch, events }, hostToken(hostRef))
    expect(res.status).toBe(200)
    return epoch
  }

  async function seedTeam(userId: string, status: 'active' | 'deleted' = 'active') {
    const teamId = randomUUID()
    await db.admin.query(`INSERT INTO teams (id, name) VALUES ($1, 'team')`, [teamId])
    await db.admin.query(
      `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, 'member', $3)`,
      [teamId, userId, status]
    )
    return teamId
  }

  // The users CHECK only admits a retired row with its retirement operation.
  async function retireUser(userId: string) {
    const admin = await db.admin.query<{ id: string }>(
      `INSERT INTO control_admin_users (username, password_hash)
       VALUES ($1, 'fixture-hash') RETURNING id::text AS id`,
      [`fixture-admin-${randomBytes(4).toString('hex')}`]
    )
    const operation = await db.admin.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_control_admin_id, target_user_id,
         idempotency_key_hash, request_fingerprint, reason, request_id)
       VALUES ('control_admin', $1::uuid, $2::uuid, repeat('a', 64), repeat('b', 64),
               'session catalog fixture', 'session-catalog-fixture')
       RETURNING id::text AS id`,
      [admin.rows[0]!.id, userId]
    )
    await db.admin.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = NOW(),
              retirement_reason = 'session catalog fixture', retired_by_type = 'control_admin',
              retired_by_control_admin_id = $3::uuid, retirement_request_id = 'session-catalog-fixture',
              retirement_operation_id = $2::uuid, lifecycle_version = lifecycle_version + 1
        WHERE id = $1::uuid`,
      [userId, operation.rows[0]!.id, admin.rows[0]!.id]
    )
  }

  // The quota headers each limiter wrote with its 429. The reset instants move
  // with the clock, so they are recorded as sentinels; the rest is verbatim.
  function recordedRateLimitHeaders(headers: Record<string, unknown>) {
    const recorded: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers)) {
      if (!/^(x-)?ratelimit/.test(name) || typeof value !== 'string') continue
      if (name === 'x-ratelimit-reset' || name === 'ratelimit-reset') {
        recorded[name] = 'FIXTURE_RESET'
      } else recorded[name] = value.replace(/reset=\d+/, 'reset=FIXTURE_RESET')
    }
    return recorded
  }

  function keys(items: SessionCatalogItemV1[]) {
    return items.map(item => `${item.agent}/${item.chatId}`)
  }

  describe('C7 projection', () => {
    it('projects the item with its decrypted title, ISO ms and boolean pendingApproval; tombstones never show', async () => {
      const userId = await db.seedUser()
      const hostRef = newHostRef()
      await grantUserAgent(db.admin, userId, hostRef)
      await ingest(hostRef, [
        upsertEvent(
          1,
          session({
            userId,
            hostRef,
            chatId: 'a',
            title: 'Quarterly plan — draft',
            lastActivityAtMs: 1_700_000_000_123,
            turnCount: 3,
            messageCount: 7,
            state: 'awaiting_approval',
            activeTaskId: 'task-1',
            pendingApproval: true,
          })
        ),
        upsertEvent(2, session({ userId, hostRef, chatId: 'gone' })),
        deleteEvent(3, session({ userId, hostRef, chatId: 'gone' })),
      ])

      const page = await readPage(db.runtime, { userId })
      expect(page.nextCursor).toBeUndefined()
      expect(page.items).toEqual([
        {
          agent: hostRef,
          chatId: 'a',
          title: 'Quarterly plan — draft',
          lastActivityAt: '2023-11-14T22:13:20.123Z',
          turnCount: 3,
          messageCount: 7,
          state: 'awaiting_approval',
          activeTaskId: 'task-1',
          pendingApproval: true,
        },
      ])
    })

    it('S-19 (H21): a row under another key version or key reads without a title, not an error', async () => {
      const userId = await db.seedUser()
      const hostRef = newHostRef()
      await grantUserAgent(db.admin, userId, hostRef)
      await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId: 't', title: 'x' }))])

      const rotatedVersion = { ...TEST_TITLE_KEY, keyVersion: 'v2' }
      const rotatedKey = { ...TEST_TITLE_KEY, key: Buffer.from('cd'.repeat(32), 'hex') }
      for (const crypto of [rotatedVersion, rotatedKey, { available: false as const }]) {
        const [item] = (await readPage(db.runtime, { userId }, crypto)).items
        expect(item).toMatchObject({ agent: hostRef, chatId: 't' })
        expect(item).not.toHaveProperty('title')
      }
    })
  })

  describe('C7 unreadable titles', () => {
    async function unreadableCount(reason: string): Promise<number> {
      const metric = await sessionCatalogTitleUnreadableTotal.get()
      return metric.values.find(v => v.labels.reason === reason)?.value ?? 0
    }

    it('counts a page with unreadable titles once per reason and logs counts without identities', async () => {
      const userId = await db.seedUser()
      const hostRef = newHostRef()
      await grantUserAgent(db.admin, userId, hostRef)
      await ingest(hostRef, [
        upsertEvent(1, session({ userId, hostRef, chatId: 'a', title: 'first' })),
        upsertEvent(2, session({ userId, hostRef, chatId: 'b', title: 'second' })),
        upsertEvent(3, session({ userId, hostRef, chatId: 'c' })),
      ])

      const cases = [
        { reason: 'key_version', crypto: { ...TEST_TITLE_KEY, keyVersion: 'v2' } },
        {
          reason: 'auth_failed',
          crypto: { ...TEST_TITLE_KEY, key: Buffer.from('cd'.repeat(32), 'hex') },
        },
        { reason: 'key_unavailable', crypto: { available: false as const } },
      ]
      for (const { reason, crypto } of cases) {
        const warn = vi.fn()
        const before = await unreadableCount(reason)
        const outcome = await listSessionCatalogPage(
          { userId, teamId: null, agent: hostRef, limit: 50, cursor: null },
          { pool: db.runtime, titleCrypto: crypto, log: { warn } as unknown as Logger }
        )
        if (outcome.kind !== 'page') throw new Error(outcome.kind)
        expect(outcome.page.items.map(i => i.chatId).sort()).toEqual(['a', 'b', 'c'])
        expect(outcome.page.items.every(i => !('title' in i))).toBe(true)
        expect((await unreadableCount(reason)) - before).toBe(1)
        expect(warn).toHaveBeenCalledOnce()
        expect(warn.mock.calls[0]![0]).toEqual({
          event: 'session_catalog_title_unreadable',
          counts: { [reason]: 2 },
        })
        const logged = JSON.stringify(warn.mock.calls[0])
        for (const identity of [userId, hostRef, 'first', 'second']) {
          expect(logged).not.toContain(identity)
        }
      }

      // Only the served rows count: the extra row that tells a next page exists does not.
      const warn = vi.fn()
      await listSessionCatalogPage(
        { userId, teamId: null, agent: hostRef, limit: 1, cursor: null },
        {
          pool: db.runtime,
          titleCrypto: { ...TEST_TITLE_KEY, keyVersion: 'v2' },
          log: { warn } as unknown as Logger,
        }
      )
      expect(warn.mock.calls.map(call => (call[0] as { counts: unknown }).counts)).toEqual([
        { key_version: 1 },
      ])
    })

    it('a page whose titles all read, or were stored without one, counts and logs nothing', async () => {
      const userId = await db.seedUser()
      const hostRef = newHostRef()
      await grantUserAgent(db.admin, userId, hostRef)
      await ingest(hostRef, [
        upsertEvent(1, session({ userId, hostRef, chatId: 'a', title: 'first' })),
        upsertEvent(2, session({ userId, hostRef, chatId: 'b' })),
      ])
      const warn = vi.fn()
      const before = await Promise.all(
        ['key_version', 'auth_failed', 'key_unavailable'].map(unreadableCount)
      )
      const outcome = await listSessionCatalogPage(
        { userId, teamId: null, agent: hostRef, limit: 50, cursor: null },
        { pool: db.runtime, titleCrypto: TEST_TITLE_KEY, log: { warn } as unknown as Logger }
      )
      if (outcome.kind !== 'page') throw new Error(outcome.kind)
      expect(outcome.page.items.find(i => i.chatId === 'a')).toMatchObject({ title: 'first' })
      expect(warn).not.toHaveBeenCalled()
      expect(
        await Promise.all(['key_version', 'auth_failed', 'key_unavailable'].map(unreadableCount))
      ).toEqual(before)
    })
  })

  describe('C7 authorization (S1)', () => {
    it('lists only Hosts granted to an active user or to its current team with an active membership', async () => {
      const userId = await db.seedUser()
      const [own, viaTeam, viaDeletedTeam, viaOtherTeam, ungranted] = Array.from(
        { length: 5 },
        newHostRef
      )
      await grantUserAgent(db.admin, userId, own)
      const teamId = await seedTeam(userId)
      const deletedTeamId = await seedTeam(userId, 'deleted')
      const otherTeamId = await seedTeam(userId)
      await db.admin.query(`INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)`, [
        teamId,
        viaTeam,
      ])
      await db.admin.query(`INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)`, [
        deletedTeamId,
        viaDeletedTeam,
      ])
      await db.admin.query(`INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)`, [
        otherTeamId,
        viaOtherTeam,
      ])
      for (const hostRef of [own, viaTeam, viaDeletedTeam, viaOtherTeam, ungranted]) {
        await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId: 'c' }))])
      }

      expect(keys(await readAll(db.runtime, { userId, teamId })).sort()).toEqual(
        [`${own}/c`, `${viaTeam}/c`].sort()
      )
      // The team grant follows the session's team, not every team of the user.
      expect(keys(await readAll(db.runtime, { userId, teamId: null }))).toEqual([`${own}/c`])
      expect(keys(await readAll(db.runtime, { userId, teamId: deletedTeamId }))).toEqual([
        `${own}/c`,
      ])
      // A user that is no longer active keeps no grant, its own or its team's.
      await retireUser(userId)
      expect(keys(await readAll(db.runtime, { userId, teamId }))).toEqual([])
    })

    it('another user never sees a row, even with the same Host granted', async () => {
      const owner = await db.seedUser()
      const other = await db.seedUser()
      const hostRef = newHostRef()
      await grantUserAgent(db.admin, owner, hostRef)
      await grantUserAgent(db.admin, other, hostRef)
      await ingest(hostRef, [upsertEvent(1, session({ userId: owner, hostRef, chatId: 'mine' }))])
      expect(await readAll(db.runtime, { userId: other })).toEqual([])
      expect(keys(await readAll(db.runtime, { userId: owner }))).toEqual([`${hostRef}/mine`])
    })

    it('an agent filter lists only that Host among the granted ones', async () => {
      const userId = await db.seedUser()
      const [a, b] = [newHostRef(), newHostRef()]
      for (const hostRef of [a, b]) {
        await grantUserAgent(db.admin, userId, hostRef)
        await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId: 'c' }))])
      }
      expect(keys(await readAll(db.runtime, { userId, agent: b }))).toEqual([`${b}/c`])
      expect(keys(await readAll(db.runtime, { userId })).sort()).toEqual(
        [`${a}/c`, `${b}/c`].sort()
      )
    })

    it('an agent filter outside the grants answers an empty page', async () => {
      const userId = await db.seedUser()
      const hostRef = newHostRef()
      await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId: 'c' }))])
      expect(await readPage(db.runtime, { userId, agent: hostRef })).toEqual({ items: [] })
    })

    it('S-15 (H17): a grant revoked between two pages drops its rows from the next page', async () => {
      const userId = await db.seedUser()
      const [kept, revoked] = [newHostRef(), newHostRef()]
      await grantUserAgent(db.admin, userId, kept)
      await grantUserAgent(db.admin, userId, revoked)
      // Interleaved activity: both Hosts have rows on both sides of the page break.
      for (const [i, hostRef] of [kept, revoked, kept, revoked].entries()) {
        await ingest(hostRef, [
          upsertEvent(
            1,
            session({ userId, hostRef, chatId: `c${i}`, lastActivityAtMs: 1_700_000_000_000 - i })
          ),
        ])
      }
      const first = await readPage(db.runtime, { userId, limit: 2 })
      expect(keys(first.items)).toEqual([`${kept}/c0`, `${revoked}/c1`])
      await revokeUserAgent(db.admin, userId, revoked)
      const rest = await readAll(db.runtime, { userId, limit: 2, cursor: first.nextCursor })
      expect(keys(rest)).toEqual([`${kept}/c2`])
    })

    it('S-16 (H17): a cursor of another team, agent or user answers invalid_cursor', async () => {
      const userId = await db.seedUser()
      const hostRef = newHostRef()
      await grantUserAgent(db.admin, userId, hostRef)
      for (const chatId of ['a', 'b']) {
        await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId }))])
      }
      const teamId = await seedTeam(userId)
      const first = await readPage(db.runtime, { userId, teamId, limit: 1 })
      expect(first.nextCursor).toBeDefined()
      const deps = { pool: db.runtime, titleCrypto: TEST_TITLE_KEY }
      const base = { userId, teamId, agent: null, limit: 1, cursor: first.nextCursor! }
      for (const changed of [
        { teamId: await seedTeam(userId) },
        { teamId: null },
        { agent: hostRef },
        { userId: await db.seedUser() },
      ]) {
        expect(await listSessionCatalogPage({ ...base, ...changed }, deps)).toEqual({
          kind: 'invalid_cursor',
        })
      }
      expect(await listSessionCatalogPage(base, deps)).toMatchObject({ kind: 'page' })
    })
  })

  describe('C7 cost (K1)', () => {
    it('a page is one database query', async () => {
      const userId = await db.seedUser()
      const hostRef = newHostRef()
      await grantUserAgent(db.admin, userId, hostRef)
      await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId: 'c' }))])
      let queries = 0
      const counting = new Proxy(db.runtime, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return (...args: unknown[]) => {
              queries += 1
              return (target.query as (...a: unknown[]) => unknown)(...args)
            }
          }
          if (prop === 'connect') throw new Error('a C7 page must not open a transaction')
          return Reflect.get(target, prop, receiver)
        },
      })
      const outcome = await listSessionCatalogPage(
        { userId, teamId: null, agent: null, limit: 50, cursor: null },
        { pool: counting, titleCrypto: TEST_TITLE_KEY }
      )
      expect(outcome).toMatchObject({ kind: 'page' })
      expect(queries).toBe(1)
    })
  })

  describe('P-2 (L2, H15, S1, S3): pagination with forced ties against a reference model', () => {
    // The model orders chat ids by code point. The keyset (ORDER BY and the
    // cursor comparison) uses the database collation, so this oracle holds
    // only where that collation orders by code point: the test image
    // (postgres:16-alpine, musl) does, even under en_US.utf8. The probe fails
    // first, with this reason, on a database where it does not.
    const CHAT_ID_CHARS = ['a', 'b', 'B', 'Z', '0', '9', '-', '_', '.', '~', ' ', 'é', 'ñ']
    const codePointOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

    it('the database orders chat ids by code point (precondition of the model)', async () => {
      const { rows } = await db.admin.query<{ x: string }>(
        `SELECT x FROM unnest($1::text[]) AS x ORDER BY x`,
        [CHAT_ID_CHARS]
      )
      expect(rows.map(r => r.x)).toEqual([...CHAT_ID_CHARS].sort(codePointOrder))
    })

    const TIMES = [1_699_999_999_999, 1_700_000_000_000, 1_700_000_000_001]
    const sessionArb = fc.record({
      // 0: user grant, 1: grant of the session team, 2: not granted.
      host: fc.constantFrom(0, 1, 2),
      owner: fc.constantFrom('me' as const, 'other' as const),
      chatId: fc
        .array(fc.constantFrom(...CHAT_ID_CHARS), { minLength: 1, maxLength: 6 })
        .map(chars => chars.join('')),
      // Few distinct values, so ties fall across page breaks.
      at: fc.constantFrom(...TIMES),
      deleted: fc.boolean(),
      hidden: fc.boolean(),
    })
    const datasetArb = fc.uniqueArray(sessionArb, {
      selector: s => `${s.host}|${s.owner}|${s.chatId}`,
      minLength: 0,
      maxLength: 30,
    })

    it('walking every page returns each visible row exactly once, in keyset order', async () => {
      await fc.assert(
        fc.asyncProperty(datasetArb, fc.integer({ min: 1, max: 7 }), async (dataset, limit) => {
          // A fresh user, team and Hosts per run: runs never see each other's rows.
          const userId = await db.seedUser()
          const otherId = await db.seedUser()
          const teamId = await seedTeam(userId)
          const hosts = [newHostRef(), newHostRef(), newHostRef()]
          await grantUserAgent(db.admin, userId, hosts[0])
          await db.admin.query(`INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)`, [
            teamId,
            hosts[1],
          ])
          for (const [index, hostRef] of hosts.entries()) {
            const own = dataset.filter(s => s.host === index)
            let version = 0
            const events = own.flatMap(s => {
              const input = session({
                userId: s.owner === 'me' ? userId : otherId,
                hostRef,
                chatId: s.chatId,
                lastActivityAtMs: s.at,
              })
              version += 1
              const upsert = upsertEvent(version, input)
              if (!s.deleted) return [upsert]
              version += 1
              return [upsert, deleteEvent(version, input)]
            })
            if (events.length > 0) await ingest(hostRef, events)
          }
          // Hiding is the user's own: their hidden keys of the other user's
          // sessions name rows they could never see anyway.
          const hidden = dataset
            .filter(s => s.hidden)
            .map(s => ({ agent: hosts[s.host], chatId: s.chatId }))
          await hideSessionCatalogItems(userId, hidden, { pool: db.runtime })

          const expected = dataset
            .filter(s => s.owner === 'me' && s.host !== 2 && !s.deleted && !s.hidden)
            .map(s => ({ at: s.at, hostRef: hosts[s.host], chatId: s.chatId }))
            .sort(
              (x, y) =>
                y.at - x.at ||
                codePointOrder(x.hostRef, y.hostRef) ||
                codePointOrder(x.chatId, y.chatId)
            )
            .map(s => `${s.hostRef}/${s.chatId}`)
          expect(keys(await readAll(db.runtime, { userId, teamId, limit }))).toEqual(expected)
        }),
        { numRuns: 25 }
      )
    })

    // The generator rarely puts two Hosts on the same ms at a page break, so
    // the host_ref tiebreak of the keyset is pinned by its own scenario: the
    // break falls between two Hosts whose rows share the ms and the chat id.
    it('a page break between two Hosts on the same ms keeps the row of the later Host', async () => {
      const userId = await db.seedUser()
      const [first, second] = [newHostRef(), newHostRef()].sort(codePointOrder)
      for (const hostRef of [first, second]) {
        await grantUserAgent(db.admin, userId, hostRef)
        await ingest(hostRef, [
          upsertEvent(
            1,
            session({ userId, hostRef, chatId: 'c', lastActivityAtMs: 1_700_000_000_000 })
          ),
        ])
      }

      const page = await readPage(db.runtime, { userId, limit: 1 })
      expect(keys(page.items)).toEqual([`${first}/c`])
      expect(page.nextCursor).toBeDefined()
      expect(keys(await readAll(db.runtime, { userId, limit: 1 }))).toEqual([
        `${first}/c`,
        `${second}/c`,
      ])
    })
  })

  describe('C8 hide', () => {
    it('S-3 (S3): a hidden session never shows, and hiding is idempotent', async () => {
      const userId = await db.seedUser()
      const hostRef = newHostRef()
      await grantUserAgent(db.admin, userId, hostRef)
      await ingest(hostRef, [
        upsertEvent(1, session({ userId, hostRef, chatId: 'keep' })),
        upsertEvent(2, session({ userId, hostRef, chatId: 'hide' })),
      ])
      const deps = { pool: db.runtime }
      expect(
        await hideSessionCatalogItems(userId, [{ agent: hostRef, chatId: 'hide' }], deps)
      ).toEqual({ hidden: 1, overLimit: [] })
      expect(
        await hideSessionCatalogItems(userId, [{ agent: hostRef, chatId: 'hide' }], deps)
      ).toEqual({ hidden: 1, overLimit: [] })
      expect(keys(await readAll(db.runtime, { userId }))).toEqual([`${hostRef}/keep`])
      // A later write of the Host does not bring it back.
      await ingest(hostRef, [upsertEvent(9, session({ userId, hostRef, chatId: 'hide' }))])
      expect(keys(await readAll(db.runtime, { userId }))).toEqual([`${hostRef}/keep`])
    })

    it('S-23: hiding a session of a revoked agent hides it when the grant returns', async () => {
      const userId = await db.seedUser()
      const hostRef = newHostRef()
      await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId: 'c' }))])
      expect(
        await hideSessionCatalogItems(userId, [{ agent: hostRef, chatId: 'c' }], {
          pool: db.runtime,
        })
      ).toEqual({ hidden: 1, overLimit: [] })
      await grantUserAgent(db.admin, userId, hostRef)
      expect(await readAll(db.runtime, { userId })).toEqual([])
    })

    it('hiding is per user: another user with the same key still sees it', async () => {
      const [a, b] = [await db.seedUser(), await db.seedUser()]
      const hostRef = newHostRef()
      for (const userId of [a, b]) {
        await grantUserAgent(db.admin, userId, hostRef)
        await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId: 'same' }))])
      }
      await hideSessionCatalogItems(a, [{ agent: hostRef, chatId: 'same' }], { pool: db.runtime })
      expect(await readAll(db.runtime, { userId: a })).toEqual([])
      expect(keys(await readAll(db.runtime, { userId: b }))).toEqual([`${hostRef}/same`])
    })
  })

  describe('C8 per-user cap (PR1-DEC-9)', () => {
    const N = MAX_HIDDEN_SESSIONS_PER_USER

    // Fills the user's hidden set straight in the table: the cap counts rows,
    // whichever path wrote them.
    async function seedHidden(userId: string, count: number) {
      await db.admin.query(
        `INSERT INTO session_catalog_hidden (user_id, host_ref, chat_id)
         SELECT $1::uuid, 'host-seed', 'seed-' || g FROM generate_series(1, $2::int) AS g`,
        [userId, count]
      )
    }

    async function hiddenCount(userId: string) {
      const { rows } = await db.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM session_catalog_hidden WHERE user_id = $1`,
        [userId]
      )
      return rows[0]!.n
    }

    const item = (chatId: string) => ({ agent: 'host-cap', chatId })

    it('admits up to N hidden rows: at N-1 one fits, at N none does (N+1 never exists)', async () => {
      const userId = await db.seedUser()
      await seedHidden(userId, N - 1)
      const deps = { pool: db.runtime }
      expect(await hideSessionCatalogItems(userId, [item('a'), item('b')], deps)).toEqual({
        hidden: 1,
        overLimit: [1],
      })
      expect(await hiddenCount(userId)).toBe(N)
      expect(await hideSessionCatalogItems(userId, [item('c')], deps)).toEqual({
        hidden: 0,
        overLimit: [0],
      })
      expect(await hiddenCount(userId)).toBe(N)
    })

    it('below the cap a whole batch fits exactly up to N', async () => {
      const userId = await db.seedUser()
      await seedHidden(userId, N - 3)
      expect(
        await hideSessionCatalogItems(userId, [item('a'), item('b'), item('c')], {
          pool: db.runtime,
        })
      ).toEqual({ hidden: 3, overLimit: [] })
      expect(await hiddenCount(userId)).toBe(N)
    })

    it('already hidden keys and duplicates do not count as new at the cap; a retry answers the same', async () => {
      const userId = await db.seedUser()
      await seedHidden(userId, N - 2)
      const deps = { pool: db.runtime }
      await hideSessionCatalogItems(userId, [item('old')], deps)
      const batch = [item('old'), item('new-1'), item('old'), item('new-1'), item('new-2')]
      const first = await hideSessionCatalogItems(userId, batch, deps)
      expect(first).toEqual({ hidden: 4, overLimit: [4] })
      expect(await hiddenCount(userId)).toBe(N)
      expect(await hideSessionCatalogItems(userId, batch, deps)).toEqual(first)
      expect(await hiddenCount(userId)).toBe(N)
    })

    it('two concurrent batches at the edge never pass the cap', async () => {
      const userId = await db.seedUser()
      await seedHidden(userId, N - 1)
      // A pauses after it counted, before it inserts; B runs meanwhile.
      const paused = pausingPool(db.runtime, text =>
        text.includes('INSERT INTO session_catalog_hidden')
      )
      const a = hideSessionCatalogItems(userId, [item('from-a')], { pool: paused.pool })
      await paused.paused
      const b = hideSessionCatalogItems(userId, [item('from-b')], { pool: db.runtime })
      // B must wait for A's lock; give it time to run past its own count if it could.
      await new Promise(resolve => setTimeout(resolve, 200))
      paused.release()
      const results = await Promise.all([a, b])
      expect(await hiddenCount(userId)).toBe(N)
      expect(results).toEqual([
        { hidden: 1, overLimit: [] },
        { hidden: 0, overLimit: [0] },
      ])
    })

    it('over HTTP: the POST rejects what does not fit as hidden_limit in its 200; the DELETE answers 409', async () => {
      authority.validateLegacyUserSession.mockImplementation(async (_token, claims) => ({
        status: 'valid',
        identity: { jti: 'session-catalog-cap', userId: claims.userId },
      }))
      const userId = await db.seedUser()
      await seedHidden(userId, N - 1)
      const value = express()
      value.use(express.json())
      value.use(
        createExternalSessionCatalogRouter({ pool: db.runtime, titleCrypto: TEST_TITLE_KEY })
      )
      const sessionToken = signExternalSessionToken({
        userId,
        email: `${userId}@fixture.test`,
        teamId: null,
        role: 'member',
        authGeneration: 1,
      })
      const res = await request(value)
        .post(`/external/users/${userId}/sessions/hidden`)
        .set('x-user-session-token', sessionToken)
        .send({ items: [item('a'), { agent: 'Bad', chatId: 'x' }, item('b')] })
      expect(res.status).toBe(200)
      expect(parseHideBatchResponse(res.body)).toEqual({
        ok: true,
        hidden: 1,
        rejected: [
          { index: 1, code: 'invalid_item' },
          { index: 2, code: 'hidden_limit' },
        ],
      })
      const del = await request(value)
        .delete(`/external/users/${userId}/sessions/host-cap/c`)
        .set('x-user-session-token', sessionToken)
      expect(del.status).toBe(409)
      expect(del.body).toEqual({ error: 'hidden_limit' })
      await expectContractFile(
        {
          'DELETE /external/users/:userId/sessions/:agent/:chatId hidden-limit': {
            status: del.status,
            body: { contentType: del.headers['content-type'], text: del.text },
          },
        },
        HIDDEN_LIMIT_CONTRACT_FILE
      )
      // An already hidden key stays idempotent at the cap.
      await request(value)
        .delete(`/external/users/${userId}/sessions/host-cap/a`)
        .set('x-user-session-token', sessionToken)
        .expect(204)
      expect(await hiddenCount(userId)).toBe(N)
    })
  })

  describe('HTTP (C7/C8 routes)', () => {
    let userId: string
    let hostRef: string

    beforeEach(async () => {
      authority.validateLegacyUserSession.mockImplementation(async (_token, claims) => ({
        status: 'valid',
        identity: { jti: 'session-catalog-read', userId: claims.userId },
      }))
      userId = await db.seedUser()
      hostRef = newHostRef()
      await grantUserAgent(db.admin, userId, hostRef)
    })

    function app() {
      const value = express()
      value.use(express.json())
      value.use(
        createExternalSessionCatalogRouter({ pool: db.runtime, titleCrypto: TEST_TITLE_KEY })
      )
      return value
    }

    function token(forUser = userId, teamId: string | null = null) {
      return signExternalSessionToken({
        userId: forUser,
        email: `${forUser}@fixture.test`,
        teamId,
        role: 'member',
        authGeneration: 1,
      })
    }

    const list = (query: Record<string, string> = {}, as = userId) =>
      request(app())
        .get(`/external/users/${userId}/sessions`)
        .query(query)
        .set('x-user-session-token', token(as))

    it('401 without a session and 403 for another user, before reading anything', async () => {
      await request(app()).get(`/external/users/${userId}/sessions`).expect(401)
      await list({}, await db.seedUser()).expect(403)
      await request(app())
        .post(`/external/users/${userId}/sessions/hidden`)
        .set('x-user-session-token', token(await db.seedUser()))
        .send({ items: [{ agent: hostRef, chatId: 'c' }] })
        .expect(403)
      await request(app()).delete(`/external/users/${userId}/sessions/${hostRef}/c`).expect(401)
      await request(app())
        .delete(`/external/users/${userId}/sessions/${hostRef}/c`)
        .set('x-user-session-token', token(await db.seedUser()))
        .expect(403)
      // The refusals ran before any write: nothing is hidden for the path user.
      const { rows } = await db.admin.query(
        `SELECT count(*)::int AS n FROM session_catalog_hidden WHERE user_id = $1`,
        [userId]
      )
      expect(rows[0].n).toBe(0)
    })

    it("records both limiters' 429 exactly as they answer, for the external-rest-api relay", async () => {
      // One app per limiter: each budget lives in its router instance.
      const edgeLimited = app()
      const sessionToken = token()
      let edge!: request.Response
      for (let i = 0; i <= config.approvalRlExternalEdgePerMin; i += 1) {
        edge = await request(edgeLimited)
          .get(`/external/users/${userId}/sessions`)
          .query({ agent: 'Not_A_Host' })
          .set('x-user-session-token', sessionToken)
        if (edge.status === 429) break
      }
      expect(edge.status).toBe(429)

      // The per-user mutation limiter counts in-process while its Postgres
      // backend is unavailable; the requests alternate between two sessions
      // of the same user, so only a per-user key reaches the limit.
      limiterBackend.available = false
      let user!: request.Response
      let sent = 0
      try {
        const userLimited = app()
        const sessions = [
          token(),
          signExternalSessionToken({
            userId,
            email: `${userId}+second@fixture.test`,
            teamId: null,
            role: 'member',
            authGeneration: 1,
          }),
        ]
        for (; sent <= config.approvalRlExternalPerMin; sent += 1) {
          user = await request(userLimited)
            .post(`/external/users/${userId}/sessions/hidden`)
            .set('x-user-session-token', sessions[sent % 2]!)
            .send({ items: [] })
          if (user.status === 429) break
        }
      } finally {
        limiterBackend.available = true
      }
      expect(user.status).toBe(429)
      expect(sent).toBe(config.approvalRlExternalPerMin)
      // The edge's per-session budget is the higher one: only the user limiter answered.
      expect(config.approvalRlExternalPerMin).toBeLessThan(config.approvalRlExternalEdgePerMin)

      const records: Record<string, { status: number; body: unknown }> = {}
      for (const [name, res] of [
        ['GET /external/users/:userId/sessions rate-limited', edge],
        ['POST /external/users/:userId/sessions/hidden user-rate-limited', user],
      ] as const) {
        const retryAfter = res.headers['retry-after'] as string
        expect(Number(retryAfter)).toBeGreaterThanOrEqual(1)
        expect(Number(retryAfter)).toBeLessThanOrEqual(60)
        // Retry-After counts down within the window, so the file holds a
        // sentinel where the limiter wrote it; the edge test puts a value back.
        records[name] = {
          status: res.status,
          body: {
            contentType: res.headers['content-type'],
            retryAfter: RETRY_AFTER_SENTINEL,
            text: res.text.replace(new RegExp(`\\b${retryAfter}\\b`, 'g'), RETRY_AFTER_SENTINEL),
            rateLimitHeaders: recordedRateLimitHeaders(res.headers),
          },
        }
      }
      await expectContractFile(records, RATE_LIMITED_CONTRACT_FILE)
    })

    it('pages through the route with nextCursor and the session team', async () => {
      for (const chatId of ['a', 'b', 'c']) {
        await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId }))])
      }
      const seen: string[] = []
      let cursor: string | undefined
      do {
        const res = await list(cursor ? { limit: '2', cursor } : { limit: '2' }).expect(200)
        const parsed = parseSessionCatalogPage(res.body)
        if (!parsed.ok) throw new Error(parsed.reason)
        seen.push(...parsed.items.map(i => i.chatId))
        cursor = parsed.nextCursor
      } while (cursor)
      expect(seen).toEqual(['a', 'b', 'c'])
      expect((await list({ agent: hostRef }).expect(200)).body.items).toHaveLength(3)
    })

    it('a session team that is not a UUID grants nothing and still lists the user grants', async () => {
      await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId: 'a' }))])
      const res = await request(app())
        .get(`/external/users/${userId}/sessions`)
        .set('x-user-session-token', token(userId, 'team-1'))
      expect(res.status).toBe(200)
      expect(res.body.items.map((i: SessionCatalogItemV1) => i.chatId)).toEqual(['a'])
    })

    it('a cursor of another team answers 400 invalid_cursor', async () => {
      for (const chatId of ['a', 'b']) {
        await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId }))])
      }
      const first = await list({ limit: '1' }).expect(200)
      const teamId = await seedTeam(userId)
      const res = await request(app())
        .get(`/external/users/${userId}/sessions`)
        .query({ limit: '1', cursor: first.body.nextCursor })
        .set('x-user-session-token', token(userId, teamId))
      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'invalid_cursor' })
    })

    it.each([
      ['limit 0', { limit: '0' }],
      ['limit 101', { limit: '101' }],
      ['limit not an integer', { limit: '1.5' }],
      ['limit with a sign', { limit: '+5' }],
      ['agent not DNS-1123', { agent: 'Not_A_Host' }],
      ['agent too long', { agent: 'a'.repeat(254) }],
      ['cursor too long', { cursor: 'a'.repeat(2049) }],
      ['cursor not base64url', { cursor: '!!!' }],
      ['an empty agent', { agent: '' }],
      ['an empty limit', { limit: '' }],
      ['an empty cursor', { cursor: '' }],
    ])('400 for %s', async (_name, query) => {
      const res = await list(query)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/^(invalid_query|invalid_cursor)$/)
    })

    it.each(['agent', 'limit', 'cursor'])('400 invalid_query for a repeated %s', async field => {
      for (const chatId of ['a', 'b']) {
        await ingest(hostRef, [upsertEvent(1, session({ userId, hostRef, chatId }))])
      }
      const cursor = (await list({ limit: '1' }).expect(200)).body.nextCursor as string
      const value = { agent: hostRef, limit: '5', cursor }[field]!
      const res = await request(app())
        .get(`/external/users/${userId}/sessions`)
        .query(`${field}=${encodeURIComponent(value)}&${field}=${encodeURIComponent(value)}`)
        .set('x-user-session-token', token())
      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'invalid_query', field })
    })

    it('DELETE hides one session with an encoded chatId, idempotently, without checking grants', async () => {
      const chatId = 'a/b?c#d é'
      const ungranted = newHostRef()
      for (const h of [hostRef, ungranted]) {
        await ingest(h, [upsertEvent(1, session({ userId, hostRef: h, chatId }))])
      }
      const path = `/external/users/${userId}/sessions/${hostRef}/${encodeURIComponent(chatId)}`
      for (let i = 0; i < 2; i += 1) {
        await request(app()).delete(path).set('x-user-session-token', token()).expect(204)
      }
      await request(app())
        .delete(`/external/users/${userId}/sessions/${ungranted}/${encodeURIComponent(chatId)}`)
        .set('x-user-session-token', token())
        .expect(204)
      expect(await readAll(db.runtime, { userId })).toEqual([])
      await grantUserAgent(db.admin, userId, ungranted)
      expect(await readAll(db.runtime, { userId })).toEqual([])
    })

    it('DELETE answers 400 invalid_item for an invalid agent or chatId, without writing', async () => {
      for (const path of [
        `/external/users/${userId}/sessions/Bad_Host/c`,
        `/external/users/${userId}/sessions/${hostRef}/${'x'.repeat(257)}`,
        `/external/users/${userId}/sessions/${hostRef}/${encodeURIComponent('a\u0000b')}`,
      ]) {
        const res = await request(app()).delete(path).set('x-user-session-token', token())
        expect(res.status).toBe(400)
        expect(res.body).toEqual({ error: 'invalid_item' })
      }
      const { rows } = await db.admin.query(
        `SELECT count(*)::int AS n FROM session_catalog_hidden WHERE user_id = $1`,
        [userId]
      )
      expect(rows[0].n).toBe(0)
    })

    it('POST hidden validates per item, rejects only the invalid ones and is idempotent', async () => {
      await ingest(hostRef, [
        upsertEvent(1, session({ userId, hostRef, chatId: 'a' })),
        upsertEvent(2, session({ userId, hostRef, chatId: 'b' })),
        upsertEvent(3, session({ userId, hostRef, chatId: 'c' })),
      ])
      const items = [
        { agent: hostRef, chatId: 'a' },
        { agent: 'Bad_Host', chatId: 'x' },
        { agent: hostRef, chatId: '' },
        { agent: hostRef, chatId: 'b' },
        { agent: hostRef, chatId: 'b' },
        'not-an-object',
        { agent: newHostRef(), chatId: 'never-granted' },
      ]
      const send = () =>
        request(app())
          .post(`/external/users/${userId}/sessions/hidden`)
          .set('x-user-session-token', token())
          .send({ items })
      const first = await send()
      expect(first.status).toBe(200)
      const parsed = parseHideBatchResponse(first.body)
      expect(parsed).toEqual({
        ok: true,
        hidden: 4,
        rejected: [
          { index: 1, code: 'invalid_item' },
          { index: 2, code: 'invalid_item' },
          { index: 5, code: 'invalid_item' },
        ],
      })
      const again = await send()
      expect(again.status).toBe(200)
      expect(again.body).toEqual(first.body)
      expect(keys(await readAll(db.runtime, { userId }))).toEqual([`${hostRef}/c`])
    })

    it.each([
      ['no items', {}],
      ['items not an array', { items: 'x' }],
      [
        'too many items',
        {
          items: Array.from({ length: MAX_HIDE_ITEMS + 1 }, (_, i) => ({
            agent: 'h',
            chatId: `c${i}`,
          })),
        },
      ],
    ])('POST hidden answers 400 for %s without writing', async (_name, body) => {
      const res = await request(app())
        .post(`/external/users/${userId}/sessions/hidden`)
        .set('x-user-session-token', token())
        .send(body)
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('invalid_hide_batch')
      const { rows } = await db.admin.query(
        `SELECT count(*)::int AS n FROM session_catalog_hidden WHERE user_id = $1`,
        [userId]
      )
      expect(rows[0].n).toBe(0)
    })
  })
})
