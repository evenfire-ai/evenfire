import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import type { K8sGateway } from '../src/k8s.js'
import { createRpcAccessUsersRouter } from '../src/routes/rpc-access/users.js'
import { signRpcAccessToken, verifyRpcAccessToken } from '../src/utils/auth/rpcAuthToken.js'
import { memberState } from './fixtures/hostAccessModel.js'
import { createFakeOperationalGateway, hostObject } from './helpers/fakeOperationalGateway.js'
import { hostAccessDb } from './helpers/hostAccessDb.js'

const db = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn() }))

vi.mock('../src/db.js', () => ({ pool: db }))

type SigningClaims = Parameters<typeof signRpcAccessToken>[0]
const HOST_REF = 'host-a'
const USER_ID = '00000000-0000-4000-8000-000000000001'
const TEAM_ID = '00000000-0000-4000-8000-000000000002'
const BASE_CLAIMS: SigningClaims = {
  sub: USER_ID,
  typ: 'user',
  accessScope: 'user',
  teamId: null,
  scopes: ['host:message:invoke'],
  hostRefs: [HOST_REF],
  jti: 'opaque-request/id',
}
const DIRECT_BINDING_BODY = {
  runId: '00000000-0000-4000-8000-000000000123',
  sessionId: 'session-a',
  origin: 'direct_chat',
}
const CLAIM_VARIANTS = [
  { name: 'user', claims: { accessScope: 'user', teamId: null } },
  { name: 'team', claims: { accessScope: 'team', teamId: TEAM_ID } },
  { name: 'legacy team', claims: { accessScope: undefined, teamId: TEAM_ID } },
  {
    name: 'service',
    claims: { typ: 'service', accessScope: 'service', teamId: 'system', service: 'workflow' },
  },
] satisfies Array<{ name: string; claims: Partial<SigningClaims> }>
const BLANK_IDENTITIES = [
  { name: 'empty sub', claims: { sub: '' }, userId: '  ' },
  { name: 'whitespace sub', claims: { sub: ' \t\r\n\u00a0' }, userId: ' \t\r\n\u00a0' },
  { name: 'empty jti', claims: { jti: '' }, userId: USER_ID },
  { name: 'whitespace jti', claims: { jti: ' \t\r\n\u00a0' }, userId: USER_ID },
]

beforeEach(() => {
  vi.clearAllMocks()
  // The database grants the Host both ways, so a denial can only come from the
  // signed identity.
  db.query.mockImplementation(
    hostAccessDb(memberState(USER_ID, { direct: [HOST_REF], teams: { [TEAM_ID]: [HOST_REF] } }))
      .query
  )
})

function buildApp() {
  const { gateway, calls: gatewayCalls } = createFakeOperationalGateway({
    objects: { hosts: [hostObject(HOST_REF)] },
  })
  const bindingService = {
    bind: vi.fn(async (input: { runId: string }) => ({
      runId: input.runId.toLowerCase(),
      status: 'created' as const,
      createdAt: new Date().toISOString(),
    })),
  }
  const app = express()
  app.use(createRpcAccessUsersRouter(gateway as unknown as K8sGateway, { bindingService }))
  return { app, gatewayCalls, bindingService }
}

function expectNoSideEffects({ gatewayCalls, bindingService }: ReturnType<typeof buildApp>) {
  for (const call of Object.values(db)) expect(call).not.toHaveBeenCalled()
  expect(gatewayCalls).toEqual([])
  expect(bindingService.bind).not.toHaveBeenCalled()
}

async function hostRequest(
  app: express.Express,
  method: 'GET' | 'POST',
  userId: string,
  claims: Partial<SigningClaims> = {}
) {
  const path = `/rpc/access/users/${encodeURIComponent(userId)}/mcp-hosts/${HOST_REF}`
  const operation = method === 'GET' ? request(app).get(path) : request(app).post(path)
  // Use the production RS256 signer and existing non-production test config.
  // A malformed signed claim requires signing authority; it is not remote minting.
  operation.set('x-rpc-access-token', signRpcAccessToken({ ...BASE_CLAIMS, ...claims }))
  if (method === 'POST') operation.send(DIRECT_BINDING_BODY)
  return operation
}

describe('RPC signed identity validation', () => {
  it.each(
    CLAIM_VARIANTS.flatMap(variant =>
      BLANK_IDENTITIES.map(identity => ({
        name: `${variant.name}: ${identity.name}`,
        claims: { ...variant.claims, ...identity.claims },
      }))
    )
  )('rejects $name in the canonical verifier', ({ claims }) => {
    expect(verifyRpcAccessToken(signRpcAccessToken({ ...BASE_CLAIMS, ...claims }))).toBeNull()
  })

  it.each(CLAIM_VARIANTS)(
    'preserves nonblank signed sub and jti for $name tokens',
    ({ claims }) => {
      const identity = { sub: ' \topaque/user identity\u00a0', jti: ' \topaque-request/id\u00a0' }
      expect(
        verifyRpcAccessToken(signRpcAccessToken({ ...BASE_CLAIMS, ...claims, ...identity }))
      ).toMatchObject(identity)
    }
  )

  it.each(
    BLANK_IDENTITIES.flatMap(identity =>
      (['GET', 'POST'] as const).map(method => ({ ...identity, method }))
    )
  )('$method rejects $name with 401 before external work', async ({ method, claims, userId }) => {
    const fixture = buildApp()
    const response = await hostRequest(fixture.app, method, userId, claims)
    expect(response.status).toBe(401)
    expect(response.body).toEqual({ error: 'Unauthorized', code: 'invalid_token' })
    expect(response.headers['x-host-access-denial-reason']).toBeUndefined()
    expectNoSideEffects(fixture)
  })

  it.each(['GET', 'POST'] as const)(
    '%s denies a nonblank padded signed subject without normalizing it to the URL user',
    async method => {
      const fixture = buildApp()
      const response = await hostRequest(fixture.app, method, ` ${USER_ID} `, {
        sub: ` ${USER_ID} `,
      })
      expect(response.status).toBe(403)
      expect(response.body).toEqual({ error: 'Forbidden' })
      expect(response.headers['x-host-access-denial-reason']).toBe('subject_mismatch')
      expectNoSideEffects(fixture)
    }
  )

  it.each(CLAIM_VARIANTS.filter(variant => variant.name !== 'service'))(
    'authorizes $name tokens after trimming the route user parameter',
    async ({ claims }) => {
      const fixture = buildApp()
      const read = await hostRequest(fixture.app, 'GET', ` ${USER_ID} `, claims)
      expect(read.status).toBe(200)
      expect(read.body).toMatchObject({ userId: USER_ID, hostRef: HOST_REF })
      const bind = await hostRequest(fixture.app, 'POST', ` ${USER_ID} `, claims)
      expect(bind.status).toBe(200)
      expect(bind.body).toMatchObject({
        userId: USER_ID,
        hostRef: HOST_REF,
        bindingStatus: 'recorded',
      })
      expect(db.query.mock.calls.map(([, values]) => values)).toEqual([
        [USER_ID, HOST_REF],
        [USER_ID, HOST_REF],
      ])
      expect(fixture.gatewayCalls).toHaveLength(2)
      expect(fixture.bindingService.bind).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ...DIRECT_BINDING_BODY,
          hostRef: HOST_REF,
          actorHumanSub: USER_ID,
          userId: USER_ID,
          teamId: null,
        })
      )
    }
  )

  it.each(['GET', 'POST'] as const)('%s keeps service tokens outside user routes', async method => {
    const fixture = buildApp()
    const response = await hostRequest(
      fixture.app,
      method,
      USER_ID,
      CLAIM_VARIANTS.find(variant => variant.name === 'service')!.claims
    )
    expect(response.status).toBe(401)
    expectNoSideEffects(fixture)
  })

  it.each([
    { method: 'GET' as const, scopes: ['mcp:servers:list'] as const },
    { method: 'POST' as const, scopes: ['host:status:read'] as const },
  ])(
    '$method still rejects a valid identity with insufficient scopes',
    async ({ method, scopes }) => {
      const fixture = buildApp()
      const response = await hostRequest(fixture.app, method, USER_ID, { scopes: [...scopes] })
      expect(response.status).toBe(403)
      expect(response.body).toEqual({ error: 'Forbidden' })
      expect(response.headers['x-host-access-denial-reason']).toBeUndefined()
      expectNoSideEffects(fixture)
    }
  )
})
