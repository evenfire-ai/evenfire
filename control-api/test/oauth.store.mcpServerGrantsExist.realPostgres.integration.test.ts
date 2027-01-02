/**
 * The read of many mcp-server grants at once, held equal to the single-grant
 * reader, key by key, on a real Postgres: grants of this installation, of a
 * previous one, unsealed with the same and with another provider, unsealed that
 * differ from the asked key in a single coordinate, asked for a server without a
 * uid, and none.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/oauth.store.mcpServerGrantsExist.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { deriveOAuthEncryptionKey } from '../src/oauth/encryption.js'
import { buildMcpServerGrantKey, resolveServerOAuth } from '../src/oauth/mcpServerOAuthSpec.js'
import {
  type McpServerGrantKey,
  bootstrapSharedOAuthGrant,
  mcpServerGrantsExist,
  oauthGrantExists,
  upsertOAuthGrant,
} from '../src/oauth/store.js'
import {
  NS,
  type ServerCR,
  bakedOAuth,
  genericOAuth,
  installServer,
  reinstallServer,
} from './fixtures/legacyOAuthGrant.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const ENCRYPTION_KEY = deriveOAuthEncryptionKey(config.oauthEncryptionKey)
const USERS = ['user-a', 'user-b']
const CONTEXTS = ['ctx-a', 'ctx-b']

describeRealPostgres('existence of many mcp-server grants (real Postgres)', () => {
  const database = `control_api_grants_exist_${randomUUID().replace(/-/g, '')}`
  let adminPool: Pool
  let dbPool: Pool
  let db: DbClient
  /** Every key a caller could ask for, with what the case says about it. */
  const asked: Array<{ what: string; key: McpServerGrantKey }> = []

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => dbPool.connect() })
    db = { query: (text, values) => dbPool.query(text, values) }

    const gateway = new MockGateway(NS)
    for (const scope of ['user', 'context'] as const) {
      const google = bakedOAuth('google', scope)
      const install = (what: string, oauth = google) =>
        installServer(gateway, `${what}-${scope}`, oauth)

      const current = await install('current')
      await seedGrant(scope, current, { crUid: current.metadata.uid })
      askEverything(current)

      const previous = await install('previous')
      await seedGrant(scope, previous, { crUid: previous.metadata.uid })
      askEverything(await reinstallServer(gateway, previous.metadata.name, google))

      // Unsealed from here on: a uid would hide a row whatever the rest of its key says.
      for (const [what, oauth, grant] of [
        ['unsealed', google, {}],
        ['unsealed-other-provider', bakedOAuth('slack', scope), {}],
        ['unsealed-generic', genericOAuth(scope), {}],
        ['other-client', google, { oauthClientId: 'another-client' }],
        ['other-namespace', google, { recipeNamespace: 'another-namespace' }],
        ['recipe-owner', google, { ownerKind: 'recipe' }],
      ] as const) {
        const server = await install(what, oauth)
        await seedGrant(scope, server, grant)
        askEverything(server)
      }

      const withoutUid = await install('no-uid')
      await seedGrant(scope, withoutUid, {})
      askEverything({
        ...withoutUid,
        metadata: { name: withoutUid.metadata.name },
      } as ServerCR)

      askEverything(await install('none'))
    }
  }, 120_000)

  /**
   * The grant of `server` for the first user or the first Context, by the consent
   * writers. They take any owner; only their types tie shared grants to a server.
   */
  async function seedGrant(
    scope: 'user' | 'context',
    server: ServerCR,
    overrides: Partial<Record<'crUid' | 'oauthClientId' | 'recipeNamespace' | 'ownerKind', string>>
  ): Promise<void> {
    const grant = {
      ownerKind: 'mcpserver',
      recipeNamespace: NS,
      recipeName: server.metadata.name,
      oauthClientId: resolveServerOAuth(server)!.oauthClientId,
      provider: 'google',
      accessToken: 'AT',
      accessTokenExpiresInSec: 3600,
      ...overrides,
    }
    if (scope === 'user') {
      const user = { ...grant, grantKind: 'user', userId: USERS[0] }
      await upsertOAuthGrant(db, ENCRYPTION_KEY, user as never)
    } else {
      const shared = { ...grant, contextId: CONTEXTS[0], bootstrappedByUserId: USERS[0] }
      await bootstrapSharedOAuthGrant(db, ENCRYPTION_KEY, shared as never)
    }
  }

  function askEverything(server: ServerCR): void {
    const resolved = resolveServerOAuth(server)!
    for (const userId of USERS) {
      for (const contextId of CONTEXTS) {
        const key = buildMcpServerGrantKey(resolved, {
          mcpServerName: server.metadata.name,
          mcpServersNamespace: NS,
          userId,
          contextId,
        })!
        asked.push({ what: `${server.metadata.name} ${userId} ${contextId}`, key })
      }
    }
  }

  afterAll(async () => {
    try {
      if (dbPool) await endPoolAndWaitForClients(dbPool)
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  it('was seeded with every grant it asks about', async () => {
    const { rows } = await db.query('SELECT count(*)::int AS grants FROM oauth_grants')
    expect(rows).toEqual([{ grants: 18 }])
  })

  it('finds the current grants and the unsealed ones of the same provider, and no other', async () => {
    const exist = await mcpServerGrantsExist(
      db,
      asked.map(({ key }) => key)
    )
    const found = asked.filter((_, i) => exist[i]).map(({ what }) => what)
    expect(found.sort()).toEqual(
      [
        ...CONTEXTS.map(context => `current-user user-a ${context}`),
        ...CONTEXTS.map(context => `unsealed-user user-a ${context}`),
        ...USERS.map(user => `current-context ${user} ctx-a`),
        ...USERS.map(user => `unsealed-context ${user} ctx-a`),
      ].sort()
    )
  })

  it('answers each key, in any order and number, as the single-grant reader does', async () => {
    const single = new Map<McpServerGrantKey, boolean>()
    for (const { key } of asked) single.set(key, await oauthGrantExists(db, key))
    const keys = asked.map(({ key }) => key)
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom(...keys), { maxLength: 40 }), async some => {
        const query = vi.fn(db.query)
        expect(await mcpServerGrantsExist({ query }, some)).toEqual(
          some.map(key => single.get(key))
        )
        expect(query).toHaveBeenCalledTimes(some.length > 0 ? 1 : 0)
      }),
      { numRuns: 200 }
    )
  }, 60_000)

  it('throws the database error instead of reporting no grant', async () => {
    const failure = new Error('connection terminated')
    await expect(
      mcpServerGrantsExist({ query: () => Promise.reject(failure) }, [asked[0]!.key])
    ).rejects.toBe(failure)
  })
})
