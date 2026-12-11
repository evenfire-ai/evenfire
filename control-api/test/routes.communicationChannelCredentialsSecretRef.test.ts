import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { adminResourcesLogger, createAdminResourcesRouter } from '../src/routes/admin/resources.js'
import { K8sNotFoundError } from '../src/services/resourceService.js'

const gatewayMock = {
  createResource: vi.fn(),
  deleteResource: vi.fn(),
  getResource: vi.fn(),
  updateResource: vi.fn(),
  createSecret: vi.fn(),
  mergeSecret: vi.fn(),
  removeSecretKey: vi.fn(),
  deleteSecret: vi.fn(),
  getSecret: vi.fn(),
}

const CHANNELS = '/admin/communication-channels'
const OWN = 'cc-foo-credentials'
const FOREIGN = 'workflow-approval-request-reader-credentials'
const OWN_REF_TEXT = `must reference the credentials Secret "${OWN}"`
const CLEANUP_SKIPPED = 'Skipped CommunicationChannel credentials Secret cleanup'
const ENVELOPE = { 'telegram-bot-token': 'fixture-telegram-token' }
const IDENTITY = { uid: 'uid-secret', resourceVersion: '7' }

/** A channel without a provider, as the cluster stores it. */
const BARE_SPEC = { hostRef: 'h1' }

/**
 * Enables a provider that BARE_SPEC does not have. The provider transition check
 * reads the Secret the ref names for such a request, so "no Secret was read" can
 * only hold when the route answered before that check.
 */
const TELEGRAM_SPEC = {
  hostRef: 'h1',
  telegram: [{ channelId: '1', chatType: 'private', userIds: ['1'] }],
}

function makeApp(): express.Express {
  const app = express()
  app.use(express.json())
  app.use(createAdminResourcesRouter(gatewayMock as unknown as K8sGateway))
  app.use(clerumErrorHandler)
  return app
}

function storedChannel(spec: Record<string, unknown>): Record<string, unknown> {
  return {
    metadata: { name: 'foo', namespace: 'channels', uid: 'uid-foo', resourceVersion: '1' },
    spec,
  }
}

function expectNoSecretCall(): void {
  expect(gatewayMock.getSecret).not.toHaveBeenCalled()
  expect(gatewayMock.createSecret).not.toHaveBeenCalled()
  expect(gatewayMock.mergeSecret).not.toHaveBeenCalled()
  expect(gatewayMock.removeSecretKey).not.toHaveBeenCalled()
  expect(gatewayMock.deleteSecret).not.toHaveBeenCalled()
}

function expectChannelRead(): void {
  expect(gatewayMock.getResource).toHaveBeenCalledTimes(1)
  expect(gatewayMock.getResource).toHaveBeenCalledWith('communicationchannels', 'foo', 'channels')
}

describe('admin communicationchannels: credentialsSecretRef names the own Secret only', () => {
  beforeEach(() => {
    Object.values(gatewayMock).forEach(fn => fn.mockReset())
    // Every call succeeds, so a request that a route fails to refuse ends in 200 or 201.
    gatewayMock.getResource.mockResolvedValue(storedChannel(BARE_SPEC))
    gatewayMock.getSecret.mockImplementation(async (name: string) => ({
      metadata: { name, namespace: 'channels', ...IDENTITY },
      data: {
        'telegram-bot-token': Buffer.from('fixture-stored-token', 'utf8').toString('base64'),
      },
    }))
    gatewayMock.createResource.mockImplementation(
      async (
        _plural: string,
        body: { metadata: { name: string }; spec: Record<string, unknown> }
      ) => ({ metadata: { name: body.metadata.name, namespace: 'channels' }, spec: body.spec })
    )
    gatewayMock.updateResource.mockImplementation(
      async (_plural: string, name: string, body: { spec: Record<string, unknown> }) => ({
        metadata: { name, namespace: 'channels', resourceVersion: '2' },
        spec: body.spec,
      })
    )
    gatewayMock.deleteResource.mockResolvedValue({ deleted: true })
    gatewayMock.createSecret.mockResolvedValue({ name: OWN, ...IDENTITY })
    gatewayMock.mergeSecret.mockResolvedValue({})
    gatewayMock.removeSecretKey.mockResolvedValue({})
    gatewayMock.deleteSecret.mockResolvedValue({})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // ── Create ───────────────────────────────────────────────────────────────

  it.each([
    ['absent', {}],
    ['null', { credentialsSecretRef: null }],
  ])('POST with an envelope and no ref (%s)', async (_label, ref) => {
    const res = await request(makeApp())
      .post(CHANNELS)
      .send({
        metadata: { name: 'foo' },
        spec: { ...TELEGRAM_SPEC, ...ref },
        credentials: ENVELOPE,
      })

    expect(res.status).toBe(201)
    expect(gatewayMock.createSecret).toHaveBeenCalledWith(
      expect.objectContaining({ name: OWN, namespace: 'channels', stringData: ENVELOPE })
    )
    expect(gatewayMock.createResource).toHaveBeenCalledWith(
      'communicationchannels',
      expect.objectContaining({
        spec: { ...TELEGRAM_SPEC, credentialsSecretRef: { name: OWN } },
      }),
      'channels'
    )
  })

  it('POST with a provider and neither envelope nor ref', async () => {
    const res = await request(makeApp())
      .post(CHANNELS)
      .send({ metadata: { name: 'foo' }, spec: TELEGRAM_SPEC })

    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/requires credentials/)
    expect(res.body.error).toContain(OWN)
    expect(res.body.error).not.toContain('to an existing Secret')
  })

  it('POST with the own ref', async () => {
    const spec = { ...TELEGRAM_SPEC, credentialsSecretRef: { name: OWN } }

    const res = await request(makeApp())
      .post(CHANNELS)
      .send({ metadata: { name: 'foo' }, spec })

    expect(res.status).toBe(201)
    expect(gatewayMock.getSecret).toHaveBeenCalledWith(OWN, 'channels')
    expect(gatewayMock.createResource).toHaveBeenCalledWith(
      'communicationchannels',
      expect.objectContaining({ spec }),
      'channels'
    )
  })

  it('POST with a foreign ref', async () => {
    const res = await request(makeApp())
      .post(CHANNELS)
      .send({
        metadata: { name: 'foo' },
        spec: { ...TELEGRAM_SPEC, credentialsSecretRef: { name: FOREIGN } },
      })

    // The own-ref test above reaches the Secret read and the create with the same fixture.
    expect(res.status).toBe(400)
    expect(res.body.error).toContain(OWN_REF_TEXT)
    expect(res.body.error).toContain(`names "${FOREIGN}"`)
    expect(gatewayMock.createResource).not.toHaveBeenCalled()
    expectNoSecretCall()
  })

  it('POST with a foreign ref and an envelope', async () => {
    const res = await request(makeApp())
      .post(CHANNELS)
      .send({
        metadata: { name: 'foo' },
        spec: { ...TELEGRAM_SPEC, credentialsSecretRef: { name: FOREIGN } },
        credentials: ENVELOPE,
      })

    // The envelope test above reaches both creates with the same fixture.
    expect(res.status).toBe(400)
    expect(res.body.error).toContain(OWN_REF_TEXT)
    expect(gatewayMock.createResource).not.toHaveBeenCalled()
    expectNoSecretCall()
  })

  // ── Create and update ────────────────────────────────────────────────────

  it('refs that are not exactly the own ref', async () => {
    const refs: ReadonlyArray<readonly [string, unknown]> = [
      ['a string', OWN],
      ['an array', [{ name: OWN }]],
      ['an empty object', {}],
      ['an empty name', { name: '' }],
      ['a number as name', { name: 5 }],
      ['a padded own name', { name: ` ${OWN} ` }],
      ['an empty string', ''],
      ['false', false],
      ['zero', 0],
    ]
    const observed: Array<Record<string, unknown>> = []

    for (const method of ['POST', 'PUT'] as const) {
      for (const [label, credentialsSecretRef] of refs) {
        Object.values(gatewayMock).forEach(fn => fn.mockClear())
        // The stored own ref is what preserve would carry over a falsy request ref.
        gatewayMock.getResource.mockResolvedValue(
          storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name: OWN } })
        )
        const spec = { ...TELEGRAM_SPEC, credentialsSecretRef }
        const res =
          method === 'POST'
            ? await request(makeApp())
                .post(CHANNELS)
                .send({ metadata: { name: 'foo' }, spec })
            : await request(makeApp()).put(`${CHANNELS}/foo`).send({ spec })
        observed.push({
          case: `${method} ${label}`,
          status: res.status,
          namesOwnSecret: String(res.body.error).includes(OWN_REF_TEXT),
          channelReads: gatewayMock.getResource.mock.calls.length,
          secretReads: gatewayMock.getSecret.mock.calls.length,
          channelWrites:
            gatewayMock.createResource.mock.calls.length +
            gatewayMock.updateResource.mock.calls.length,
        })
      }
    }

    // Nine values for each of the two methods.
    expect(observed).toHaveLength(18)
    expect(observed).toEqual(
      observed.map(row => ({
        case: row.case,
        status: 400,
        namesOwnSecret: true,
        channelReads: 0,
        secretReads: 0,
        channelWrites: 0,
      }))
    )
  })

  // ── Update ───────────────────────────────────────────────────────────────

  it.each([
    ['absent', 'a stored own ref', {}, { credentialsSecretRef: { name: OWN } }],
    [
      'null',
      'a stored own ref',
      { credentialsSecretRef: null },
      { credentialsSecretRef: { name: OWN } },
    ],
    ['absent', 'no stored ref and an existing own Secret', {}, {}],
    ['null', 'no stored ref and an existing own Secret', { credentialsSecretRef: null }, {}],
  ])('PUT without a ref (%s, %s)', async (_label, _stored, requestRef, storedRef) => {
    gatewayMock.getResource.mockResolvedValue(storedChannel({ ...BARE_SPEC, ...storedRef }))

    const res = await request(makeApp())
      .put(`${CHANNELS}/foo`)
      .send({ spec: { ...TELEGRAM_SPEC, ...requestRef } })

    expect(res.status).toBe(200)
    expectChannelRead()
    expect(gatewayMock.updateResource).toHaveBeenCalledWith(
      'communicationchannels',
      'foo',
      expect.objectContaining({
        spec: { ...TELEGRAM_SPEC, credentialsSecretRef: { name: OWN } },
      }),
      'channels'
    )
  })

  describe('PUT with a foreign ref', () => {
    // The tests without a ref above reach the channel read and the write with the same fixture.
    it.each([
      ['an existing channel', () => Promise.resolve(storedChannel(BARE_SPEC))],
      [
        'a missing channel',
        () => Promise.reject(new K8sNotFoundError('communicationchannels/foo not found')),
      ],
    ])('in the request, for %s', async (_label, readChannel) => {
      gatewayMock.getResource.mockImplementation(readChannel)

      const res = await request(makeApp())
        .put(`${CHANNELS}/foo`)
        .send({ spec: { ...TELEGRAM_SPEC, credentialsSecretRef: { name: FOREIGN } } })

      expect(res.status).toBe(400)
      expect(res.body.error).toContain(OWN_REF_TEXT)
      expect(res.body.error).toContain(`names "${FOREIGN}"`)
      expect(gatewayMock.getResource).not.toHaveBeenCalled()
      expect(gatewayMock.updateResource).not.toHaveBeenCalled()
      expectNoSecretCall()
    })

    it('stored, with no ref in the request', async () => {
      gatewayMock.getResource.mockResolvedValue(
        storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name: FOREIGN } })
      )

      const res = await request(makeApp()).put(`${CHANNELS}/foo`).send({ spec: TELEGRAM_SPEC })

      expect(res.status).toBe(400)
      expect(res.body.error).toContain(OWN_REF_TEXT)
      expect(res.body.error).toContain(`names "${FOREIGN}"`)
      expectChannelRead()
      expect(gatewayMock.updateResource).not.toHaveBeenCalled()
      expectNoSecretCall()
    })
  })

  it('PUT with the own ref repairs a stored foreign ref', async () => {
    gatewayMock.getResource.mockResolvedValue(
      storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name: FOREIGN } })
    )
    const spec = { ...TELEGRAM_SPEC, credentialsSecretRef: { name: OWN } }

    const res = await request(makeApp()).put(`${CHANNELS}/foo`).send({ spec })

    expect(res.status).toBe(200)
    expect(gatewayMock.updateResource).toHaveBeenCalledWith(
      'communicationchannels',
      'foo',
      expect.objectContaining({ spec }),
      'channels'
    )
  })

  // ── Channel delete ───────────────────────────────────────────────────────

  describe('channel DELETE leaves a foreign Secret alone', () => {
    beforeEach(() => {
      gatewayMock.getResource.mockResolvedValue(
        storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name: FOREIGN } })
      )
    })

    it('deletes the channel and logs the skipped cleanup', async () => {
      const warn = vi.spyOn(adminResourcesLogger, 'warn').mockImplementation(() => undefined)

      const res = await request(makeApp()).delete(`${CHANNELS}/foo`)

      expect(res.status).toBe(200)
      expectChannelRead()
      expect(gatewayMock.deleteResource).toHaveBeenCalledWith(
        'communicationchannels',
        'foo',
        'channels'
      )
      expectNoSecretCall()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'foo',
          secretName: FOREIGN,
          namespace: 'channels',
          reason: 'foreign-credentials-secret-ref',
        }),
        CLEANUP_SKIPPED
      )
    })

    it('logs nothing when the channel delete fails', async () => {
      // The test above proves this spy sees the warning once the delete succeeds.
      const warn = vi.spyOn(adminResourcesLogger, 'warn').mockImplementation(() => undefined)
      gatewayMock.deleteResource.mockRejectedValue(new Error('channel delete failed'))

      const res = await request(makeApp()).delete(`${CHANNELS}/foo`)

      expect(res.status).toBe(500)
      expectChannelRead()
      expect(gatewayMock.deleteResource).toHaveBeenCalledWith(
        'communicationchannels',
        'foo',
        'channels'
      )
      expectNoSecretCall()
      expect(warn).not.toHaveBeenCalled()
    })
  })

  it('channel DELETE removes the own Secret', async () => {
    const warn = vi.spyOn(adminResourcesLogger, 'warn').mockImplementation(() => undefined)
    gatewayMock.getResource.mockResolvedValue(
      storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name: OWN } })
    )

    const res = await request(makeApp()).delete(`${CHANNELS}/foo`)

    expect(res.status).toBe(200)
    expect(gatewayMock.deleteSecret).toHaveBeenCalledWith(OWN, 'channels', IDENTITY)
    expect(warn).not.toHaveBeenCalled()
  })
})
