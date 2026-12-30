/**
 * The end-user SharedFileSystems of a Context against a real Postgres and a real gateway: a user
 * reaches a Context directly or through any of their active teams, whatever session asks. Sessions
 * come from the production issuers and pass the real middleware; grants and memberships are written
 * by the production writers. Files are served by the real workspace-files-controller.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.externalSharedFilesystems.contextUnion.realPostgres.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import jwt from 'jsonwebtoken'
import { createPublicKey, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp as createWorkspaceFilesApp } from '../../workspace-files-controller/src/server.js'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { CONTEXTS_OF_USER_SQL } from '../src/services/access/contextAccess.js'
import { relationshipInstanceId } from '../src/services/access/operationalAccessProjection.js'
import { WORKFLOW_ACTION_DELEGATION_HEADER } from '../src/services/workflows/workflowAuthorityBindingService.js'
import { issueActionDelegation } from './fixtures/actionDelegation.js'
import { type ContextAccessState, referenceContextsOf } from './fixtures/contextAccessModel.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  type TeamUnionUser,
  UNION_CONTEXTS,
  UNION_SESSIONS,
  issueV1Session,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({
  pool: undefined as import('pg').Pool | undefined,
  /** When set, `pool` answers this query from the other pool. */
  rerouted: undefined as { text: string; pool: import('pg').Pool } | undefined,
  queries: [] as string[],
}))
const actions = vi.hoisted(() => ({ issuing: { on: false }, authorizations: 0 }))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  const pool = {
    query: (text: string, values?: unknown[]) => {
      testDb.queries.push(text)
      const target = text === testDb.rerouted?.text ? testDb.rerouted.pool : current()
      return target.query(text, values)
    },
    connect: () => current().connect(),
  }
  return {
    ...actual,
    pool,
    corePool: pool,
    rateLimitPool: pool,
    withTransaction: (work: Parameters<typeof actual.withTransaction>[0]) =>
      actual.withTransaction(work, current()),
  }
})

// No deployment can issue a delegation: the policy is on only while this suite asks for one.
vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/access/userAccessRuntimePolicy.js')>()
  return {
    ...actual,
    resolveEffectiveUserAccessPolicy: async (
      ...args: Parameters<typeof actual.resolveEffectiveUserAccessPolicy>
    ) => ({
      ...(await actual.resolveEffectiveUserAccessPolicy(...args)),
      ...(actions.issuing.on ? { actionContextV2: true, rpcDelegationV2: true } : {}),
    }),
  }
})

vi.mock('../src/services/access/actionAuthorizer.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/access/actionAuthorizer.js')>()
  return {
    ...actual,
    authorizeActionV2: (...args: Parameters<typeof actual.authorizeActionV2>) => {
      actions.authorizations += 1
      return actual.authorizeActionV2(...args)
    },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const SFS = 'shared-docs'
const NOTES = 'the notes'
const identity = (kind: string, name: string, namespace: string) => ({
  apiVersion: 'clerum.io/v1alpha1',
  kind,
  metadata: { name, namespace, uid: randomUUID(), resourceVersion: '1', generation: 1 },
})
const REACHED: readonly string[] = [
  UNION_CONTEXTS.direct,
  UNION_CONTEXTS.teamA,
  UNION_CONTEXTS.teamB,
  UNION_CONTEXTS.bothTeams,
]
const FORBIDDEN = { status: 403, body: { error: 'Forbidden' } }
const LISTED = {
  status: 200,
  body: {
    items: [{ name: SFS, mountPath: '/docs', phase: 'Ready', pvcName: null, message: null }],
  },
}

describeRealPostgres('SharedFileSystems of every Context the user reaches (real Postgres)', () => {
  const database = `control_api_context_union_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const wfcTemplate = config.wfcServiceUrlTemplate
  /** What control-api asked of the workspace-files-controller, and with which token. */
  const wfcRequests: Array<{ url: string; claims: Record<string, unknown> }> = []
  let adminPool: Pool
  let dbPool: Pool
  let wfc: Server
  let mount: string
  let operator: string
  let gateway: K8sGateway
  let app: Express

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())

    await kube.start()
    for (const name of Object.values(UNION_CONTEXTS)) {
      if (name === UNION_CONTEXTS.directButDeleted) continue
      kube.put('contexts', config.contextsNamespace, {
        ...identity('Context', name, config.contextsNamespace),
        spec: { contextId: name, sharedFileSystems: [{ name: SFS, mountPath: '/docs' }] },
      })
    }
    kube.put('sharedfilesystems', config.sharedFilesystemsNamespace, {
      ...identity('SharedFileSystem', SFS, config.sharedFilesystemsNamespace),
      spec: {},
      status: { phase: 'Ready' },
    })

    mount = await mkdtemp(join(tmpdir(), 'evenfire-wfc-'))
    await writeFile(join(mount, 'notes.txt'), NOTES)
    const workspaceFiles = createWorkspaceFilesApp({
      port: 0,
      mountPath: mount,
      sharedFileSystemName: SFS,
      sharedFileSystemNamespace: config.sharedFilesystemsNamespace,
      jwtPublicKey: String(
        createPublicKey(config.rpcJwtPrivateKey).export({ type: 'spki', format: 'pem' })
      ),
      jwtIssuer: config.rpcJwtIssuer,
      jwtAudience: config.wfcJwtAudience,
      maxUploadBytes: 1_024,
      maxListEntries: 100,
      maxPathDepth: 8,
    })
    wfc = createServer((req, res) => {
      const token = String(req.headers.authorization).replace('Bearer ', '')
      wfcRequests.push({ url: req.url ?? '', claims: jwt.decode(token) as Record<string, unknown> })
      workspaceFiles(req as never, res as never)
    })
    wfc.listen(0, '127.0.0.1')
    await once(wfc, 'listening')
    config.wfcServiceUrlTemplate = `http://127.0.0.1:${(wfc.address() as AddressInfo).port}`
    gateway = gatewayTo(kube)
    app = createApp(gateway)
  }, 120_000)

  afterEach(() => {
    testDb.rerouted = undefined
  })

  afterAll(async () => {
    try {
      config.wfcServiceUrlTemplate = wfcTemplate
      wfc?.closeAllConnections()
      wfc?.close()
      if (mount) await rm(mount, { recursive: true, force: true })
      await kube.close()
      if (dbPool) await endPoolAndWaitForClients(dbPool)
      testDb.pool = undefined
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

  const db = (): DbClient => ({ query: (text, values) => dbPool.query(text, values) })
  const seedUser = (): Promise<TeamUnionUser> => seedTeamUnionUser(db(), operator)

  async function get(
    sessionToken: string,
    contextId: string,
    path = '',
    delegation?: string | string[]
  ) {
    const pending = request(app)
      .get(`/api/v1/external/contexts/${contextId}/shared-filesystems${path}`)
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': sessionToken,
      })
    if (delegation !== undefined) {
      pending.set(WORKFLOW_ACTION_DELEGATION_HEADER, delegation as string)
    }
    const response = await pending
    return { status: response.status, body: response.body as unknown }
  }

  it.each(Object.keys(UNION_SESSIONS))(
    '%s lists those of the direct Contexts and of every active team, and no other',
    async name => {
      const sessionToken = await UNION_SESSIONS[name]!(await seedUser())
      const answers: Record<string, unknown> = {}
      for (const contextId of Object.values(UNION_CONTEXTS)) {
        answers[contextId] = await get(sessionToken, contextId)
      }
      expect(answers).toEqual(
        Object.fromEntries(
          Object.values(UNION_CONTEXTS).map(contextId => [
            contextId,
            REACHED.includes(contextId) ? LISTED : FORBIDDEN,
          ])
        )
      )
    }
  )

  it('reads the Contexts of the user once and lists those of Kubernetes once per request', async () => {
    const sessionToken = await issueV2Session(await seedUser())
    testDb.queries.length = 0
    kube.requests.length = 0

    expect(await get(sessionToken, UNION_CONTEXTS.teamB)).toEqual(LISTED)

    expect(testDb.queries.filter(text => text === CONTEXTS_OF_USER_SQL)).toHaveLength(1)
    expect(
      kube.requests.filter(({ plural, name }) => plural === 'contexts' && name === null)
    ).toHaveLength(1)
  })

  describe('file proxy', () => {
    const LISTING = `/${SFS}/proxy/v1/files?path=.`
    const DOWNLOAD = `/${SFS}/proxy/v1/files/download?path=notes.txt`

    /** The Contexts that the reference model says that the user reaches, from the rows alone. */
    async function unionOf(userId: string): Promise<Set<string>> {
      const rows = async (sql: string) => (await dbPool.query(sql)).rows as unknown
      return referenceContextsOf(
        {
          users: await rows('SELECT id::text AS id, lifecycle_state AS lifecycle FROM users'),
          teams: ((await rows('SELECT id::text AS id FROM teams')) as Array<{ id: string }>).map(
            ({ id }) => id
          ),
          memberships: await rows(
            `SELECT team_id::text AS "teamId", user_id::text AS "userId", status,
                    (extract(epoch FROM created_at) * 1000000)::float8 AS "joinedAtUs"
               FROM team_members`
          ),
          userContexts: await rows(
            'SELECT user_id::text AS "userId", context_id AS "contextId" FROM user_contexts'
          ),
          teamContexts: await rows(
            'SELECT team_id::text AS "teamId", context_id AS "contextId" FROM team_contexts'
          ),
        } as ContextAccessState,
        userId
      )
    }

    it.each(Object.keys(UNION_SESSIONS))(
      '%s reads the files of the Contexts of the union, and of no other',
      async name => {
        const user = await seedUser()
        const sessionToken = await UNION_SESSIONS[name]!(user)
        const union = await unionOf(user.userId)
        const contexts = Object.values(UNION_CONTEXTS).filter(
          contextId => contextId !== UNION_CONTEXTS.directButDeleted
        )
        expect(contexts.filter(contextId => union.has(contextId))).toEqual(REACHED)

        for (const contextId of contexts) {
          wfcRequests.length = 0
          const listing = await get(sessionToken, contextId, LISTING)
          const download = await get(sessionToken, contextId, DOWNLOAD)
          if (!union.has(contextId)) {
            expect([listing, download]).toEqual([FORBIDDEN, FORBIDDEN])
            expect(wfcRequests).toEqual([])
            continue
          }
          expect(listing).toMatchObject({
            status: 200,
            body: { ok: true, data: { entries: [{ name: 'notes.txt', kind: 'file' }] } },
          })
          expect({ status: download.status, text: String(download.body) }).toEqual({
            status: 200,
            text: NOTES,
          })
          expect(wfcRequests.map(({ url }) => url)).toEqual([
            '/v1/files?path=.',
            '/v1/files/download?path=notes.txt',
          ])
          for (const { claims } of wfcRequests) {
            expect(claims).toMatchObject({
              sub: user.email,
              sharedFileSystem: SFS,
              scopes: ['files:read'],
            })
            expect(claims).not.toHaveProperty('actionAuthority')
          }
        }
      }
    )

    it('refuses any session that presents a delegation, even a valid one', async () => {
      const user = await seedUser()
      const [v1, v2] = [await issueV1Session(user, user.teamA), await issueV2Session(user)]
      const contextId = UNION_CONTEXTS.direct
      const [contexts, shared] = [config.contextsNamespace, config.sharedFilesystemsNamespace]
      const delegation = await issueActionDelegation({
        app,
        gateway,
        session: v2,
        action: {
          operationId: 'shared_filesystem.read',
          resource: { type: 'shared_filesystem', logicalId: `${shared}/${SFS}` },
          target: {
            sharedFileSystemNamespace: shared,
            sharedFileSystemName: SFS,
            relationshipInstanceId: relationshipInstanceId([
              'context',
              `${contexts}/${contextId}`,
              'sfs',
              `${shared}/${SFS}`,
              '/docs',
            ]),
            canonicalRelativePath: 'notes.txt',
          },
        },
        issuing: actions.issuing,
      })
      // The counter sees the authorizer: issuing and checking the delegation used it.
      expect(actions.authorizations).toBeGreaterThan(0)
      actions.authorizations = 0
      wfcRequests.length = 0
      for (const sessionToken of [v1, v2]) {
        for (const presented of [delegation, '', [delegation, delegation], 'not a delegation']) {
          expect(await get(sessionToken, contextId, DOWNLOAD, presented)).toEqual({
            status: 400,
            body: { error: 'invalid_action_delegation' },
          })
        }
        // The refusal of the route itself comes first.
        expect(await get(sessionToken, UNION_CONTEXTS.none, DOWNLOAD, delegation)).toEqual(
          FORBIDDEN
        )
        expect(await get(sessionToken, contextId, '', delegation)).toEqual(LISTED)
      }
      expect(wfcRequests).toEqual([])
      expect(actions.authorizations).toBe(0)
    })
  })

  describe('failures of the Contexts read', () => {
    it.each(['', `/${SFS}/proxy/v1/files`])(
      'answers 503 authority_unavailable when the database refuses the connection (path "%s")',
      async path => {
        const user = await seedUser()
        const sessionToken = await issueV1Session(user, null)
        // A port that was free a moment ago: nothing listens on it.
        const probe = createServer().listen(0, '127.0.0.1')
        await once(probe, 'listening')
        const { port } = probe.address() as AddressInfo
        await new Promise(resolve => probe.close(resolve))
        const refused = new Pool({ host: '127.0.0.1', port })
        testDb.rerouted = { text: CONTEXTS_OF_USER_SQL, pool: refused }
        try {
          expect(await get(sessionToken, UNION_CONTEXTS.direct, path)).toEqual({
            status: 503,
            body: { error: 'authority_unavailable' },
          })
        } finally {
          await endPoolAndWaitForClients(refused)
        }
      }
    )

    it('answers 500 for a database error that is not an outage', async () => {
      const user = await seedUser()
      const sessionToken = await issueV1Session(user, null)
      await dbPool.query('ALTER TABLE team_contexts RENAME TO team_contexts_away')
      try {
        const answer = await get(sessionToken, UNION_CONTEXTS.direct)
        expect(answer.status).toBe(500)
        expect(answer.body).toMatchObject({ error: 'Internal Server Error' })
      } finally {
        await dbPool.query('ALTER TABLE team_contexts_away RENAME TO team_contexts')
      }
    })
  })
})
