import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminResourcesRouter } from '../src/routes/admin/resources.js'

type CredentialsSecretNameVector = { channel: string; secret: string }

/**
 * Host Context Controller reads the same file: the Secret name control-api writes
 * is the only one it grants to a channel's reader.
 */
const vectors = JSON.parse(
  readFileSync(
    new URL(
      '../../tests/contracts/communication-channel-credentials-secret-names.json',
      import.meta.url
    ),
    'utf8'
  )
) as CredentialsSecretNameVector[]

const ENVELOPE = { 'telegram-bot-token': 'fixture-telegram-token' }
const TELEGRAM_SPEC = {
  hostRef: 'h1',
  telegram: [{ channelId: '1', chatType: 'private', userIds: ['1'] }],
}

const gatewayMock = {
  createResource: vi.fn(),
  getResource: vi.fn(),
  mutateResource: vi.fn(),
  createSecret: vi.fn(),
  getSecret: vi.fn(),
}

function makeApp(): express.Express {
  const app = express()
  app.use(express.json())
  app.use(createAdminResourcesRouter(gatewayMock as unknown as K8sGateway))
  app.use(clerumErrorHandler)
  return app
}

describe('CommunicationChannel credentials Secret name contract', () => {
  beforeEach(() => {
    Object.values(gatewayMock).forEach(fn => fn.mockReset())
    gatewayMock.createSecret.mockResolvedValue({})
    gatewayMock.getSecret.mockResolvedValue({
      data: {
        'telegram-bot-token': Buffer.from('fixture-stored-token', 'utf8').toString('base64'),
      },
    })
    gatewayMock.createResource.mockImplementation(
      async (_plural: string, body: { metadata: unknown; spec: Record<string, unknown> }) => ({
        metadata: body.metadata,
        spec: body.spec,
      })
    )
  })

  it('has enough vectors', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(5)
  })

  it.each(vectors)(
    'POST with an envelope stores the credentials of $channel in $secret',
    async ({ channel, secret }) => {
      const res = await request(makeApp())
        .post('/admin/communication-channels')
        .send({ metadata: { name: channel }, spec: TELEGRAM_SPEC, credentials: ENVELOPE })

      expect(res.status).toBe(201)
      expect(gatewayMock.createSecret).toHaveBeenCalledWith(
        expect.objectContaining({ name: secret })
      )
      expect(gatewayMock.createResource).toHaveBeenCalledWith(
        'communicationchannels',
        expect.objectContaining({
          spec: { ...TELEGRAM_SPEC, credentialsSecretRef: { name: secret } },
        }),
        'channels'
      )
    }
  )

  it.each(vectors)(
    'credentials PUT on $channel without a ref creates and references $secret',
    async ({ channel, secret }) => {
      let stored = {
        metadata: { name: channel, namespace: 'channels' },
        spec: { hostRef: 'h1' } as Record<string, unknown>,
      }
      gatewayMock.getResource.mockResolvedValue(stored)
      gatewayMock.mutateResource.mockImplementation(
        async (
          plural: string,
          name: string,
          mutate: (current: typeof stored) => { spec: Record<string, unknown> },
          namespace: string
        ) => {
          expect([plural, name, namespace]).toEqual(['communicationchannels', channel, 'channels'])
          stored = { ...stored, spec: mutate(stored).spec }
          return stored
        }
      )

      const res = await request(makeApp())
        .put(`/admin/communication-channels/${channel}/credentials`)
        .send(ENVELOPE)

      expect(res.status).toBe(200)
      expect(gatewayMock.createSecret).toHaveBeenCalledWith(
        expect.objectContaining({ name: secret })
      )
      expect(stored.spec).toEqual({ hostRef: 'h1', credentialsSecretRef: { name: secret } })
    }
  )

  it.each(vectors)('POST of $channel accepts a ref to $secret', async ({ channel, secret }) => {
    const spec = { ...TELEGRAM_SPEC, credentialsSecretRef: { name: secret } }

    const res = await request(makeApp())
      .post('/admin/communication-channels')
      .send({ metadata: { name: channel }, spec })

    expect(res.status).toBe(201)
    expect(gatewayMock.createResource).toHaveBeenCalledWith(
      'communicationchannels',
      expect.objectContaining({ spec }),
      'channels'
    )
  })
})
