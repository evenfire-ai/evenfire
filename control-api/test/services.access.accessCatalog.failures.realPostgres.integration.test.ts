/**
 * The state of each catalog section when the reads behind it fail: each of them
 * alone and in pairs, answered with 500, with 404, or never, for users whose
 * Hosts are all read, all gone, or the one that fails. Checked against the
 * documented rules, written here apart from the code: which reads the whole list
 * of a section depends on, which only some of its items, and what each failure
 * is called.
 *
 * The errors are those of the real gateway against a temporary Kubernetes API. The
 * cells run at once with a shorter deadline; the production one has its own tests.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/services.access.accessCatalog.failures.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import pino from 'pino'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { type AccessCatalog, readAccessCatalog } from '../src/services/access/accessCatalog.js'
import { CATALOG_SECTIONS, type CatalogSection } from '../src/services/access/catalogSections.js'
import { bakedOAuth } from './fixtures/legacyOAuthGrant.js'
import { catalogCluster, failsWith, unansweredReads } from './helpers/accessCatalogCluster.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

type Mode = 'fails' | 'not found' | 'silent'
/** The Host `host-x`, the LISTs, and the query of OAuth accounts. */
type Read = 'host' | 'contexts' | 'mcpservers' | 'workflowrecipes' | 'accounts'
type Faults = Partial<Record<Read, Mode>>
type Situation =
  | 'two hosts'
  | 'only that host'
  | 'that host and one that is gone'
  | 'hosts that are gone'

const FAULTS: Array<[Read, Mode]> = [
  ...(['host', 'contexts', 'mcpservers', 'workflowrecipes'] as const).flatMap(read =>
    (['fails', 'not found', 'silent'] as const).map((mode): [Read, Mode] => [read, mode])
  ),
  ['accounts', 'fails'],
  ['accounts', 'silent'],
]
const CELLS: Faults[] = [
  ...FAULTS.map(fault => Object.fromEntries([fault])),
  ...FAULTS.flatMap(([read, mode], i) =>
    FAULTS.slice(i + 1).flatMap(([other, otherMode]) =>
      other === read ? [] : [{ [read]: mode, [other]: otherMode }]
    )
  ),
]
const GRANTS: Record<Situation, string[]> = {
  'two hosts': ['host-x', 'host-ok'],
  'only that host': ['host-x'],
  'that host and one that is gone': ['host-x', 'host-gone'],
  'hosts that are gone': ['host-gone', 'host-gone-2'],
}
const TIMEOUT_MS = 2_000

/**
 * The cells whose every fault is reached: a user without `host-x` never reads it,
 * and the accounts are only read for servers there is something to show of.
 */
const cellsFor = (situation: Situation): Faults[] =>
  CELLS.filter(({ host, contexts, mcpservers, accounts }) => {
    const hostLeft = situation === 'two hosts' || (situation !== 'hosts that are gone' && !host)
    return (
      (!host || GRANTS[situation].includes('host-x')) &&
      (!accounts || (!contexts && !mcpservers && hostLeft))
    )
  })

/** What a section may show and say, by the documented rules. */
function expected(section: CatalogSection, situation: Situation, faults: Faults) {
  const code = (read: Read): string[] => {
    const mode = faults[read]
    if (!mode) return []
    if (read === 'accounts') return ['grant_status_unavailable']
    if (mode === 'silent') return ['timeout']
    // A Host that is not there is no failure; a list that is not there is.
    return mode === 'not found' && read === 'host' ? [] : ['source_unavailable']
  }
  const list = {
    hosts: [],
    contexts: code('contexts'),
    connectors: [...code('contexts'), ...code('mcpservers')],
    apps: code('workflowrecipes'),
    workflows: code('workflowrecipes'),
  }[section]
  const readsHosts = section === 'hosts' || section === 'connectors'
  const hosts = readsHosts && situation !== 'hosts that are gone' ? code('host') : []
  const left = !readsHosts
    ? true
    : situation === 'two hosts' || (situation !== 'hosts that are gone' && !faults.host)
  // Without a server to show, no account is needed.
  const accounts = section === 'connectors' && list.length === 0 && left ? code('accounts') : []

  const codes = [...new Set([...list, ...hosts, ...accounts])].sort()
  if (list.length > 0 || (hosts.length > 0 && !left)) return { status: 'error', codes }
  return codes.length > 0 ? { status: 'partial', codes } : { status: 'ok', codes }
}

describeRealPostgres('sections of the access catalog when reads fail (real Postgres)', () => {
  const database = `control_api_catalog_failures_${randomUUID().replace(/-/g, '')}`
  const apis = {
    healthy: new TemporaryKubernetesApi(),
    fails: new TemporaryKubernetesApi(),
    'not found': new TemporaryKubernetesApi(),
    silent: new TemporaryKubernetesApi(),
  }
  const unanswered = unansweredReads()
  let adminPool: Pool
  let dbPool: Pool
  let gateways: Record<keyof typeof apis, K8sGateway>
  const users = {} as Record<Situation | 'nothing', string>

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => dbPool.connect() })

    apis.fails.answerReads = failsWith(500)
    apis['not found'].answerReads = failsWith(404)
    apis.silent.answerReads = unanswered.answer
    for (const api of Object.values(apis)) await api.start()
    gateways = {
      healthy: gatewayTo(apis.healthy),
      fails: gatewayTo(apis.fails),
      'not found': gatewayTo(apis['not found']),
      silent: gatewayTo(apis.silent),
    }
    const cluster = catalogCluster(apis.healthy)
    for (const which of ['x', 'ok']) {
      const oauth = bakedOAuth('google', 'user')
      cluster.server(`srv-${which}`, { auth: { type: 'oauth' }, oauth })
      await cluster.context(`ctx-${which}`, [`srv-${which}`])
      await cluster.host(`host-${which}`, `ctx-${which}`)
    }
    cluster.recipe('recipe', { spec: { ui: { workloadRef: 'web', port: 8080 } } })

    const insertUser = async () => {
      const { rows } = await dbPool.query(
        'INSERT INTO users (email) VALUES ($1) RETURNING id::text AS id',
        [`${randomUUID()}@example.test`]
      )
      return (rows[0] as { id: string }).id
    }
    for (const [situation, hosts] of Object.entries(GRANTS)) {
      const userId = await insertUser()
      users[situation as Situation] = userId
      await dbPool.query(
        'INSERT INTO user_agents (user_id, agent_name) SELECT $1, unnest($2::text[])',
        [userId, hosts]
      )
      await dbPool.query("INSERT INTO user_contexts (user_id, context_id) VALUES ($1, 'ctx-ok')", [
        userId,
      ])
      await dbPool.query(
        `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
         VALUES ($1, $2, 'recipe')`,
        [userId, config.sandboxNamespace]
      )
    }
    users.nothing = await insertUser()
  }, 120_000)

  afterAll(async () => {
    try {
      for (const api of Object.values(apis)) await api.close()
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

  /** The catalog while `faults` last, and which reads were asked for. */
  async function catalogOf(
    userId: string,
    faults: Faults = {},
    sections: ReadonlySet<CatalogSection> = new Set(CATALOG_SECTIONS)
  ) {
    const asked = new Set<Read>()
    const through = (read: Read) => {
      asked.add(read)
      return gateways[faults[read] ?? 'healthy']
    }
    const gateway: Pick<K8sGateway, 'getResource' | 'listResource'> = {
      getResource: (plural, name, ...rest) =>
        (name === 'host-x' ? through('host') : gateways.healthy).getResource(plural, name, ...rest),
      listResource: (plural, ...rest) => through(plural as Read).listResource(plural, ...rest),
    }
    const db: Pick<DbClient, 'query'> = {
      query: (text, values) => {
        if (!text.includes('oauth_grants')) return dbPool.query(text, values)
        asked.add('accounts')
        if (faults.accounts === 'silent') return new Promise(() => {})
        return dbPool.query(faults.accounts ? 'SELECT 1 FROM no_such_table' : text, values)
      },
    }
    const catalog = await readAccessCatalog({
      db,
      gateway,
      userId,
      sections,
      log: pino({ level: 'silent' }),
      readTimeoutMs: TIMEOUT_MS,
    })
    return { catalog, asked }
  }

  /** Runs `check` over `cells`, a few at once. */
  async function each<T>(cells: readonly T[], check: (cell: T) => Promise<void>) {
    const left = [...cells]
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let cell = left.shift(); cell !== undefined; cell = left.shift()) await check(cell)
      })
    )
  }

  const stateOf = (catalog: AccessCatalog, section: CatalogSection) => {
    const found = catalog.sections[section]
    return {
      status: found.status,
      codes: 'errors' in found ? found.errors.map(({ code }) => code).sort() : [],
    }
  }
  const listOf = (catalog: AccessCatalog, section: CatalogSection) => {
    const found = catalog.sections[section]
    return 'items' in found ? (found.items as unknown[] as Array<Record<string, unknown>>) : null
  }

  it('abandons at the deadline every read that does not answer', async () => {
    for (const read of ['host', 'contexts', 'mcpservers', 'workflowrecipes'] as const) {
      const started = catalogOf(users['only that host'], { [read]: 'silent' })
      await vi.waitFor(() => expect(unanswered.waiting.size, read).toBeGreaterThan(0), {
        timeout: 5_000,
      })
      await started
      await vi.waitFor(() => expect(unanswered.waiting.size, read).toBe(0), { timeout: 5_000 })
    }
  }, 30_000)

  it.each(Object.keys(GRANTS) as Situation[])(
    'follows the rules for a user with %s, whatever fails',
    async situation => {
      const { catalog: healthy } = await catalogOf(users[situation])
      const seen: Record<string, number> = {}
      await each(cellsFor(situation), async faults => {
        const { catalog, asked } = await catalogOf(users[situation], faults)
        expect([...asked], JSON.stringify(faults)).toEqual(
          expect.arrayContaining(Object.keys(faults))
        )
        for (const section of CATALOG_SECTIONS) {
          const where = `${section} with ${JSON.stringify(faults)}`
          const rule = expected(section, situation, faults)
          expect(stateOf(catalog, section), where).toEqual(rule)
          seen[rule.status] = (seen[rule.status] ?? 0) + 1

          const items = listOf(catalog, section)
          if (rule.status === 'error') {
            expect(items, where).toBeNull()
            continue
          }
          // What is read stays as it was, but for the unread Host and accounts.
          const readable = listOf(healthy, section)!.filter(
            item => !faults.host || ![item.name, item.contextRef].some(v => /-x$/.test(String(v)))
          )
          const unread = section === 'connectors' && faults.accounts
          expect(items, where).toEqual(
            readable.map(item => (unread ? { ...item, status: 'unknown' } : item))
          )
        }
      })
      const possible =
        situation === 'hosts that are gone' ? ['error', 'ok'] : ['error', 'ok', 'partial']
      expect(Object.keys(seen).sort()).toEqual(possible)
    },
    120_000
  )

  it('shows something in every section of the users above when nothing fails', async () => {
    const { catalog } = await catalogOf(users['two hosts'])
    expect(CATALOG_SECTIONS.map(section => listOf(catalog, section)?.length)).toEqual([
      2, 1, 2, 1, 1,
    ])
    const gone = (await catalogOf(users['hosts that are gone'])).catalog
    expect(CATALOG_SECTIONS.map(section => listOf(gone, section)?.length)).toEqual([0, 1, 0, 1, 1])
  })

  it('warns once of the Hosts it could not read, however many', async () => {
    const lines: string[] = []
    const log = pino({ level: 'warn' }, { write: (line: string) => void lines.push(line) })
    const hosts = Array.from({ length: 30 }, (_, i) => `host-down-${i}`)
    const { rows } = await dbPool.query(
      'INSERT INTO users (email) VALUES ($1) RETURNING id::text AS id',
      [`${randomUUID()}@example.test`]
    )
    const userId = (rows[0] as { id: string }).id
    await dbPool.query(
      'INSERT INTO user_agents (user_id, agent_name) SELECT $1, unnest($2::text[])',
      [userId, [...hosts, 'host-ok']]
    )
    const apiOf = (host: string) =>
      host === 'host-ok' ? 'healthy' : host === 'host-down-0' ? 'silent' : 'fails'
    const catalog = await readAccessCatalog({
      db: { query: (text, values) => dbPool.query(text, values) },
      gateway: {
        getResource: (plural, name, ...rest) =>
          gateways[apiOf(name)].getResource(plural, name, ...rest),
        listResource: (...args) => gateways.healthy.listResource(...args),
      },
      userId,
      sections: new Set(CATALOG_SECTIONS),
      log,
      readTimeoutMs: TIMEOUT_MS,
    })
    expect(stateOf(catalog, 'hosts')).toEqual({
      status: 'partial',
      codes: ['source_unavailable', 'timeout'],
    })
    expect(lines).toHaveLength(1)
    const { failed, codes, hostRefs, err } = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(failed).toBe(30)
    expect([...(codes as string[])].sort()).toEqual(['source_unavailable', 'timeout'])
    expect(hostRefs).toHaveLength(5)
    expect(hosts).toEqual(expect.arrayContaining(hostRefs as string[]))
    expect(err).toEqual(expect.any(String))
  }, 30_000)

  it('is whole and empty for a user without grants, whatever would fail', async () => {
    const faults: Faults = Object.fromEntries(FAULTS.map(([read]) => [read, 'fails']))
    const { catalog, asked } = await catalogOf(users.nothing, faults)
    for (const section of CATALOG_SECTIONS) {
      expect(catalog.sections[section]).toEqual({ status: 'ok', items: [] })
    }
    expect(asked).toEqual(new Set())
  })

  it('a section without grants stays whole when a read of another one fails', async () => {
    const userId = users.nothing
    await dbPool.query("INSERT INTO user_contexts (user_id, context_id) VALUES ($1, 'ctx-ok')", [
      userId,
    ])
    const { catalog } = await catalogOf(userId, { contexts: 'fails' })
    expect(stateOf(catalog, 'contexts').status).toBe('error')
    expect(catalog.sections.connectors).toEqual({ status: 'ok', items: [] })
    await dbPool.query('DELETE FROM user_contexts WHERE user_id = $1', [userId])
    await dbPool.query("INSERT INTO user_agents (user_id, agent_name) VALUES ($1, 'host-ok')", [
      userId,
    ])
    const swapped = (await catalogOf(userId, { contexts: 'fails' })).catalog
    expect(stateOf(swapped, 'connectors').status).toBe('error')
    expect(swapped.sections.contexts).toEqual({ status: 'ok', items: [] })
    await dbPool.query('DELETE FROM user_agents WHERE user_id = $1', [userId])
  })

  it('a section not asked for says so, though a read it shares fails', async () => {
    const { catalog } = await catalogOf(
      users['two hosts'],
      { host: 'fails' },
      new Set(['connectors'])
    )
    expect(stateOf(catalog, 'connectors')).toEqual({
      status: 'partial',
      codes: ['source_unavailable'],
    })
    expect(catalog.sections.hosts).toEqual({ status: 'not_requested' })
  })
})
