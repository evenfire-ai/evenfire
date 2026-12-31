import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { type DbClient, initDb, pool, withTransaction } from '../src/db.js'
import type { CallbackDeps } from '../src/oauth/callback.js'
import { getAccessTokenReactive } from '../src/oauth/reactiveTokenHelper.js'
import {
  type OAuthGrantKey,
  bootstrapSharedOAuthGrant,
  listBackgroundUserGrants,
  listRemoteGrantsInProactiveWindow,
  setUserGrantBackground,
  upsertOAuthGrant,
} from '../src/oauth/store.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import {
  type FixtureUser,
  type MemberAccessFixture,
  type RemovalOutcome,
  createMemberAccessFixture,
} from './helpers/memberAccessFixture.js'
import {
  CONSENT_CLIENT,
  CONSENT_RECIPE,
  CONSENT_SERVER,
  GRANT_KEY,
  consentRecipe,
  consentSecretReader,
  consentToRecipe,
  consentToServer,
} from './helpers/personalGrantConsent.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// A personal connector grant is written and served only for an active account.
// Shared and service grants belong to a Context or a recipe, not to an account.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type Account = 'active' | RemovalOutcome
const NOT_ACTIVE = ['retired', 'deleted'] as const

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

describeRealPostgres('personal connector grants and their account on real PostgreSQL', () => {
  const database = `personal_grant_account_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let testPool: Pool
  let fixture: MemberAccessFixture
  let administrator: FixtureUser
  let connectSpy: ReturnType<typeof vi.spyOn>
  const db: DbClient = { query: (text, values) => testPool.query(text, values) }
  const callbackDb: Pick<CallbackDeps, 'db' | 'runInTransaction'> = {
    db,
    runInTransaction: work => withTransaction(work),
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    testPool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    await initDb({ connect: () => testPool.connect() })
    connectSpy = vi
      .spyOn(pool, 'connect')
      .mockImplementation((() => testPool.connect()) as typeof pool.connect)
    fixture = createMemberAccessFixture(() => testPool)
    await fixture.seedShared()
    administrator = await fixture.seedControlAdmin('grant-administrator')
  }, 60_000)

  afterAll(async () => {
    try {
      connectSpy?.mockRestore()
      await endPoolAndWaitForClients(testPool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await testPool.query('DELETE FROM oauth_grants')
  })

  /** The id of an active account, or of one that a removal kept as retired or deleted. */
  async function seedAccount(account: Account): Promise<string> {
    const { id } = await fixture.seedUser('grant', account === 'deleted' ? 'deleted' : 'retired')
    if (account === 'active') return id
    const removed = await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: administrator.id },
      id,
      'member removed',
      `grant-account-${id}`,
      null
    )
    expect(removed.outcome).toBe(account)
    return id
  }

  async function grants() {
    const { rows } = await testPool.query(
      `SELECT grant_kind, owner_kind, recipe_name, user_id, context_id, background
         FROM oauth_grants ORDER BY id`
    )
    return rows
  }

  /** A recipe grant that is already in the table, whatever the account is now. */
  async function storeRecipeGrant(userId: string, expiresInSec = 3600): Promise<void> {
    await upsertOAuthGrant(db, GRANT_KEY, {
      grantKind: 'user',
      ...CONSENT_RECIPE,
      userId,
      oauthClientId: CONSENT_CLIENT,
      provider: 'google',
      accessToken: 'fixture-stored-access-token',
      refreshToken: 'fixture-stored-refresh-token',
      accessTokenExpiresInSec: expiresInSec,
    })
    await setUserGrantBackground(
      db,
      { ...CONSENT_RECIPE, userId, oauthClientId: CONSENT_CLIENT },
      true
    )
  }

  describe('a consent', () => {
    it('stores the grant of an active account, with its background flag', async () => {
      const userId = await seedAccount('active')

      const recipe = await consentToRecipe(callbackDb, userId, { background: true })
      const server = await consentToServer(callbackDb, userId)

      expect(recipe.result).toMatchObject({ kind: 'ok', userId, backgroundEnabled: true })
      expect(server.result).toMatchObject({ kind: 'ok', userId, source: 'mcp' })
      expect(await grants()).toEqual([
        expect.objectContaining({ owner_kind: 'recipe', user_id: userId, background: true }),
        expect.objectContaining({ owner_kind: 'mcpserver', user_id: userId, background: false }),
      ])
    })

    it.each(NOT_ACTIVE)('stores nothing when the account is %s', async account => {
      const userId = await seedAccount(account)

      const recipe = await consentToRecipe(callbackDb, userId, { background: true })
      const server = await consentToServer(callbackDb, userId)

      for (const refused of [recipe, server]) {
        // The provider answered with tokens; they are dropped.
        expect(refused).toEqual({ result: { kind: 'context_membership_denied' }, exchanges: 1 })
      }
      expect(await grants()).toEqual([])
    })

    it.each(NOT_ACTIVE)('leaves a stored grant as it is when the account is %s', async account => {
      const userId = await seedAccount(account)
      await storeRecipeGrant(userId)
      const stored = await testPool.query('SELECT * FROM oauth_grants')

      const { result } = await consentToRecipe(callbackDb, userId)

      expect(result).toEqual({ kind: 'context_membership_denied' })
      expect((await testPool.query('SELECT * FROM oauth_grants')).rows).toEqual(stored.rows)
    })

    it('does not ask for an account when the grant is shared or belongs to a recipe', async () => {
      const administrator = await seedAccount('deleted')

      const service = await consentToRecipe(callbackDb, administrator, { grantKind: 'service' })
      const shared = await consentToServer(callbackDb, administrator, 'consent-context')

      expect(service.result).toMatchObject({ kind: 'ok', grantKind: 'service' })
      expect(shared.result).toMatchObject({ kind: 'ok', source: 'mcp' })
      expect(await grants()).toEqual([
        expect.objectContaining({ grant_kind: 'service', user_id: null }),
        expect.objectContaining({ grant_kind: 'shared', context_id: 'consent-context' }),
      ])
    })
  })

  describe('a stored grant', () => {
    it('lists only active accounts for background work', async () => {
      const active = await seedAccount('active')
      for (const userId of [
        active,
        await seedAccount('retired'),
        await seedAccount('deleted'),
        'not-an-account-id',
      ]) {
        await storeRecipeGrant(userId)
      }

      expect(
        await listBackgroundUserGrants(db, { ...CONSENT_RECIPE, oauthClientId: CONSENT_CLIENT })
      ).toEqual([active])
    })

    const readToken = async (
      key: { grantKind: 'user'; userId: string } | { grantKind: 'service' }
    ) => {
      const fetchFn = vi.fn(
        async () =>
          new Response(
            JSON.stringify({ access_token: 'fixture-refreshed-token', expires_in: 3600 })
          )
      )
      const result = await getAccessTokenReactive(
        { ...key, ...CONSENT_RECIPE, oauthClientId: CONSENT_CLIENT, requireBackground: false },
        {
          db,
          recipeReader: { read: async () => consentRecipe },
          secretReader: consentSecretReader,
          fetchFn: fetchFn as typeof fetch,
          encryptionKey: GRANT_KEY,
        }
      )
      return { result, refreshes: fetchFn.mock.calls.length }
    }

    it.each([
      ['a fresh token', 3600, 'fixture-stored-access-token', 0],
      ['a refreshed token', 5, 'fixture-refreshed-token', 1],
    ] as const)(
      'gives a recipe %s for an active account only',
      async (_label, expiresIn, token, refreshes) => {
        const active = await seedAccount('active')
        const others = await Promise.all(NOT_ACTIVE.map(seedAccount))
        for (const userId of [active, ...others]) await storeRecipeGrant(userId, expiresIn)

        expect(await readToken({ grantKind: 'user', userId: active })).toEqual({
          result: expect.objectContaining({ kind: 'ok', accessToken: token }),
          refreshes,
        })
        for (const userId of others) {
          expect(await readToken({ grantKind: 'user', userId })).toEqual({
            result: { kind: 'no_grant' },
            refreshes: 0,
          })
        }
      }
    )

    it('gives a recipe its own token without an account', async () => {
      await consentToRecipe(callbackDb, await seedAccount('deleted'), { grantKind: 'service' })

      expect((await readToken({ grantKind: 'service' })).result).toMatchObject({ kind: 'ok' })
    })

    it('refreshes a personal connector in the background for an active account only', async () => {
      const connector = {
        ownerKind: 'mcpserver' as const,
        recipeNamespace: 'mcp-servers',
        recipeName: CONSENT_SERVER,
        oauthClientId: CONSENT_CLIENT,
        crUid: 'consent-server-uid',
      }
      const tokens = {
        provider: 'remote',
        accessToken: 'fixture-remote-access-token',
        refreshToken: 'fixture-remote-refresh-token',
        accessTokenExpiresInSec: 300,
      }
      const active = await seedAccount('active')
      for (const userId of [active, ...(await Promise.all(NOT_ACTIVE.map(seedAccount)))]) {
        await upsertOAuthGrant(db, GRANT_KEY, {
          grantKind: 'user',
          userId,
          ...connector,
          ...tokens,
        })
      }
      await testPool.query(`UPDATE oauth_grants SET background = true`)
      await bootstrapSharedOAuthGrant(db, GRANT_KEY, {
        ...connector,
        ...tokens,
        contextId: 'consent-context',
        bootstrappedByUserId: await seedAccount('deleted'),
      })

      const due = await listRemoteGrantsInProactiveWindow(db, {
        proactiveBufferMs: 600_000,
        reactiveBufferMs: 60_000,
      })

      const expected: OAuthGrantKey[] = [
        { grantKind: 'shared', contextId: 'consent-context', ...connector },
        { grantKind: 'user', userId: active, ...connector },
      ]
      expect(due).toEqual(expected)
    })
  })
})
