/**
 * What a McpServer's configuration says about asking consent for it, against
 * what the authorize-URL mint answers: the same servers, through the pure
 * function and through the route, for a user who may connect them and for one
 * who may not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { validateMcpServerSpec } from '../src/http/validateMcpServerSpec.js'
import {
  type McpServerConsentInput,
  mcpServerConsentConfig,
} from '../src/oauth/mcpServerConsentConfig.js'
import { membership, seedAllowlistedContext } from './fixtures/contextAllowlist.js'
import {
  CONSENT_SECRET,
  CONSENT_SERVERS_NAMESPACE as NS,
  consentServerCases,
  consentServerResource,
} from './fixtures/mcpConsentServers.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { MockGateway } from './mockGateway.js'

const mockPoolQuery = vi.fn()
vi.mock('../src/db.js', () => ({
  pool: { query: (...args: unknown[]) => mockPoolQuery(...args) },
}))

vi.mock('../src/services/rateLimiterService.js', () => ({
  checkAndIncrement: vi.fn().mockResolvedValue({
    allowed: true,
    backendAvailable: true,
    remaining: 59,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    count: 1,
  }),
}))

const MEMBER = '10000000-0000-4000-8000-000000000001'
const STRANGER = '10000000-0000-4000-8000-000000000002'
const CASES = await consentServerCases()

describe.each(['user', 'context'] as const)('consent configuration, grantScope %s', scope => {
  const originalCallbackBaseUrl = config.oauthCallbackBaseUrl
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>

  beforeEach(async () => {
    config.oauthCallbackBaseUrl = 'https://control.example.com'
    gateway = new MockGateway(NS)
    app = createApp(gateway as never)
    for (const server of CASES) {
      await gateway.createResource('mcpservers', consentServerResource(server, scope), NS)
    }
    gateway.seedSecret(CONSENT_SECRET.name, NS, { data: CONSENT_SECRET.data })
    await seedAllowlistedContext(
      gateway,
      'ctx',
      CASES.map(server => server.name),
      config.contextsNamespace
    )
    membership(mockPoolQuery, { contexts: { [MEMBER]: ['ctx'] } })
  })

  afterEach(() => {
    config.oauthCallbackBaseUrl = originalCallbackBaseUrl
  })

  const mint = (mcpServerName: string, userId: string) =>
    request(app)
      .post('/api/v1/internal/mcp-oauth/authorize-url')
      .set('Authorization', 'Bearer dev-rpc-proxy-token')
      .set('x-service-token', 'rpc-proxy')
      .send({ mcpServerName, userId, contextId: 'ctx' })

  it.each(CASES)('$what', async server => {
    const allowed = await mint(server.name, MEMBER)
    expect(allowed.status, allowed.text).toBe(server.refusal?.status ?? 200)
    if (server.refusal) expect(allowed.body).toEqual(server.refusal.body)

    const denied = await mint(server.name, STRANGER)
    expect({ status: denied.status, body: denied.body }).toEqual(
      server.refusal && server.beforeAccess
        ? server.refusal
        : { status: 403, body: { error: 'context_membership_denied' } }
    )

    const cr = await gateway.getResource('mcpservers', server.name, NS)
    const answer = mcpServerConsentConfig(cr as McpServerConsentInput)
    expect(answer.kind === 'ok').toBe(server.refusal === null)
    if (answer.kind !== 'not_oauth_server') expect(answer.grantScope).toBe(scope)
  })

  it.each(CASES.filter(server => server.refusal === null))('the admin API admits $what', server => {
    expect(validateMcpServerSpec(server.spec(scope))).toEqual([])
  })

  it('logs an incoherent remote once it is refused, and only for a user who may connect it', async () => {
    const output = capturePinoOutput('warn')
    const warnings = () =>
      output.records().filter(record => record.event === 'remote_oauth_spec_incoherent')
    try {
      expect((await mint('remote-bearer-body', STRANGER)).status).toBe(403)
      expect(warnings()).toEqual([])
      expect((await mint('remote-bearer-body', MEMBER)).status).toBe(409)
      expect(warnings()).toEqual([
        expect.objectContaining({
          mcpServerName: 'remote-bearer-body',
          reason: 'bearer_in_body',
          phase: 'consent',
        }),
      ])
    } finally {
      output.restore()
    }
  })
})
