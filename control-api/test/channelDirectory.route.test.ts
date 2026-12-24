import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool } from '../src/db.js'
import { rootLogger } from '../src/observability/logger.js'
import * as rateLimiterService from '../src/services/rateLimiterService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { TEAMS_FIXTURE, slackFixtureChannel } from './helpers/teamsIdentityFixtures.js'
import { MockGateway } from './mockGateway.js'

// The channel directory route in the whole app, with the database and the
// limiter store answered by the test: the checks before the reads, the limit
// and the logs. The answers on real rows are in
// channelDirectory.realPostgres.integration.test.ts.

vi.mock('../src/services/rateLimiterService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/rateLimiterService.js')>()),
  checkAndIncrement: vi.fn(),
}))
vi.mock('../src/db.js', () => ({
  pool: { query: vi.fn(), connect: vi.fn() },
  withTransaction: vi.fn(),
}))

const ROUTE = '/api/v1/workflow-approval-mediums/channel-directory'
const RESOLVE_ROUTE = '/api/v1/workflow-approval-mediums/resolve'
const HOST = TEAMS_FIXTURE.hostRef
const ASKER = '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01'
const PERSON = { name: 'Zoe Fixture', email: 'zoe@example.test' }
const contract = JSON.parse(
  readFileSync(
    new URL('../../tests/contracts/channel-directory-responses.json', import.meta.url),
    'utf8'
  )
) as { cases: Array<{ case: string; status: number; body: unknown }> }
const REFUSED = { status: 403, body: { error: 'communication_channel_access_denied' } }

function token(hostRefs: string[] = [HOST]): string {
  return issueMcpHostControlJwt('sandbox-recipes', 'channel-directory-fixture', hostRefs, {
    scopes: ['workflow:approval:resolve'],
  }).token
}

function body(overrides: Record<string, unknown> = {}, identity: Record<string, unknown> = {}) {
  return {
    providerIdentity: {
      medium: 'slack',
      providerUserId: 'U0SENDER1',
      providerWorkspaceId: TEAMS_FIXTURE.slackWorkspaceId,
      providerChannelId: 'C0CONV1',
      providerChannelType: 'channel',
      providerTarget: {
        hostRef: HOST,
        communicationChannelNamespace: TEAMS_FIXTURE.namespace,
        communicationChannelName: TEAMS_FIXTURE.slackChannelName,
      },
      ...identity,
    },
    admittedUserId: ASKER,
    list: 'people',
    ...overrides,
  }
}

describe('POST /workflow-approval-mediums/channel-directory', () => {
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>

  const send = (payload: object, route = ROUTE, bearer = token()) =>
    request(app).post(route).set('Authorization', `Bearer ${bearer}`).send(payload)

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.mocked(rateLimiterService.checkAndIncrement).mockImplementation(async (_key, limit) => ({
      allowed: true,
      remaining: limit - 1,
      resetMs: Date.now() + 60_000,
      windowStartMs: Date.now(),
      count: 1,
      backendAvailable: true,
    }))
    // The asker, linked by an account row and holding the agent directly.
    vi.mocked(pool.query).mockImplementation((async (sql: string) => {
      let rows: unknown[] = []
      if (/WITH holders AS/.test(sql)) {
        rows = [
          {
            id: ASKER,
            email: PERSON.email,
            name: PERSON.name,
            displayName: null,
            teams: [],
          },
        ]
      } else if (/FROM workflow_approval_medium_accounts/.test(sql)) {
        rows = [
          {
            id: '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d09',
            userId: ASKER,
            medium: 'slack',
            communicationChannelRef: TEAMS_FIXTURE.slackRef,
          },
        ]
      } else if (/FROM user_agents ua/.test(sql)) {
        rows = [{ agent_name: HOST, agentName: HOST }]
      }
      return { rows, rowCount: rows.length }
    }) as never)
    gateway = new MockGateway('mcp-server')
    const channel = slackFixtureChannel() as unknown as {
      metadata: { name: string }
      spec: Record<string, unknown>
    }
    await gateway.createResource(
      'communicationchannels',
      { metadata: channel.metadata, spec: { ...channel.spec, access: { mode: 'workspace' } } },
      TEAMS_FIXTURE.namespace
    )
    vi.spyOn(gateway, 'getResource')
    app = createApp(gateway as never)
  })

  it('answers a valid request', async () => {
    const res = await send(body({ includeEmail: true }))
    expect({ status: res.status, body: res.body }).toEqual({
      status: 200,
      body: {
        list: 'people',
        people: [{ name: PERSON.name, teams: [], moreTeams: false, email: PERSON.email }],
      },
    })
  })

  it('refuses a body that is not valid before any read', async () => {
    const invalid: Array<[string, object]> = [
      ['no list', body({ list: undefined })],
      ['unknown list', body({ list: 'agents' })],
      ['search of 101 characters', body({ search: 'é'.repeat(101) })],
      ['search that is no text', body({ search: 7 })],
      ['search null', body({ search: null })],
      ['includeEmail that is no boolean', body({ includeEmail: 'true' })],
      ['includeEmail null', body({ includeEmail: null })],
      ['cursor that is no cursor', body({ cursor: 'x' })],
      ['no admitted person', body({ admittedUserId: undefined })],
      ['admitted person that is no id', body({ admittedUserId: 'asker' })],
      ['no sender', body({ providerIdentity: undefined })],
    ]
    for (const [name, payload] of invalid) {
      const res = await send(payload)
      expect({ status: res.status, body: res.body }, name).toEqual({
        status: 400,
        body: { error: 'invalid_directory_query' },
      })
    }
    expect(gateway.getResource).not.toHaveBeenCalled()
    expect(pool.query).not.toHaveBeenCalled()

    // 100 characters are valid, also when each one takes two code units.
    expect((await send(body({ search: '😀'.repeat(100) }))).status).toBe(200)
    expect(gateway.getResource).toHaveBeenCalled()
    expect(pool.query).toHaveBeenCalled()
  })

  it.each([401, 403, 409, 429, 500, 503])(
    'answers 5xx, not a refusal, when a cluster read fails with %s',
    async status => {
      const failure = Object.assign(new Error('cluster read failed'), { statusCode: status })
      const read = vi.mocked(gateway.getResource)
      for (const reads of [1, 2]) {
        read.mockClear()
        if (reads === 2) {
          const channel = await gateway.getResource(
            'communicationchannels',
            TEAMS_FIXTURE.slackChannelName,
            TEAMS_FIXTURE.namespace
          )
          read.mockClear()
          read.mockResolvedValueOnce(channel)
        }
        read.mockRejectedValueOnce(failure)
        const res = await send(body())
        expect(res.status).toBe(500)
        expect(res.body.error).toBe('Internal Server Error')
        expect(read).toHaveBeenCalledTimes(reads)
      }

      read.mockRejectedValueOnce(Object.assign(new Error('not found'), { statusCode: 404 }))
      const missing = await send(body())
      expect({ status: missing.status, body: missing.body }).toEqual(REFUSED)
    }
  )

  it('has a limit of its own, so asking for pages does not stop the sender check', async () => {
    const previous = {
      directory: config.approvalRlChannelDirectoryPerMin,
      request: config.approvalRlRequestPerMin,
    }
    const counts = new Map<string, number>()
    vi.mocked(rateLimiterService.checkAndIncrement).mockImplementation(async (key, limit) => {
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      return {
        allowed: count <= limit,
        remaining: Math.max(0, limit - count),
        resetMs: Date.now() + 60_000,
        windowStartMs: Date.now(),
        count,
        backendAvailable: true,
      }
    })
    config.approvalRlChannelDirectoryPerMin = 2
    config.approvalRlRequestPerMin = 2
    try {
      app = createApp(gateway as never)
    } finally {
      config.approvalRlChannelDirectoryPerMin = previous.directory
      config.approvalRlRequestPerMin = previous.request
    }

    const statuses: number[] = []
    for (let requests = 0; requests < 4; requests += 1) {
      statuses.push((await send(body())).status)
    }
    expect(statuses).toEqual([200, 200, 429, 429])

    const sender = await send({ providerIdentity: body().providerIdentity }, RESOLVE_ROUTE)
    expect(sender.status).toBe(200)
    expect(counts.get(`channel-directory:${HOST}`)).toBe(4)
    expect(counts.get(`medium-resolve:${HOST}`)).toBe(1)
  })

  it('refuses a page it cannot count while the sender check still answers', async () => {
    vi.mocked(rateLimiterService.checkAndIncrement).mockImplementation(async (_key, limit) => ({
      allowed: true,
      remaining: limit,
      resetMs: Date.now() + 60_000,
      windowStartMs: Date.now(),
      count: 0,
      backendAvailable: false,
    }))
    const page = await send(body())
    expect(page.status).toBe(503)
    expect(pool.query).not.toHaveBeenCalled()

    const sender = await send({ providerIdentity: body().providerIdentity }, RESOLVE_ROUTE)
    expect(sender.status).toBe(200)
    expect(pool.query).toHaveBeenCalled()
  })

  it('gives the recorded error answers through the whole app', async () => {
    const recorded = (name: string) => {
      const found = contract.cases.find(entry => entry.case === name)
      if (!found) throw new Error(`no recorded answer: ${name}`)
      return { status: found.status, body: found.body }
    }
    const answer = ({ status, body: json }: { status: number; body: unknown }) => ({
      status,
      body: json,
    })

    expect(answer(await request(app).post(ROUTE).send(body()))).toEqual(recorded('no token'))
    const unscoped = issueMcpHostControlJwt('sandbox-recipes', 'fixture', [HOST], {
      scopes: ['workflow:approval:decide'],
    }).token
    expect(answer(await send(body(), ROUTE, unscoped))).toEqual(recorded('token without the scope'))
    expect(answer(await send(body({ list: 'agents' })))).toEqual(recorded('body that is not valid'))
    expect(answer(await send(body(), ROUTE, token(['another-host'])))).toEqual(
      recorded('no access to the channel')
    )

    const count = { remaining: 0, resetMs: Date.now() + 30_000, windowStartMs: Date.now() }
    vi.mocked(rateLimiterService.checkAndIncrement).mockResolvedValueOnce({
      ...count,
      allowed: false,
      count: 61,
      backendAvailable: true,
    })
    const limited = await send(body())
    const seconds = String(limited.body.retryAfterSeconds)
    expect(
      answer({
        status: limited.status,
        body: {
          ...limited.body,
          retryAfterSeconds: 30,
          message: limited.body.message.replace(` ${seconds} `, ' 30 '),
        },
      })
    ).toEqual(recorded('limit reached'))
    vi.mocked(rateLimiterService.checkAndIncrement).mockResolvedValueOnce({
      ...count,
      allowed: true,
      count: 0,
      backendAvailable: false,
    })
    expect(answer(await send(body()))).toEqual(recorded('limit cannot be counted'))
  })

  it('logs no name, email, search text or token', async () => {
    const lines: unknown[][] = []
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
      vi.spyOn(rootLogger, level).mockImplementation(((...line: unknown[]) => {
        lines.push(line)
      }) as never)
    }
    try {
      const bearer = token()
      const search = 'zoe fix'
      const payload = body({ includeEmail: true, search })
      const page = await send(payload, ROUTE, bearer)
      expect(page.body.people).toHaveLength(1)
      await send(payload, ROUTE, token(['another-host']))
      vi.mocked(gateway.getResource).mockRejectedValueOnce(
        Object.assign(new Error('cluster read failed'), { statusCode: 403 })
      )
      expect((await send(payload, ROUTE, bearer)).status).toBe(500)

      // The failed request is logged, so the logger was in use.
      const logged = JSON.stringify(lines)
      expect(logged).toContain('channel directory cluster read failed with status 403')
      for (const secret of [PERSON.name, PERSON.email, search, bearer]) {
        expect(logged).not.toContain(secret)
      }
    } finally {
      vi.restoreAllMocks()
    }
  })
})
