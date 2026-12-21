import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import {
  OidcAttemptRejectedError,
  OidcCallerCancelledError,
  OidcCredentialConfigurationError,
  OidcPersistenceFailure,
  OidcProviderIncompatibleError,
  OidcProviderUnavailableError,
} from '../src/oidc/protocolResult.js'
import {
  createExternalOidcProfileFlowRouter,
  oidcAttemptFingerprint,
} from '../src/routes/external/oidcProfileFlow.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import { createOidcR5ProtocolFixture } from './helpers/oidcR5ProtocolFixture.js'

/** What the route's own logger (component oidc_profile_flow) is asked to write. */
const flowLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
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

const provider = createOidcR5ProtocolFixture({ hostPrefix: 'refusal-log' }).provider
const registrationId = provider.registrationId
const STATE = 'S'.repeat(43)
const BINDING = 'B'.repeat(43)
const SENTINEL_URL = 'https://sentinel-leak.example.test/secret-path'

beforeEach(() => {
  for (const method of Object.values(flowLog)) method.mockReset()
})

function appFor(engine: object, now: () => number = () => 0) {
  const app = express()
  app.use(express.json())
  app.use(
    createExternalOidcProfileFlowRouter(fakeChannelGateway({ channels: [] }), {
      getProvider: () => provider,
      createEngine: () => engine as never,
      now,
    })
  )
  return app
}

function loggedText(): string {
  return JSON.stringify(Object.values(flowLog).map(method => method.mock.calls))
}

function complete(app: express.Express, requestId?: string) {
  const call = request(app).post('/external/oidc/profile-flow/complete')
  if (requestId) call.set('x-request-id', requestId)
  return call.send({ state: STATE, code: 'code', browserBinding: BINDING })
}

describe('one log line per refused OIDC sign-in request', () => {
  it('logs a provider incompatibility on start, then a rejection on complete, and leaks no foreign message', async () => {
    const message = 'OIDC endpoints do not share the configured issuer site'
    const app = appFor({
      beginIdentityProofAttempt: vi
        .fn()
        .mockRejectedValue(new OidcProviderIncompatibleError(message)),
      completeIdentityProofAttempt: vi
        .fn()
        .mockRejectedValue(new OidcAttemptRejectedError('issuer-binding', `bad ${SENTINEL_URL}`)),
    })
    const started = await request(app)
      .post('/external/oidc/profile-flow/attempts')
      .set('x-request-id', 'req-1')
      .send({ browserBinding: BINDING })
    expect(started.status).toBe(503)
    expect(started.body).toEqual({ error: 'oidc_provider_incompatible' })
    expect(flowLog.error.mock.calls.map(([fields]) => fields)).toEqual([
      {
        event: 'oidc_provider_incompatible',
        registrationId,
        requestId: 'req-1',
        errorClass: 'OidcProviderIncompatibleError',
        reason: 'unsupported-provider-profile',
        detail: message,
      },
    ])

    const completed = await complete(app, 'req-2')
    expect(completed.status).toBe(400)
    expect(completed.body).toEqual({ error: 'oidc_attempt_rejected' })
    expect(flowLog.warn.mock.calls.map(([fields]) => fields)).toEqual([
      {
        event: 'oidc_attempt_rejected',
        registrationId,
        requestId: 'req-2',
        attemptReason: 'issuer-binding',
        attemptFingerprint: oidcAttemptFingerprint(STATE),
      },
    ])
    expect(oidcAttemptFingerprint(STATE)).toMatch(/^[0-9a-f]{16}$/)

    const unavailableBegin = vi.fn().mockRejectedValue(new OidcProviderUnavailableError())
    const unavailable = appFor({ beginIdentityProofAttempt: unavailableBegin })
    const unavailableResponse = await request(unavailable)
      .post('/external/oidc/profile-flow/attempts')
      .send({ browserBinding: BINDING })
    expect(unavailableResponse.status).toBe(503)
    expect(unavailableResponse.body).toEqual({ error: 'oidc_provider_unavailable' })
    expect(unavailableBegin).toHaveBeenCalledTimes(1)
    expect(flowLog.error).toHaveBeenCalledTimes(1)
    expect(flowLog.warn).toHaveBeenCalledTimes(1)
    const text = loggedText()
    expect(text).not.toContain(SENTINEL_URL)
    expect(text).not.toContain(STATE)
  })

  it('logs the credential configuration error class', async () => {
    const app = appFor({
      beginIdentityProofAttempt: vi.fn().mockRejectedValue(new OidcCredentialConfigurationError()),
    })
    const response = await request(app)
      .post('/external/oidc/profile-flow/attempts')
      .send({ browserBinding: BINDING })
    expect(response.body).toEqual({ error: 'oidc_configuration_unavailable' })
    expect(flowLog.error.mock.calls.map(([fields]) => fields)).toEqual([
      {
        event: 'oidc_provider_incompatible',
        registrationId,
        errorClass: 'OidcCredentialConfigurationError',
        reason: 'unsupported-provider-profile',
        detail: 'OIDC provider credential is unavailable',
      },
    ])
  })

  it('omits requestId when the header is absent', async () => {
    const app = appFor({
      completeIdentityProofAttempt: vi
        .fn()
        .mockRejectedValue(new OidcAttemptRejectedError('expired-or-replayed', 'x')),
    })
    await complete(app)
    expect(flowLog.warn).toHaveBeenCalledTimes(1)
    expect(Object.keys(flowLog.warn.mock.calls[0]![0])).not.toContain('requestId')
  })

  it('a wrong client secret logs the token endpoint refusal', async () => {
    // The transport's own error for a non-2xx token endpoint answer.
    const message = 'OIDC endpoint rejected the supported protocol request'
    const app = appFor({
      completeIdentityProofAttempt: vi
        .fn()
        .mockRejectedValue(new OidcProviderIncompatibleError(message)),
    })
    const response = await complete(app, 'req-3')
    expect(response.status).toBe(503)
    expect(response.body).toEqual({ error: 'oidc_provider_incompatible' })
    expect(flowLog.error.mock.calls.map(([fields]) => fields)).toEqual([
      {
        event: 'oidc_provider_incompatible',
        registrationId,
        requestId: 'req-3',
        errorClass: 'OidcProviderIncompatibleError',
        reason: 'unsupported-provider-profile',
        detail: message,
      },
    ])
  })

  it('throttles per cause', async () => {
    let clock = 0
    const engine = {
      completeIdentityProofAttempt: vi.fn(async (input: { code: string }) => {
        throw new OidcAttemptRejectedError(
          input.code === 'a' ? 'issuer-binding' : 'expired-or-replayed',
          'm'
        )
      }),
    }
    const app = appFor(engine, () => clock)
    const post = (code: string) =>
      request(app)
        .post('/external/oidc/profile-flow/complete')
        .send({ state: STATE, code, browserBinding: BINDING })
    await post('a')
    clock = 1_000
    await post('a')
    expect(flowLog.warn).toHaveBeenCalledTimes(1)
    await post('b')
    expect(flowLog.warn).toHaveBeenCalledTimes(2)
    clock = 60_000
    await post('a')
    expect(flowLog.warn).toHaveBeenCalledTimes(3)
    const last = flowLog.warn.mock.calls[2]![0]
    expect(last).toMatchObject({ attemptReason: 'issuer-binding', suppressed: 1 })
    expect(flowLog.warn.mock.calls[0]![0]).not.toHaveProperty('suppressed')
  })

  it('throttles provider incompatibilities per cause for a full minute and logs the reason', async () => {
    const network = new OidcProviderIncompatibleError('network', 'untrusted-endpoint')
    const begin = vi
      .fn()
      .mockRejectedValueOnce(new OidcProviderIncompatibleError('pinned'))
      .mockRejectedValueOnce(new OidcProviderIncompatibleError('site'))
      .mockRejectedValueOnce(new OidcProviderIncompatibleError('pinned'))
      .mockRejectedValueOnce(new OidcProviderIncompatibleError('pinned'))
      .mockRejectedValueOnce(network)
    let clock = 0
    const app = appFor({ beginIdentityProofAttempt: begin }, () => clock)
    for (const at of [0, 1_000, 59_999, 60_000, 60_000]) {
      clock = at
      const response = await request(app)
        .post('/external/oidc/profile-flow/attempts')
        .send({ browserBinding: BINDING })
      expect(response.body).toEqual({ error: 'oidc_provider_incompatible' })
    }
    expect(begin).toHaveBeenCalledTimes(5)
    expect(
      flowLog.error.mock.calls.map(([fields]) => [fields.reason, fields.detail, fields.suppressed])
    ).toEqual([
      ['unsupported-provider-profile', 'pinned', undefined],
      ['unsupported-provider-profile', 'site', undefined],
      ['unsupported-provider-profile', 'pinned', 1],
      ['untrusted-endpoint', 'network', undefined],
    ])
  })

  it('fingerprints an attempt state with the first 16 hex characters of its SHA-256', () => {
    expect(oidcAttemptFingerprint('abc')).toBe('ba7816bf8f01cfea')
  })

  it('logs the credential configuration error with the cancel route request context', async () => {
    const cancel = vi.fn().mockRejectedValue(new OidcCredentialConfigurationError())
    const app = appFor({ cancelIdentityProofAttempt: cancel })
    const response = await request(app)
      .post('/external/oidc/profile-flow/cancel')
      .set('x-request-id', 'req-c')
      .send({ state: STATE, browserBinding: BINDING })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(response.body).toEqual({ error: 'oidc_configuration_unavailable' })
    expect(flowLog.error.mock.calls.map(([fields]) => fields)).toEqual([
      {
        event: 'oidc_provider_incompatible',
        registrationId,
        requestId: 'req-c',
        errorClass: 'OidcCredentialConfigurationError',
        reason: 'unsupported-provider-profile',
        detail: 'OIDC provider credential is unavailable',
      },
    ])
  })

  it('logs no line for an unavailable provider, an unexpected error, storage or a cancelled operation', async () => {
    const begin = vi
      .fn()
      .mockRejectedValueOnce(new OidcProviderIncompatibleError('control'))
      .mockRejectedValueOnce(new OidcProviderUnavailableError())
      .mockRejectedValueOnce(new Error(`connect failed ${SENTINEL_URL}`))
      .mockRejectedValueOnce(new OidcPersistenceFailure('insert'))
      .mockRejectedValueOnce(new OidcCallerCancelledError())
    const app = appFor({ beginIdentityProofAttempt: begin })
    const post = () =>
      request(app).post('/external/oidc/profile-flow/attempts').send({ browserBinding: BINDING })

    const control = await post()
    expect(control.body).toEqual({ error: 'oidc_provider_incompatible' })
    expect(flowLog.error).toHaveBeenCalledTimes(1)

    expect((await post()).body).toEqual({ error: 'oidc_provider_unavailable' })
    expect((await post()).body).toEqual({ error: 'oidc_unavailable' })
    expect((await post()).body).toEqual({ error: 'oidc_storage_unavailable' })
    expect((await post()).body).toMatchObject({ error: 'oidc_operation_cancelled' })
    expect(begin).toHaveBeenCalledTimes(5)
    expect(flowLog.error).toHaveBeenCalledTimes(1)
    expect(flowLog.warn).not.toHaveBeenCalled()
    expect(loggedText()).not.toContain(SENTINEL_URL)
  })
})
