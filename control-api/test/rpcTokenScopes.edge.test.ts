import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import jwt from 'jsonwebtoken'
import { createPublicKey } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp as createControlApi } from '../src/app.js'
import { config } from '../src/config.js'
import { pool } from '../src/db.js'
import { HOST_ACCESS_OF_USER_SQL } from '../src/services/access/hostAccess.js'
import { signExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import { hostAccessQueryResult, memberState } from './fixtures/hostAccessModel.js'
import { MockGateway } from './mockGateway.js'

/**
 * Scope requests over the path a client uses: real external-rest-api app, loopback
 * HTTP, real control-api app, real token issuer. Only the rows PostgreSQL would
 * return are supplied; SQL this file does not know fails the request.
 */
const TEAM_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT = 'agent-x'

const ROLE_DEFAULTS = [
  'mcp:servers:list',
  'mcp:server:invoke',
  'host:health:read',
  'host:status:read',
  'host:activity:read',
  'host:message:invoke',
  'host:wake:write',
  'host:task:read',
  'host:approval:write',
  'host:session:read',
  'host:session:write',
  'host:model:write',
]

const GRANTED = [
  { name: 'an empty list', body: { scopes: [] }, scopes: ROLE_DEFAULTS },
  { name: 'no scopes field', body: {}, scopes: ROLE_DEFAULTS },
  { name: 'null', body: { scopes: null }, scopes: ROLE_DEFAULTS },
  {
    name: 'a string, which is not a list',
    body: { scopes: 'desktop:view' },
    scopes: ROLE_DEFAULTS,
  },
  {
    name: 'the retired desktop scope next to a known one',
    body: { scopes: ['host:status:read', 'desktop:view'] },
    scopes: ['host:status:read'],
  },
  {
    name: 'an invented scope next to a known one',
    body: { scopes: ['made:up', 'host:status:read'] },
    scopes: ['host:status:read'],
  },
]

const REFUSED = [
  { name: 'only the retired desktop scope', body: { scopes: ['desktop:view'] } },
  { name: 'only an invented scope', body: { scopes: ['made:up'] } },
  { name: 'only entries that are not strings', body: { scopes: [42, null] } },
  { name: 'only a known scope no role grants', body: { scopes: ['host:cron:ack'] } },
]

const ACCESS = memberState(USER_ID, { teams: { [TEAM_ID]: [AGENT] } })

function rowsFor(sql: string, values?: unknown[]): unknown[] {
  if (sql.includes('external_user_session_security_epochs')) {
    return [
      {
        id: USER_ID,
        lifecycle_state: 'active',
        lifecycle_version: 1,
        valid_after: null,
        token_revoked: false,
      },
    ]
  }
  if (sql === HOST_ACCESS_OF_USER_SQL) return hostAccessQueryResult(ACCESS, values).rows
  if (sql.includes('FROM team_members tm')) return [{ team_id: TEAM_ID, role: 'member' }]
  throw new Error(`unexpected SQL: ${sql.slice(0, 160)}`)
}

const servers: Server[] = []
let edgeUrl = ''

async function listen(app: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(app)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

beforeAll(async () => {
  vi.spyOn(pool, 'query').mockImplementation((async (sql: unknown, values?: unknown[]) => {
    const rows = rowsFor(String(sql), values)
    return { rows, rowCount: rows.length }
  }) as never)
  const controlApiUrl = await listen(createControlApi(new MockGateway('mcp-server') as never))
  vi.stubEnv('EXTERNAL_REST_API_CONTROL_API_BASE_URL', `${controlApiUrl}/api/v1`)
  vi.stubEnv(
    'EXTERNAL_REST_API_CONTROL_API_SERVICE_TOKEN',
    config.internalServiceTokens['external-rest-api']
  )
  vi.stubEnv(
    'EXTERNAL_REST_API_JWT_PUBLIC_KEY',
    createPublicKey(config.sessionJwtPrivateKey).export({ type: 'spki', format: 'pem' }).toString()
  )
  const { createApp: createEdge } = await import('../../external-rest-api/src/app.js')
  edgeUrl = await listen(createEdge() as never)
}, 120_000)

afterAll(async () => {
  await Promise.all(
    servers.map(server => {
      server.closeAllConnections()
      return new Promise(resolve => server.close(resolve))
    })
  )
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function requestRpcToken(teamId: string | null, body: Record<string, unknown>) {
  const session = signExternalSessionToken({
    userId: USER_ID,
    email: 'member@example.test',
    teamId,
    role: 'member',
    authGeneration: 1,
  })
  const response = await fetch(`${edgeUrl}/api/v1/rpc/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` },
    body: JSON.stringify({ hostRefs: [AGENT], ...body }),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

describe.each([
  { session: 'team', teamId: TEAM_ID, accessScope: 'team' },
  { session: 'teamless', teamId: null, accessScope: 'user' },
])('POST /rpc/token through the edge, $session session', ({ teamId, accessScope }) => {
  it.each(GRANTED)('grants for $name', { timeout: 60_000 }, async ({ body, scopes }) => {
    const answer = await requestRpcToken(teamId, body)
    expect(answer.status).toBe(200)
    // The signed token is the grant; the response field only describes it.
    const claims = jwt.decode(String(answer.body.token)) as jwt.JwtPayload
    expect(claims.scopes).toEqual(scopes)
    expect(claims.accessScope).toBe(accessScope)
    expect(answer.body.scopes).toEqual(scopes)
    expect(answer.body).not.toHaveProperty('droppedScopes')
  })

  it.each(REFUSED)('refuses $name', { timeout: 60_000 }, async ({ body }) => {
    expect(await requestRpcToken(teamId, body)).toEqual({
      status: 403,
      body: { error: 'no_permitted_scopes' },
    })
  })

  it('checks access to the agent before the scopes', { timeout: 60_000 }, async () => {
    const body = { hostRefs: ['someone-elses-agent'], scopes: ['desktop:view'] }
    expect(await requestRpcToken(teamId, body)).toEqual({
      status: 403,
      body: { error: 'host_access_denied' },
    })
  })
})
