import { beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type NextFunction, type Request, type Response } from 'express'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import request from 'supertest'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createAdminTeamsRouter } from '../src/routes/admin/teams.js'
import { createExternalTeamsRouter } from '../src/routes/external/teams.js'
import { provisionAdminDesktopWorkspace } from '../src/services/directory/adminProvisioning.js'
import type { AuthorityState } from '../src/services/identity/authorityMode.js'
import { expectContractFile, normalizeContractBody } from './helpers/contractFixture.js'

const MEMBER = '11111111-1111-4111-8111-111111111111'
const DESIGNATED = '22222222-2222-4222-8222-222222222222'
const NEW_TEAM = '33333333-3333-4333-8333-333333333333'

const LEGACY: AuthorityState = { mode: 'legacy' }
const CANONICAL: AuthorityState = {
  mode: 'canonical',
  setup: 'initialized',
  deploymentId: 'fixture-deployment',
}
const REFUSAL = { error: 'team_creation_requires_administrator' }

/** Everything that is asked of the database, in order, with the reads of the authority. */
const database = vi.hoisted(() => {
  type Step = { on: 'pool' | 'transaction'; what: string; values: unknown[] }
  const steps: Step[] = []
  const rowsFor = (sql: string, values: unknown[]) => {
    if (sql.includes('INSERT INTO teams')) {
      return [{ id: '33333333-3333-4333-8333-333333333333', name: values[0] }]
    }
    if (sql.includes('INSERT INTO users')) return [{ id: 'user-of-first-setup' }]
    // Whoever asks is told that this person is a designated administrator.
    if (sql.includes('is_administrator')) return [{ is_administrator: true }]
    return []
  }
  const session = (on: Step['on']) => ({
    query: async (sql: string, values: unknown[] = []) => {
      steps.push({ on, what: sql.trim().replace(/\s+/g, ' '), values })
      const rows = rowsFor(sql, values)
      return { rows, rowCount: rows.length }
    },
  })
  return { steps, pool: session('pool'), transaction: session('transaction') }
})
vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: database.pool,
  withTransaction: (work: (db: typeof database.transaction) => Promise<unknown>) =>
    work(database.transaction),
}))

const authority = vi.hoisted(() => ({ currentAuthority: vi.fn() }))
vi.mock('../src/services/identity/currentAuthority.js', () => authority)

// The session is the one of the member that the test names. The route sees no
// more of it than its claims.
vi.mock('../src/middleware/externalSessionAuth.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/middleware/externalSessionAuth.js')>()),
  requireValidExternalSessionToken: (req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { externalAuth: { userId: req.header('x-fixture-member') } })
    next()
  },
}))
vi.mock('../src/services/rateLimiterService.js', () => ({
  checkAndIncrement: async () => ({
    allowed: true,
    count: 1,
    remaining: 9,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    backendAvailable: true,
  }),
}))

function deploymentIs(state: AuthorityState) {
  authority.currentAuthority.mockImplementation(async (db: unknown) => {
    database.steps.push({
      on: db === database.transaction ? 'transaction' : 'pool',
      what: 'authority',
      values: [],
    })
    return state
  })
}

const app = express()
app.use(express.json())
app.use(createExternalTeamsRouter({} as never))
app.use(createAdminTeamsRouter({} as never))
app.use(clerumErrorHandler)

const memberCreates = (userId: string, name = 'Core Team') =>
  request(app).post('/external/teams').set('x-fixture-member', userId).send({ userId, name })

const isWrite = ({ what }: { what: string }) => /^(INSERT|UPDATE|DELETE)/.test(what)
const AUTHORITY_READ = { on: 'transaction', what: 'authority', values: [] }
const created = (userId: string) => [
  AUTHORITY_READ,
  { on: 'transaction', what: expect.stringContaining('INSERT INTO teams'), values: ['Core Team'] },
  {
    on: 'transaction',
    what: expect.stringMatching(/INSERT INTO team_members.*'admin', 'active'/),
    values: [NEW_TEAM, userId],
  },
]

describe('who creates a team', () => {
  beforeEach(() => {
    database.steps.length = 0
    authority.currentAuthority.mockReset()
  })

  it.each([
    ['a member', MEMBER],
    ['a designated administrator with a member session', DESIGNATED],
  ])('canonical mode refuses %s', async (_name, userId) => {
    deploymentIs(CANONICAL)
    const refused = await memberCreates(userId)
    expect(refused.status).toBe(403)
    expect(refused.body).toEqual(REFUSAL)
    expect(refused.headers['set-cookie']).toBeUndefined()
    expect(database.steps).toEqual([AUTHORITY_READ])

    // The same request creates the team while the old accounts administer.
    deploymentIs(LEGACY)
    expect((await memberCreates(userId)).status).toBe(200)
    expect(database.steps.filter(isWrite)).toHaveLength(2)
  })

  it('canonical mode refuses while the first setup is pending', async () => {
    deploymentIs({ ...CANONICAL, setup: 'setup_pending' })
    expect((await memberCreates(MEMBER)).body).toEqual(REFUSAL)
    expect(database.steps).toEqual([AUTHORITY_READ])
  })

  it('legacy mode creates the team and makes the member its admin', async () => {
    deploymentIs(LEGACY)
    const response = await memberCreates(MEMBER)
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: NEW_TEAM, name: 'Core Team' })
    // The authority is read in the transaction, and before anything is written.
    expect(database.steps).toEqual(created(MEMBER))
  })

  it.each([
    'record_missing',
    'floor_says_canonical',
    'floor_record_missing',
    'floor_unreadable',
    'deployment_mismatch',
    'receipt_mismatch',
  ] as const)('an authority that cannot be verified refuses: %s', async reason => {
    deploymentIs({ mode: 'unverifiable', reason })
    const refused = await memberCreates(MEMBER)
    expect(refused.status).toBe(503)
    expect(refused.body).toEqual({
      error: 'authority_unverifiable',
      correlationId: expect.any(String),
    })
    expect(refused.headers['cache-control']).toBe('no-store')
    expect(database.steps).toEqual([AUTHORITY_READ])
  })

  it('an authority that fails to be read creates nothing', async () => {
    authority.currentAuthority.mockRejectedValue(new Error('fixture'))
    expect((await memberCreates(MEMBER)).status).toBe(500)
    expect(authority.currentAuthority).toHaveBeenCalledExactlyOnceWith(database.transaction)
    expect(database.steps).toEqual([])
  })

  it.each([
    ['legacy', LEGACY],
    ['canonical', CANONICAL],
  ])('Control UI creates a team without members in %s mode', async (_mode, state) => {
    deploymentIs(state)
    const response = await request(app).post('/admin/teams').send({ name: 'Core Team' })
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: NEW_TEAM, name: 'Core Team' })
    expect(database.steps.filter(isWrite)).toEqual([
      { on: 'pool', what: expect.stringContaining('INSERT INTO teams'), values: ['Core Team'] },
    ])
  })

  it.each([
    ['legacy', LEGACY],
    ['canonical', CANONICAL],
  ])('first setup creates its workspace team in %s mode', async (_mode, state) => {
    deploymentIs(state)
    await provisionAdminDesktopWorkspace({
      controlAdminId: 'fixture-admin',
      email: 'admin@example.test',
      displayName: 'Admin',
      passwordHash: 'fixture',
      agentNames: [],
      contextIds: [],
      linkDesktopOperator: false,
      seedPassword: false,
    })
    const writes = database.steps.filter(isWrite)
    expect(writes).toContainEqual({
      on: 'transaction',
      what: expect.stringContaining('INSERT INTO teams'),
      values: ['Admin team'],
    })
    expect(writes).toContainEqual({
      on: 'transaction',
      what: expect.stringMatching(/INSERT INTO team_members.*'admin', 'active'/),
      values: [NEW_TEAM, 'user-of-first-setup'],
    })
  })

  // external-rest-api/test/routes.teamCreationAnswers.test.ts replays the file.
  it('answers what the edge is tested with', async () => {
    const answers: Record<string, { status: number; body: unknown }> = {}
    for (const [name, state] of [
      ['created', LEGACY],
      ['requiresAdministrator', CANONICAL],
      ['unverifiable', { mode: 'unverifiable', reason: 'record_missing' }],
    ] as const) {
      deploymentIs(state)
      const { status, body } = await memberCreates(MEMBER)
      answers[name] = { status, body: normalizeContractBody(body) }
    }
    await expectContractFile(
      answers,
      fileURLToPath(new URL('../../tests/contracts/team-creation-answers.json', import.meta.url))
    )
  })
})

/** The sources of control-api, with the path of each below src. */
const SRC = fileURLToPath(new URL('../src', import.meta.url))
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter(file => file.endsWith('.ts'))
  .map(file => ({
    file: file.split(path.sep).join('/'),
    source: readFileSync(path.join(SRC, file), 'utf8'),
  }))

describe('every path that writes a team', () => {
  it('is known: Control UI, a member, first setup and the writer of earlier releases', () => {
    const INSERTS_TEAM = /INSERT\s+INTO\s+(?:public\.)?"?teams"?[\s(]/gi
    const writers = sources.flatMap(({ file, source }) =>
      source
        .split(/^(?=(?:export )?(?:async )?function )/m)
        .map(body => ({
          site: `${file} ${/^[^\n(<]*function (\w+)/.exec(body)?.[1] ?? '(module)'}`,
          inserts: body.match(INSERTS_TEAM)?.length ?? 0,
        }))
        .filter(({ inserts }) => inserts > 0)
        .map(({ site, inserts }) => `${site} ${inserts}`)
    )
    // createTeamForUser inserts through createTeam.
    expect(writers.sort()).toEqual([
      'services/directory/adminProvisioning.ts ensureDefaultTeamAndGrants 1',
      'services/directory/teams.ts createTeam 1',
      'services/directory/teams.ts createTeamForMember 1',
      'services/directory/teams.ts createTeamInTransaction 1',
    ])
  })

  // It does not ask who administers. Any other line that names it, an import
  // under another name included, could bring it back into use.
  it('nothing uses createTeamForUser, which only tests may call', () => {
    const lines = sources.flatMap(({ file, source }) =>
      source
        .split('\n')
        .map(line => line.trim())
        .filter(line => /\bcreateTeamForUser\b/.test(line) && !/^(\*|\/\/)/.test(line))
        .map(line => `${file}: ${line}`)
    )
    expect(lines.sort()).toEqual([
      'services/directory/index.ts: createTeamForUser,',
      'services/directory/teams.ts: export async function createTeamForUser(userId: string | undefined, name: string) {',
    ])
  })
})
