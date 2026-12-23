import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { adminResourcesLogger, createAdminResourcesRouter } from '../src/routes/admin/resources.js'
import { K8sNotFoundError } from '../src/services/resourceService.js'

// The channel delete disables the channel's account rows and deletes its
// refused messages in the database; these route tests have no database, so the
// services are replaced and their calls asserted where the delete succeeds.
const identityMocks = vi.hoisted(() => ({
  disableCommunicationChannelAccounts: vi.fn(),
}))
vi.mock('../src/services/externalChannelIdentityService.js', () => identityMocks)
const refusedMessagesMocks = vi.hoisted(() => ({
  deleteRefusedMessagesOfChannel: vi.fn(),
}))
vi.mock('../src/services/externalChannelRefusedMessages.js', () => refusedMessagesMocks)

const gatewayMock = {
  createResource: vi.fn(),
  deleteResource: vi.fn(),
  getResource: vi.fn(),
  updateResource: vi.fn(),
  mutateResource: vi.fn(),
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
const FOREIGN_REF_CODE = 'communication_channel_credentials_secret_ref_foreign'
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

/** Compares all Secret calls at once, so a failure shows every one the route made. */
function expectNoSecretCall(): void {
  const { getSecret, createSecret, mergeSecret, removeSecretKey, deleteSecret } = gatewayMock
  expect({
    getSecret: getSecret.mock.calls,
    createSecret: createSecret.mock.calls,
    mergeSecret: mergeSecret.mock.calls,
    removeSecretKey: removeSecretKey.mock.calls,
    deleteSecret: deleteSecret.mock.calls,
  }).toEqual({
    getSecret: [],
    createSecret: [],
    mergeSecret: [],
    removeSecretKey: [],
    deleteSecret: [],
  })
}

function expectChannelRead(): void {
  expect(gatewayMock.getResource).toHaveBeenCalledTimes(1)
  expect(gatewayMock.getResource).toHaveBeenCalledWith('communicationchannels', 'foo', 'channels')
}

describe('admin communicationchannels: credentialsSecretRef names the own Secret only', () => {
  beforeEach(() => {
    Object.values(gatewayMock).forEach(fn => fn.mockReset())
    identityMocks.disableCommunicationChannelAccounts.mockReset().mockResolvedValue(0)
    refusedMessagesMocks.deleteRefusedMessagesOfChannel.mockReset().mockResolvedValue(0)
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
    gatewayMock.mutateResource.mockResolvedValue({})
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
    expect(res.body.error).not.toContain('to an existing Secret')
    expect(res.body.error).toContain(OWN)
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
    expect.soft(res.status).toBe(400)
    expectNoSecretCall()
    expect(gatewayMock.createResource).not.toHaveBeenCalled()
    expect(res.body.error).toContain(OWN_REF_TEXT)
    expect(res.body.error).toContain(`names "${FOREIGN}"`)
    expect(res.body.error).toContain(
      'The channel reader is granted access to no other Secret. Set "spec.credentialsSecretRef" to '
    )
    // A PUT that enables no new provider is accepted when the Secret it names
    // does not exist, and leaves the channel without credentials, so the Secret
    // goes first.
    expect(res.body.error).toContain(
      'with a PUT of the channel, after creating that Secret with the provider credentials of the channel'
    )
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
    expect.soft(res.status).toBe(400)
    expectNoSecretCall()
    expect(gatewayMock.createResource).not.toHaveBeenCalled()
    expect(res.body.error).toContain(OWN_REF_TEXT)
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

      expect.soft(res.status).toBe(400)
      expect(gatewayMock.getResource).not.toHaveBeenCalled()
      expect(gatewayMock.updateResource).not.toHaveBeenCalled()
      expectNoSecretCall()
      expect(res.body.error).toContain(OWN_REF_TEXT)
      expect(res.body.error).toContain(`names "${FOREIGN}"`)
    })

    it('stored, with no ref in the request', async () => {
      gatewayMock.getResource.mockResolvedValue(
        storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name: FOREIGN } })
      )

      const res = await request(makeApp()).put(`${CHANNELS}/foo`).send({ spec: TELEGRAM_SPEC })

      expect.soft(res.status).toBe(400)
      expectChannelRead()
      expect(gatewayMock.updateResource).not.toHaveBeenCalled()
      expectNoSecretCall()
      expect(res.body.error).toContain(OWN_REF_TEXT)
      expect(res.body.error).toContain(`names "${FOREIGN}"`)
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
      expect(identityMocks.disableCommunicationChannelAccounts).toHaveBeenCalledExactlyOnceWith(
        'channels/foo'
      )
      expect(refusedMessagesMocks.deleteRefusedMessagesOfChannel).toHaveBeenCalledExactlyOnceWith(
        'uid-foo'
      )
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

    it('answers 200 and logs the error when the cleanup of the refused messages fails', async () => {
      vi.spyOn(adminResourcesLogger, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(adminResourcesLogger, 'error').mockImplementation(() => undefined)
      const err = new Error('fixture: the database is gone')
      refusedMessagesMocks.deleteRefusedMessagesOfChannel.mockRejectedValueOnce(err)

      const res = await request(makeApp()).delete(`${CHANNELS}/foo`)

      expect(res.status).toBe(200)
      expect(error).toHaveBeenCalledExactlyOnceWith(
        { communicationChannelRef: 'channels/foo', err },
        'CommunicationChannel delete succeeded but the cleanup of its refused messages failed'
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
    expect(identityMocks.disableCommunicationChannelAccounts).toHaveBeenCalledExactlyOnceWith(
      'channels/foo'
    )
    expect(refusedMessagesMocks.deleteRefusedMessagesOfChannel).toHaveBeenCalledExactlyOnceWith(
      'uid-foo'
    )
    expect(warn).not.toHaveBeenCalled()
  })

  // ── Credentials routes ───────────────────────────────────────────────────

  describe('credentials PUT refuses a foreign stored ref', () => {
    it.each([
      ['another Secret', FOREIGN],
      ['a padded own name', ` ${OWN} `],
    ])('%s', async (_label, name) => {
      gatewayMock.getResource.mockResolvedValue(
        storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name } })
      )

      const res = await request(makeApp()).put(`${CHANNELS}/foo/credentials`).send(ENVELOPE)

      expect.soft(res.status).toBe(409)
      expectChannelRead()
      expectNoSecretCall()
      expect(gatewayMock.mutateResource).not.toHaveBeenCalled()
      expect(res.body.code).toBe(FOREIGN_REF_CODE)
      expect(res.body.error).toContain(OWN_REF_TEXT)
    })

    it('and merges into the own Secret', async () => {
      gatewayMock.getResource.mockResolvedValue(
        storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name: OWN } })
      )

      const res = await request(makeApp()).put(`${CHANNELS}/foo/credentials`).send(ENVELOPE)

      expect(res.status).toBe(200)
      expect(res.body.rotated).toBe(true)
      expect(gatewayMock.mergeSecret).toHaveBeenCalledWith(
        expect.objectContaining({ name: OWN, namespace: 'channels', stringData: ENVELOPE })
      )
    })
  })

  describe('credential key DELETE refuses a foreign stored ref', () => {
    it('another Secret', async () => {
      gatewayMock.getResource.mockResolvedValue(
        storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name: FOREIGN } })
      )

      const res = await request(makeApp()).delete(`${CHANNELS}/foo/credentials/telegram-bot-token`)

      expect.soft(res.status).toBe(409)
      expectChannelRead()
      expectNoSecretCall()
      expect(res.body.code).toBe(FOREIGN_REF_CODE)
      expect(res.body.error).toContain(OWN_REF_TEXT)
    })

    it('and removes the key from the own Secret', async () => {
      gatewayMock.getResource.mockResolvedValue(
        storedChannel({ ...BARE_SPEC, credentialsSecretRef: { name: OWN } })
      )

      const res = await request(makeApp()).delete(`${CHANNELS}/foo/credentials/telegram-bot-token`)

      expect(res.status).toBe(200)
      expect(gatewayMock.removeSecretKey).toHaveBeenCalledWith({
        name: OWN,
        namespace: 'channels',
        key: 'telegram-bot-token',
      })
    })
  })

  // ── Unchanged: no ref, and a missing channel ─────────────────────────────

  describe.each([
    ['no ref', {}],
    ['an empty ref name', { credentialsSecretRef: { name: '' } }],
  ])("no ref and an empty ref name keep today's behaviour (%s)", (_label, storedRef) => {
    beforeEach(() => {
      gatewayMock.getResource.mockResolvedValue(storedChannel({ ...BARE_SPEC, ...storedRef }))
    })

    it('credentials PUT creates the own Secret and writes the ref', async () => {
      const res = await request(makeApp()).put(`${CHANNELS}/foo/credentials`).send(ENVELOPE)

      expect(res.status).toBe(200)
      expect(res.body.rotated).toBe(false)
      expect(gatewayMock.createSecret).toHaveBeenCalledWith(
        expect.objectContaining({ name: OWN, namespace: 'channels', stringData: ENVELOPE })
      )
      expect(gatewayMock.mutateResource).toHaveBeenCalledExactlyOnceWith(
        'communicationchannels',
        'foo',
        expect.any(Function),
        'channels'
      )
      const mutate = gatewayMock.mutateResource.mock.calls[0]![2]
      expect(mutate(storedChannel({ ...BARE_SPEC, ...storedRef }))).toEqual({
        spec: { ...BARE_SPEC, credentialsSecretRef: { name: OWN } },
      })
    })

    it('credential key DELETE answers 404', async () => {
      const res = await request(makeApp()).delete(`${CHANNELS}/foo/credentials/telegram-bot-token`)

      expect(res.status).toBe(404)
      expect(res.body).toEqual({ error: 'credentials_secret_not_found' })
      expectChannelRead()
      expectNoSecretCall()
    })

    it('channel DELETE skips the Secret without a warning', async () => {
      const warn = vi.spyOn(adminResourcesLogger, 'warn').mockImplementation(() => undefined)

      const res = await request(makeApp()).delete(`${CHANNELS}/foo`)

      expect(res.status).toBe(200)
      expect(gatewayMock.deleteResource).toHaveBeenCalledWith(
        'communicationchannels',
        'foo',
        'channels'
      )
      expectNoSecretCall()
      expect(warn).not.toHaveBeenCalled()
    })
  })

  it.each([
    [
      'credentials PUT',
      (app: express.Express) => request(app).put(`${CHANNELS}/foo/credentials`).send(ENVELOPE),
    ],
    [
      'credential key DELETE',
      (app: express.Express) =>
        request(app).delete(`${CHANNELS}/foo/credentials/telegram-bot-token`),
    ],
    ['channel DELETE', (app: express.Express) => request(app).delete(`${CHANNELS}/foo`)],
    [
      'channel PUT with the own ref',
      (app: express.Express) =>
        request(app)
          .put(`${CHANNELS}/foo`)
          .send({ spec: { ...TELEGRAM_SPEC, credentialsSecretRef: { name: OWN } } }),
    ],
  ])('a missing channel answers 404 (%s)', async (_label, send) => {
    gatewayMock.getResource.mockRejectedValue(
      new K8sNotFoundError('communicationchannels/foo not found')
    )

    const res = await send(makeApp())

    expect(res.status).toBe(404)
    expectChannelRead()
    expect(gatewayMock.updateResource).not.toHaveBeenCalled()
    expect(gatewayMock.deleteResource).not.toHaveBeenCalled()
    expectNoSecretCall()
  })
})
