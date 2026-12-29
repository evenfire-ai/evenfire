import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { createExternalOidcProfileFlowRouter } from '../src/routes/external/oidcProfileFlow.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import { OIDC_R5_PUBLIC_IP, createOidcR5ProtocolFixture } from './helpers/oidcR5ProtocolFixture.js'

const flowLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

const network = vi.hoisted(() => ({
  lookup: vi.fn(),
  transport: vi.fn(),
  routes: new Map<string, (input: unknown) => Promise<unknown>>(),
}))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const rootLogger = new Proxy(actual.rootLogger, {
    get(target, prop, receiver) {
      if (prop !== 'child') return Reflect.get(target, prop, receiver)
      return (bindings: Record<string, unknown>, options?: object) =>
        bindings?.component === 'oidc_profile_flow' ? flowLog : target.child(bindings, options)
    },
  })
  return { ...actual, rootLogger }
})

vi.mock('node:dns/promises', () => ({
  lookup: (hostname: string) => network.lookup(hostname),
}))

vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
  return {
    ...actual,
    pinnedFetch: (url: string, field: string, options: PinnedFetchOptions = {}) =>
      actual.pinnedFetch(url, field, {
        ...options,
        transport: input => network.transport(input),
      }),
  }
})

function registerFixture(fixture: ReturnType<typeof createOidcR5ProtocolFixture>): void {
  for (const endpoint of [
    fixture.issuer,
    fixture.authorizationEndpoint,
    fixture.tokenEndpoint,
    fixture.jwksUri,
  ]) {
    network.routes.set(new URL(endpoint).hostname, input => fixture.transport(input as never))
  }
}

beforeEach(() => {
  for (const method of Object.values(flowLog)) method.mockReset()
  network.routes.clear()
  network.lookup.mockReset().mockResolvedValue([{ address: OIDC_R5_PUBLIC_IP, family: 4 }])
  network.transport.mockReset().mockImplementation((input: { url: string }) => {
    const route = network.routes.get(new URL(input.url).hostname)
    if (!route) throw new Error('Unexpected OIDC provider request')
    return route(input)
  })
})

describe('refusal log through the real protocol engine', () => {
  it('logs one issuer-binding line when the callback carries no issuer', async () => {
    const fixture = createOidcR5ProtocolFixture({ hostPrefix: 'refusal-log-int' })
    registerFixture(fixture)
    const app = express()
    app.use(express.json())
    app.use(
      createExternalOidcProfileFlowRouter(fakeChannelGateway({ channels: [] }), {
        getProvider: () => fixture.provider,
        createEngine: () => fixture.engine,
      })
    )
    const { state, browserBinding } = await fixture.begin()

    const response = await request(app)
      .post('/external/oidc/profile-flow/complete')
      .send({ state, code: 'r5-fixture-code', browserBinding })

    expect(response.status).toBe(400)
    expect(response.body).toEqual({ error: 'oidc_attempt_rejected' })
    expect(flowLog.warn).toHaveBeenCalledTimes(1)
    expect(flowLog.warn.mock.calls[0]![0]).toMatchObject({
      event: 'oidc_attempt_rejected',
      registrationId: fixture.provider.registrationId,
      attemptReason: 'issuer-binding',
    })
  })

  it('logs the token endpoint refusal when the token endpoint answers 401', async () => {
    const fixture = createOidcR5ProtocolFixture({ hostPrefix: 'refusal-log-401', tokenStatus: 401 })
    registerFixture(fixture)
    const app = express()
    app.use(express.json())
    app.use(
      createExternalOidcProfileFlowRouter(fakeChannelGateway({ channels: [] }), {
        getProvider: () => fixture.provider,
        createEngine: () => fixture.engine,
      })
    )
    const { state, browserBinding } = await fixture.begin()

    const response = await request(app)
      .post('/external/oidc/profile-flow/complete')
      .set('x-request-id', 'req-401')
      .send({ state, code: 'r5-fixture-code', browserBinding, issuer: fixture.issuer })

    expect(response.status).toBe(503)
    expect(response.body).toEqual({ error: 'oidc_provider_incompatible' })
    expect(fixture.tokenRequests).toHaveLength(1)
    expect(flowLog.error.mock.calls.map(([fields]) => fields)).toEqual([
      {
        event: 'oidc_provider_incompatible',
        registrationId: fixture.provider.registrationId,
        requestId: 'req-401',
        errorClass: 'OidcProviderIncompatibleError',
        reason: 'unsupported-provider-profile',
        detail: 'OIDC endpoint rejected the supported protocol request',
      },
    ])
  })
})
