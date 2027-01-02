/**
 * The access catalog of a user, through its route, against a real Postgres and
 * the real gateway: what each section contains and through which team, with every
 * kind of session; that only the documented fields leave; the status of OAuth
 * accounts, held equal to the reader of the connectors panel; and what it costs.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.externalAccess.catalog.realPostgres.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { makeHostSubjectId } from '../src/gfs/hostSubject.js'
import type { K8sGateway } from '../src/k8s.js'
import { deriveOAuthEncryptionKey } from '../src/oauth/encryption.js'
import { bootstrapSharedOAuthGrant, upsertOAuthGrant } from '../src/oauth/store.js'
import type { AccessCatalog } from '../src/services/access/accessCatalog.js'
import { resolveConnectorsForAgents } from '../src/services/access/mcpInvocable.js'
import { setTeamAgents, setUserAgents } from '../src/services/directory/agentAccess.js'
import { setUserContexts } from '../src/services/directory/contextAccess.js'
import { setWorkflowGrants } from '../src/services/directory/workflowGrants.js'
import { WORKFLOW_RUN_ID_LABEL } from '../src/services/workflows/workflowRecipeAccessService.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import { bakedOAuth } from './fixtures/legacyOAuthGrant.js'
import {
  type TeamUnionUser,
  UNION_CONTEXTS,
  UNION_HOSTS,
  UNION_RECIPES,
  UNION_SESSIONS,
  grantUnionRecipes,
  issueV1Session,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import { catalogCluster, neverAnswers } from './helpers/accessCatalogCluster.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({
  pool: undefined as import('pg').Pool | undefined,
  queries: [] as string[],
  fail: null as { text: RegExp; error: Error } | null,
  inFlight: new Set<Promise<unknown>>(),
}))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  const pool = {
    query: (text: string, values?: unknown[]) => {
      testDb.queries.push(text)
      if (testDb.fail?.text.test(text)) return Promise.reject(testDb.fail.error)
      const result = current().query(text, values)
      testDb.inFlight.add(result)
      const settled = () => void testDb.inFlight.delete(result)
      result.then(settled, settled)
      return result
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

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const NS = config.sandboxNamespace
const ENCRYPTION_KEY = deriveOAuthEncryptionKey(config.oauthEncryptionKey)
const NOT_REQUESTED = { status: 'not_requested' }
type Sections = AccessCatalog['sections']

describeRealPostgres('GET /external/access/catalog (real Postgres)', () => {
  const database = `control_api_access_catalog_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const cluster = catalogCluster(kube)
  let adminPool: Pool
  let dbPool: Pool
  let operator: string
  let gateway: K8sGateway
  let app: Express

  const db = (): DbClient => ({ query: (text, values) => dbPool.query(text, values) })

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    await kube.start()

    // Each Host uses a Context of its own way of being reached, which enables a
    // server named after it; nobody is granted `ctx-hosts-only` itself.
    for (const name of Object.values(UNION_CONTEXTS)) {
      if (name !== UNION_CONTEXTS.directButDeleted) await cluster.context(name, [`srv-${name}`])
    }
    await cluster.context('ctx-hosts-only', ['srv-ctx-hosts-only'])
    for (const name of [...Object.values(UNION_CONTEXTS), 'ctx-hosts-only']) {
      cluster.server(`srv-${name}`)
    }
    await cluster.host(UNION_HOSTS.direct, 'ctx-hosts-only')
    await cluster.host(UNION_HOSTS.teamA, UNION_CONTEXTS.teamA)
    await cluster.host(UNION_HOSTS.teamB, UNION_CONTEXTS.teamB)
    await cluster.host(UNION_HOSTS.bothTeams, UNION_CONTEXTS.teamA)
    await cluster.host(UNION_HOSTS.formerTeam, UNION_CONTEXTS.formerTeam)
    await cluster.host(UNION_HOSTS.none, UNION_CONTEXTS.none)
    for (const name of Object.values(UNION_RECIPES)) {
      if (name === UNION_RECIPES.directButDeleted) continue
      cluster.recipe(name, { spec: { ui: { workloadRef: 'web', port: 8080 } } })
    }
    gateway = gatewayTo(kube)
    app = createApp(gateway)
  }, 120_000)

  afterAll(async () => {
    try {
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

  afterEach(() => {
    kube.resetAnswers()
    testDb.fail = null
  })

  const get = (session: string, query = '') =>
    request(app)
      .get(`/api/v1/external/access/catalog${query}`)
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': session,
      })

  async function catalogOf(session: string, query = ''): Promise<AccessCatalog> {
    const response = await get(session, query)
    expect(response.status, response.text).toBe(200)
    return response.body as AccessCatalog
  }

  function itemsOf<K extends keyof Sections>(catalog: AccessCatalog, section: K) {
    const found = catalog.sections[section]
    if (!('items' in found)) throw new Error(`${section}: ${JSON.stringify(found)}`)
    return found.items as Extract<Sections[K], { status: 'ok' }>['items']
  }

  async function seedUnionUser(): Promise<TeamUnionUser> {
    const user = await seedTeamUnionUser(db(), operator)
    await grantUnionRecipes(user, operator)
    return user
  }

  /** A user with direct grants only, and a session of theirs. */
  async function seedDirectUser(
    grants: { agents?: string[]; contexts?: string[]; recipes?: string[] } = {}
  ) {
    const userId = await seedActiveMember(db(), grants)
    for (const recipe of grants.recipes ?? []) {
      await setWorkflowGrants(NS, recipe, [], operator)
      await setWorkflowGrants(NS, recipe, [userId], operator)
    }
    const { rows } = await dbPool.query('SELECT email FROM users WHERE id = $1', [userId])
    const user = { userId, email: (rows[0] as { email: string }).email }
    return { ...user, session: await issueV2Session(user) }
  }

  describe('what a user reaches', () => {
    const DIRECT = { direct: true, teams: [] }
    const via = (...teams: string[]) => ({
      direct: false,
      teams: teams.map(teamId => ({ teamId })),
    })

    /** The whole answer for a user of `seedUnionUser`. */
    async function expectedFor({ teamA, teamB }: TeamUnionUser) {
      const { rows } = await dbPool.query(
        `SELECT id::text AS id, name FROM teams WHERE id = ANY($1::uuid[])
          ORDER BY LOWER(name), name, id`,
        [[teamA, teamB]]
      )
      const host = (name: string, contextRef: string, access: object) => ({
        name,
        displayName: name,
        contextRef,
        gfsSubject: { type: 'host', id: makeHostSubjectId('1st', config.hostsNamespace, name) },
        access,
      })
      const context = (id: string, access: object) => ({ id, displayName: null, access })
      const connector = (contextRef: string) => ({
        contextRef,
        name: `srv-${contextRef}`,
        status: 'no_oauth',
        invocable: true,
        canConnect: false,
      })
      const recipes: Array<[string, object]> = [
        [UNION_RECIPES.bothTeams, via(teamA, teamB)],
        [UNION_RECIPES.direct, DIRECT],
        [UNION_RECIPES.teamA, via(teamA)],
        [UNION_RECIPES.teamB, via(teamB)],
      ]
      return {
        teams: rows,
        sections: {
          hosts: {
            status: 'ok',
            items: [
              host(UNION_HOSTS.bothTeams, UNION_CONTEXTS.teamA, via(teamA, teamB)),
              host(UNION_HOSTS.direct, 'ctx-hosts-only', DIRECT),
              host(UNION_HOSTS.teamA, UNION_CONTEXTS.teamA, via(teamA)),
              host(UNION_HOSTS.teamB, UNION_CONTEXTS.teamB, via(teamB)),
            ],
          },
          contexts: {
            status: 'ok',
            items: [
              context(UNION_CONTEXTS.bothTeams, via(teamA, teamB)),
              context(UNION_CONTEXTS.direct, DIRECT),
              context(UNION_CONTEXTS.teamA, via(teamA)),
              context(UNION_CONTEXTS.teamB, via(teamB)),
            ],
          },
          connectors: {
            status: 'ok',
            items: ['ctx-hosts-only', UNION_CONTEXTS.teamA, UNION_CONTEXTS.teamB].map(connector),
          },
          apps: {
            status: 'ok',
            items: recipes.map(([name, access]) => ({
              appRef: `${NS}/${name}`,
              defaultPath: '/',
              phase: null,
              ready: false,
              updatedAt: null,
              access,
            })),
          },
          workflows: {
            status: 'ok',
            items: recipes.map(([name, access]) => ({
              namespace: NS,
              name,
              phase: null,
              createdAt: null,
              triggerableByUser: false,
              access,
            })),
          },
        },
      }
    }

    it.each(Object.keys(UNION_SESSIONS))(
      '%s gets what is granted directly and to every active team, and nothing else',
      async name => {
        const user = await seedUnionUser()
        const catalog = await catalogOf(await UNION_SESSIONS[name]!(user))
        expect(catalog).toEqual(await expectedFor(user))
      }
    )

    it('takes nothing from the request but the sections', async () => {
      const user = await seedUnionUser()
      const other = await seedDirectUser({ agents: [UNION_HOSTS.none] })
      const session = await issueV1Session(user, user.teamA)
      const query = `?teamId=${user.teamC}&userId=${other.userId}&forUser=${other.userId}`
      const response = await get(session, query).set({ 'x-team-id': user.teamC })
      expect(response.body).toEqual(await expectedFor(user))
    })

    it('names only the teams of the sections it returns', async () => {
      const user = await seedTeamUnionUser(db(), operator)
      await dbPool.query('DELETE FROM team_agents WHERE team_id = $1', [user.teamB])
      const session = await issueV2Session(user)
      const teamsOf = async (sections: string) =>
        (await catalogOf(session, `?sections=${sections}`)).teams.map(({ id }) => id).sort()
      expect(await teamsOf('hosts')).toEqual([user.teamA])
      expect(await teamsOf('contexts')).toEqual([user.teamA, user.teamB].sort())
      expect(await teamsOf('connectors')).toEqual([])
      expect(await teamsOf('apps')).toEqual([])
    })

    it('leaves out what a team loses, at the next request', async () => {
      const user = await seedUnionUser()
      const session = await issueV2Session(user)
      await setTeamAgents(user.teamB, [], operator)
      const hosts = itemsOf(await catalogOf(session), 'hosts')
      expect(hosts.map(({ name, access }) => [name, access])).toEqual([
        [UNION_HOSTS.bothTeams, via(user.teamA)],
        [UNION_HOSTS.direct, DIRECT],
        [UNION_HOSTS.teamA, via(user.teamA)],
      ])
    })

    it('is empty, and reads nothing from Kubernetes, for a user without grants', async () => {
      const { session } = await seedDirectUser()
      kube.requests.length = 0
      const empty = { status: 'ok', items: [] }
      expect(await catalogOf(session)).toEqual({
        teams: [],
        sections: {
          hosts: empty,
          contexts: empty,
          connectors: empty,
          apps: empty,
          workflows: empty,
        },
      })
      expect(kube.requests).toEqual([])
    })

    it('needs a session', async () => {
      expect((await get('')).status).toBe(401)
      expect((await get('not-a-session')).status).toBe(401)
    })

    it.each(['?sections=', '?sections=hosts,', '?sections=agents', '?sections=apps&sections=apps'])(
      '400 for %s',
      async query => {
        const response = await get((await seedDirectUser()).session, query)
        expect({ status: response.status, body: response.body }).toEqual({
          status: 400,
          body: { error: 'invalid_sections' },
        })
      }
    )
  })

  describe('which resources are shown', () => {
    it('hides Hosts that are disabled, being deleted, or of another namespace', async () => {
      await cluster.host('host-disabled', 'ctx-none', { spec: { enabled: false } })
      const deleting = { metadata: { deletionTimestamp: '2026-12-01T00:00:00Z' } }
      await cluster.host('host-deleting', 'ctx-none', deleting)
      await cluster.host('host-foreign', 'ctx-none', { metadata: { namespace: 'elsewhere' } })
      await cluster.host('host-plain', 'ctx-none')
      const { session } = await seedDirectUser({
        agents: ['host-disabled', 'host-deleting', 'host-foreign', 'host-plain', 'host-gone'],
      })
      const { hosts } = (await catalogOf(session)).sections
      expect(hosts).toMatchObject({ status: 'ok', items: [{ name: 'host-plain' }] })
      expect((hosts as { items: unknown[] }).items).toHaveLength(1)
    })

    it('finds a Context by its name or its alias, unless it is being deleted', async () => {
      const deletionTimestamp = '2026-12-01T00:00:00Z'
      await cluster.context('ctx-named', [], { spec: { displayName: 'Named' } })
      await cluster.context('ctx-aliased', [], {
        spec: { contextId: 'Old Alias', displayName: 'Aliased' },
      })
      // Its alias is the name of another one, which wins.
      await cluster.context('ctx-a-impostor', [], {
        spec: { contextId: 'ctx-named', displayName: 'Impostor' },
      })
      await cluster.context('ctx-going', [], { metadata: { deletionTimestamp } })
      const { session } = await seedDirectUser({
        contexts: ['ctx-named', 'Old Alias', 'ctx-going', 'ctx-missing'],
      })
      expect(itemsOf(await catalogOf(session), 'contexts')).toEqual([
        { id: 'Old Alias', displayName: 'Aliased', access: DIRECT_ACCESS },
        { id: 'ctx-named', displayName: 'Named', access: DIRECT_ACCESS },
      ])
    })

    it('shows a recipe without a UI as a workflow only, and no child recipe of a run', async () => {
      cluster.recipe('recipe-plain')
      cluster.recipe('recipe-ui', { spec: { ui: { workloadRef: 'web', port: 8080 } } })
      cluster.recipe('recipe-child', {
        metadata: { labels: { [WORKFLOW_RUN_ID_LABEL]: 'run-1' } },
        spec: { ui: { workloadRef: 'web', port: 8080 } },
      })
      const { session } = await seedDirectUser({
        recipes: ['recipe-plain', 'recipe-ui', 'recipe-child'],
      })
      const catalog = await catalogOf(session)
      expect(itemsOf(catalog, 'apps').map(({ appRef }) => appRef)).toEqual([`${NS}/recipe-ui`])
      expect(itemsOf(catalog, 'workflows').map(({ name }) => name)).toEqual([
        'recipe-plain',
        'recipe-ui',
      ])
    })

    it('shows the servers the live Contexts of the Hosts enable, disabled or not', async () => {
      const url = 'https://mcp.example.com/mcp'
      cluster.server('srv-on')
      cluster.server('srv-off', { enabled: false })
      cluster.server('srv-static', { auth: { type: 'bearer' } })
      cluster.server('srv-no-url', { transport: { type: 'streamableHttp' } })
      cluster.server('srv-stdio', { transport: { type: 'stdio' } })
      cluster.server('srv-elsewhere', { transport: { type: 'streamableHttp', url } })
      await cluster.context('ctx-many', [
        'srv-on',
        'srv-off',
        'srv-static',
        'srv-no-url',
        'srv-stdio',
        'srv-gone',
        ' srv-elsewhere',
      ])
      await cluster.context('ctx-unused', ['srv-elsewhere'])
      await cluster.context('ctx-dying', ['srv-elsewhere'], {
        metadata: { deletionTimestamp: '2026-12-01T00:00:00Z' },
      })
      await cluster.host('host-many', 'ctx-many')
      await cluster.host('host-many-2', 'ctx-many')
      await cluster.host('host-dying-ctx', 'ctx-dying')
      await cluster.host('host-no-ctx', '')
      const { session } = await seedDirectUser({
        agents: ['host-many', 'host-many-2', 'host-dying-ctx', 'host-no-ctx'],
        contexts: ['ctx-unused'],
      })
      const catalog = await catalogOf(session)
      const base = { contextRef: 'ctx-many', status: 'no_oauth', canConnect: false }
      expect(itemsOf(catalog, 'connectors')).toEqual([
        { ...base, name: 'srv-no-url', invocable: false },
        { ...base, name: 'srv-off', invocable: false },
        { ...base, name: 'srv-on', invocable: true },
        { ...base, name: 'srv-static', authKind: 'static', invocable: false },
        { ...base, name: 'srv-stdio', invocable: true },
      ])
      expect(itemsOf(catalog, 'hosts').map(host => [host.name, host.contextRef])).toEqual([
        ['host-dying-ctx', 'ctx-dying'],
        ['host-many', 'ctx-many'],
        ['host-many-2', 'ctx-many'],
        ['host-no-ctx', null],
      ])
    })
  })

  const DIRECT_ACCESS = { direct: true, teams: [] }

  it('lets out the documented fields only, whatever the resources hold', async () => {
    const LEAK = 'LEAK'
    const secretRef = { name: `${LEAK}-secret-name`, key: `${LEAK}-secret-key` }
    const labels = { note: `${LEAK}-label` }
    const env = [
      { name: `${LEAK}-ENV`, value: `${LEAK}-value`, valueFrom: { secretKeyRef: secretRef } },
    ]
    cluster.server('srv-full', {
      description: `${LEAK}-description`,
      image: `${LEAK}-image`,
      enabled: true,
      env,
      envSecret: secretRef,
      transport: { type: 'streamableHttp', url: `https://${LEAK}-address.example.com/mcp` },
      auth: { type: 'oauth', secretRef },
      oauth: {
        ...bakedOAuth('google', 'user'),
        id: `${LEAK}-client-id`,
        clientSecretRef: secretRef,
        scopes: [`${LEAK}-scope`],
      },
    })
    await cluster.context('ctx-full', ['srv-full'], {
      metadata: { labels },
      spec: {
        displayName: 'Full context',
        description: `${LEAK}-description`,
        mcpServers: ['srv-full', `${LEAK}-other-server`],
        sharedFileSystems: [{ name: `${LEAK}-sfs`, mountPath: `/${LEAK}` }],
      },
    })
    await cluster.host('host-full', 'ctx-full', {
      metadata: { labels },
      spec: {
        host: 'Full host',
        model: { provider: `${LEAK}-provider`, name: `${LEAK}-model` },
        systemPrompt: `${LEAK}-prompt`,
        image: `${LEAK}-image`,
        env,
      },
    })
    cluster.recipe('recipe-full', {
      metadata: { labels, creationTimestamp: '2026-01-01T00:00:00Z' },
      spec: {
        description: `${LEAK}-description`,
        workloads: [{ id: 'web', image: `${LEAK}-image`, port: 8080, env }],
        ui: {
          workloadRef: `${LEAK}-workload`,
          port: 8080,
          title: 'Full app',
          icon: 'data:image/png;base64,AA==',
          defaultPath: '/start',
        },
        triggers: { onDemand: { allowedActors: ['user'] } },
        oauthClients: [{ id: `${LEAK}-client`, clientSecretRef: secretRef }],
      },
      status: {
        phase: ' Active ',
        lastReconciledAt: '2026-02-02T00:00:00Z',
        workloadInstances: { web: `${LEAK}-service` },
        message: `${LEAK}-message`,
      },
    })
    const { session } = await seedDirectUser({
      agents: ['host-full'],
      contexts: ['ctx-full'],
      recipes: ['recipe-full'],
    })

    const response = await get(session)
    expect(response.text).not.toContain(LEAK)
    expect(response.body).toEqual({
      teams: [],
      sections: {
        hosts: {
          status: 'ok',
          items: [
            {
              name: 'host-full',
              displayName: 'Full host',
              contextRef: 'ctx-full',
              gfsSubject: {
                type: 'host',
                id: makeHostSubjectId('1st', config.hostsNamespace, 'host-full'),
              },
              access: DIRECT_ACCESS,
            },
          ],
        },
        contexts: {
          status: 'ok',
          items: [{ id: 'ctx-full', displayName: 'Full context', access: DIRECT_ACCESS }],
        },
        connectors: {
          status: 'ok',
          items: [
            {
              contextRef: 'ctx-full',
              name: 'srv-full',
              provider: 'google',
              authKind: 'oauth-user',
              grantScope: 'user',
              status: 'requires_setup',
              invocable: true,
              canConnect: true,
            },
          ],
        },
        apps: {
          status: 'ok',
          items: [
            {
              appRef: `${NS}/recipe-full`,
              title: 'Full app',
              icon: 'data:image/png;base64,AA==',
              defaultPath: '/start',
              phase: ' Active ',
              ready: true,
              updatedAt: '2026-02-02T00:00:00Z',
              access: DIRECT_ACCESS,
            },
          ],
        },
        workflows: {
          status: 'ok',
          items: [
            {
              namespace: NS,
              name: 'recipe-full',
              phase: ' Active ',
              createdAt: '2026-01-01T00:00:00Z',
              triggerableByUser: true,
              access: DIRECT_ACCESS,
            },
          ],
        },
      },
    })
  })

  it('dates an app by its creation until it is reconciled', async () => {
    cluster.recipe('recipe-new', {
      metadata: { creationTimestamp: '2026-01-01T00:00:00Z' },
      spec: { ui: { workloadRef: 'web', port: 8080 } },
      status: { phase: 'pending' },
    })
    const { session } = await seedDirectUser({ recipes: ['recipe-new'] })
    expect(itemsOf(await catalogOf(session), 'apps')).toMatchObject([
      { phase: 'pending', ready: false, updatedAt: '2026-01-01T00:00:00Z' },
    ])
  })

  it.each<[string, object | undefined, boolean]>([
    ['no trigger', undefined, false],
    ['no allowed actors', {}, true],
    ['an empty list of them', { allowedActors: [] }, true],
    ['the user among them', { allowedActors: ['autonomous', 'user'] }, true],
    ['only others', { allowedActors: ['autonomous'] }, false],
    ['only unknown ones', { allowedActors: ['somebody'] }, false],
  ])('says whether the user may trigger a recipe with %s, as the trigger does', async (...row) => {
    const [, onDemand, expected] = row
    const name = `recipe-trigger-${randomUUID()}`
    cluster.recipe(name, { spec: { triggers: onDemand ? { onDemand } : {} } })
    const user = await seedDirectUser({ recipes: [name] })
    const [workflow] = itemsOf(await catalogOf(user.session, '?sections=workflows'), 'workflows')
    const answer = await request(app)
      .post(`/api/v1/external/workflows/${NS}/${name}/trigger`)
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': await issueV1Session(user, null),
        'idempotency-key': randomUUID(),
      })
      .send({})
    expect([workflow!.triggerableByUser, answer.status]).toEqual(
      expected ? [true, 201] : [false, onDemand ? 403 : 400]
    )
  })

  describe('status of the OAuth accounts', () => {
    const CTX = 'ctx-accounts'
    const OTHER_CTX = 'ctx-accounts-other'
    const uids = new Map<string, string>()
    let user: Awaited<ReturnType<typeof seedDirectUser>>

    beforeAll(async () => {
      user = await seedDirectUser()
      const stranger = await seedActiveMember(db(), {})
      const names: string[] = []
      const oauthServer = (name: string, scope: 'user' | 'context', provider = 'google') => {
        names.push(name)
        uids.set(
          name,
          cluster.server(name, { auth: { type: 'oauth' }, oauth: bakedOAuth(provider, scope) })
        )
      }
      const seed = async (
        name: string,
        scope: 'user' | 'context',
        { crUid, of }: { crUid?: string; of?: string }
      ) => {
        const grant = {
          ownerKind: 'mcpserver' as const,
          recipeNamespace: config.mcpServersNamespace,
          recipeName: name,
          oauthClientId: String(bakedOAuth('google', scope).id),
          provider: 'google',
          accessToken: 'AT',
          ...(crUid ? { crUid } : {}),
        }
        await (scope === 'user'
          ? upsertOAuthGrant(db(), ENCRYPTION_KEY, {
              ...grant,
              grantKind: 'user',
              userId: of ?? user.userId,
            })
          : bootstrapSharedOAuthGrant(db(), ENCRYPTION_KEY, {
              ...grant,
              contextId: of ?? CTX,
              bootstrappedByUserId: stranger,
            }))
      }
      for (const scope of ['user', 'context'] as const) {
        const name = (what: string) => `acc-${scope}-${what}`
        oauthServer(name('current'), scope)
        await seed(name('current'), scope, { crUid: uids.get(name('current')) })
        oauthServer(name('reinstalled'), scope)
        await seed(name('reinstalled'), scope, { crUid: randomUUID() })
        oauthServer(name('unsealed'), scope)
        await seed(name('unsealed'), scope, {})
        oauthServer(name('unsealed-other'), scope, 'slack')
        await seed(name('unsealed-other'), scope, {})
        oauthServer(name('of-another'), scope)
        await seed(name('of-another'), scope, {
          crUid: uids.get(name('of-another')),
          of: scope === 'user' ? stranger : OTHER_CTX,
        })
        oauthServer(name('none'), scope)
      }
      cluster.server('acc-static', { auth: { type: 'bearer' } })
      // An oauth block that its auth type does not use, with an account to be found.
      const unused = cluster.server('acc-unused-block', {
        auth: { type: 'none' },
        oauth: bakedOAuth('google', 'user'),
      })
      await seed('acc-unused-block', 'user', { crUid: unused })
      await cluster.context(CTX, [...names, 'acc-static', 'acc-unused-block'])
      await cluster.context(OTHER_CTX, names)
      await cluster.host('host-accounts', CTX)
      await cluster.host('host-accounts-other', OTHER_CTX)
      await setUserAgents(user.userId, ['host-accounts', 'host-accounts-other'], operator)
    }, 60_000)

    const statuses = (items: Array<{ contextRef: string; name: string; status: string }>) =>
      Object.fromEntries(items.map(c => [`${c.contextRef}/${c.name}`, c.status]))

    it('is the one of the connectors panel, pair by pair', async () => {
      const panel = await resolveConnectorsForAgents(
        gateway,
        {
          mcpServersNamespace: config.mcpServersNamespace,
          contextsNamespace: config.contextsNamespace,
          hostsNamespace: config.hostsNamespace,
          agentNames: ['host-accounts', 'host-accounts-other'],
          userId: user.userId,
        },
        db()
      )
      const expected = statuses(
        panel.flatMap(agent => agent.connectors.map(c => ({ ...c, contextRef: agent.contextRef! })))
      )
      const found = statuses(itemsOf(await catalogOf(user.session), 'connectors'))
      expect(found).toEqual(expected)

      const connected = Object.keys(found).filter(pair => found[pair] === 'authorized')
      expect(connected.sort()).toEqual(
        [
          `${CTX}/acc-context-current`,
          `${CTX}/acc-context-unsealed`,
          `${CTX}/acc-user-current`,
          `${CTX}/acc-user-unsealed`,
          `${OTHER_CTX}/acc-context-of-another`,
          `${OTHER_CTX}/acc-user-current`,
          `${OTHER_CTX}/acc-user-unsealed`,
        ].sort()
      )
    })

    it('is unknown when the accounts cannot be read, only for the servers that need one', async () => {
      const healthy = await catalogOf(user.session)
      testDb.fail = { text: /unnest\(\$1::text\[\]/, error: new Error('accounts unavailable') }
      const catalog = await catalogOf(user.session)
      expect(catalog).toEqual({
        ...healthy,
        sections: {
          ...healthy.sections,
          connectors: {
            status: 'partial',
            items: itemsOf(healthy, 'connectors').map(item => ({
              ...item,
              status: item.status === 'no_oauth' ? 'no_oauth' : 'unknown',
            })),
            errors: [{ code: 'grant_status_unavailable' }],
          },
        },
      })
      expect(new Set(itemsOf(catalog, 'connectors').map(({ status }) => status))).toEqual(
        new Set(['no_oauth', 'unknown'])
      )
    })
  })

  describe('cost', () => {
    const LISTED = ['contexts', 'mcpservers', 'workflowrecipes']

    async function costOf(session: string, query = '') {
      kube.requests.length = 0
      testDb.queries.length = 0
      await catalogOf(session, query)
      const reads: Record<string, number> = {}
      for (const { plural, name } of kube.requests) {
        const read = `${name ? 'GET' : 'LIST'} ${plural}`
        reads[read] = (reads[read] ?? 0) + 1
      }
      return { reads, queries: [...testDb.queries] }
    }

    it.each([1, 5, 20])('one GET per Host and the rest fixed, with %i of each', async count => {
      const names = (what: string) =>
        Array.from({ length: count }, (_, i) => `cost-${count}-${what}-${i}`)
      for (const [i, name] of names('ctx').entries()) {
        const server = `cost-${count}-srv-${i}`
        cluster.server(server, { auth: { type: 'oauth' }, oauth: bakedOAuth('google', 'user') })
        await cluster.context(name, [server])
        await cluster.host(names('host')[i]!, name)
        cluster.recipe(names('recipe')[i]!, { spec: { ui: { workloadRef: 'web', port: 8080 } } })
      }
      const { session, userId } = await seedDirectUser({
        agents: names('host'),
        contexts: names('ctx'),
        recipes: names('recipe'),
      })
      const nobody = await seedDirectUser()

      const { reads, queries } = await costOf(session)
      expect(reads).toEqual({
        'GET hosts': count,
        ...Object.fromEntries(LISTED.map(plural => [`LIST ${plural}`, 1])),
      })
      // What a user without anything costs, the session included, plus the accounts.
      expect(queries).toHaveLength((await costOf(nobody.session)).queries.length + 1)
      expect(itemsOf(await catalogOf(session), 'connectors')).toHaveLength(count)

      const apps = await costOf(session, '?sections=apps')
      expect(apps.reads).toEqual({ 'LIST workflowrecipes': 1 })
      expect(
        apps.queries.filter(text => /user_agents|user_contexts|oauth_grants/.test(text))
      ).toEqual([])
      const catalog = await catalogOf(session, '?sections=apps')
      expect(itemsOf(catalog, 'apps')).toHaveLength(count)
      const { apps: _asked, ...others } = catalog.sections
      expect(Object.values(others)).toEqual(Array(4).fill(NOT_REQUESTED))
      await setUserContexts(userId, [], operator)
    })

    it.each([
      ['hosts', { 'GET hosts': 1 }],
      ['contexts', { 'LIST contexts': 1 }],
      ['connectors', { 'GET hosts': 1, 'LIST contexts': 1, 'LIST mcpservers': 1 }],
      ['workflows', { 'LIST workflowrecipes': 1 }],
    ])('reads for %s only what it needs', async (section, reads) => {
      const { session } = await seedDirectUser({
        agents: [UNION_HOSTS.none],
        contexts: [UNION_CONTEXTS.none],
        recipes: [UNION_RECIPES.none],
      })
      expect((await costOf(session, `?sections=${section}`)).reads).toEqual(reads)
    })

    it('reads 20 Hosts at once at most, the direct ones first, and gives up on the rest at 5 s', async () => {
      const stalled = Array.from({ length: 49 }, (_, i) => `host-stalled-${i}`)
      await cluster.host('host-zz-direct', 'ctx-none')
      for (const name of stalled) kube.answerReadOf('hosts', name, neverAnswers)
      const user = await seedTeamUnionUser(db(), operator)
      await setUserAgents(user.userId, ['host-zz-direct'], operator)
      await setTeamAgents(user.teamA, stalled, operator)
      await setTeamAgents(user.teamB, [], operator)
      const session = await issueV2Session(user)

      kube.requests.length = 0
      const startedAt = performance.now()
      const { sections } = await catalogOf(session, '?sections=hosts')
      const elapsedMs = performance.now() - startedAt
      expect(sections.hosts).toMatchObject({
        status: 'partial',
        items: [{ name: 'host-zz-direct' }],
        errors: [{ code: 'timeout' }],
      })
      // The direct one, and the 20 that never freed their place.
      expect(kube.requests).toHaveLength(21)
      expect(elapsedMs).toBeGreaterThan(4_900)
      expect(elapsedMs).toBeLessThan(9_500)
    }, 30_000)
  })

  it('does not ask for the names of the teams for a section that shows no access', async () => {
    const session = await issueV2Session(await seedUnionUser())
    const NAMES = /FROM teams t/
    const namesAsked = async (sections: string) => {
      testDb.queries.length = 0
      await catalogOf(session, `?sections=${sections}`)
      return testDb.queries.filter(text => NAMES.test(text)).length
    }
    expect(await namesAsked('connectors')).toBe(0)
    expect(await namesAsked('connectors,hosts')).toBe(1)
    expect(await namesAsked('connectors,contexts')).toBe(1)
    expect(await namesAsked('apps')).toBe(1)

    testDb.fail = { text: NAMES, error: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }
    const catalog = await catalogOf(session, '?sections=connectors')
    expect(catalog.sections.connectors.status).toBe('ok')
    expect(itemsOf(catalog, 'connectors').length).toBeGreaterThan(0)
  })

  describe('when the access of the user cannot be read', () => {
    const unavailable = { status: 503, body: { error: 'authority_unavailable' } }
    const ACCESS = [/user_agents/, /user_contexts/, /user_workflow_triggers/, /FROM teams t/]
    let session: string
    beforeAll(async () => {
      session = await issueV2Session(await seedUnionUser())
    })
    const answer = async () => {
      const { status, body } = await get(session)
      return { status, body: body as Record<string, unknown> }
    }

    it.each(ACCESS)('503 without a body when the database is down for %s', async text => {
      testDb.fail = { text, error: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }
      expect(await answer()).toEqual(unavailable)
    })

    it.each(ACCESS)('500 without a body when the query fails for %s', async text => {
      testDb.fail = { text, error: Object.assign(new Error('syntax'), { code: '42601' }) }
      const { status, body } = await answer()
      expect(status).toBe(500)
      expect(body).not.toHaveProperty('sections')
    })

    it.each([
      [
        'team_contexts',
        [/user_agents/, /user_contexts/],
        [/user_workflow_triggers/, /FROM teams t/],
      ],
      ['team_workflow_triggers', [/user_workflow_triggers/], [/FROM teams t/]],
    ])(
      '503 once a read of %s is past 5 s, and asks for nothing else when it ends',
      async (table, asked, neverAsked) => {
        const askedFor = (text: RegExp) => testDb.queries.some(query => text.test(query))
        const blocker = await dbPool.connect()
        try {
          await blocker.query('BEGIN')
          await blocker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`)
          testDb.queries.length = 0
          const startedAt = performance.now()
          expect(await answer()).toEqual(unavailable)
          const elapsedMs = performance.now() - startedAt
          expect(elapsedMs).toBeGreaterThan(4_900)
          expect(elapsedMs).toBeLessThan(9_500)
          expect(testDb.inFlight.size).toBe(1)
        } finally {
          await blocker.query('ROLLBACK')
          blocker.release()
        }
        await Promise.all(testDb.inFlight)
        // What follows the query in the request runs in the microtasks after it.
        await new Promise(resolve => setImmediate(resolve))
        expect(asked.filter(text => !askedFor(text))).toEqual([])
        expect(neverAsked.filter(askedFor)).toEqual([])
      },
      30_000
    )
  })
})
