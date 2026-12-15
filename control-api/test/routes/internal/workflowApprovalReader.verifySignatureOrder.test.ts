import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHmac, randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../../../src/app.js'
import { encodeSlackTargetId } from '../../../src/utils/slackTargetId.js'
import { MockGateway } from '../../mockGateway.js'

vi.mock('../../../src/db.js', () => ({
  pool: { query: vi.fn() },
}))

const READER_TOKEN = 'dev-wa-reader-token'
const BOT_TOKEN = `xoxb-fixture-${randomUUID()}`
const SIGNING_SECRET = `fixture-signing-${randomUUID()}`
const WORKSPACE_ID = 'T0FIXTURE1'
const NAMESPACE = 'channels'
// A whole second: the helper's timestamp is Math.floor(Date.now() / 1000), so
// with any other clock value a timestamp 300 lower would be more than 300 s
// old and the boundary case could not be expressed.
const CLOCK_MS = 1_765_000_000_000
const ROUTE_ROOT = '/api/v1/internal/workflow-approval-reader/slack-targets'

type TargetState = 'ready' | 'notReady' | 'missing' | 'noSigningSecret'

const CHANNEL_NAMES: Record<TargetState, string> = {
  ready: 'slack-ready',
  notReady: 'slack-not-ready',
  missing: 'slack-missing',
  noSigningSecret: 'slack-no-signing-secret',
}

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

function slackSignature(secret: string, timestamp: string, body: Buffer): string {
  return `v0=${createHmac('sha256', secret)
    .update(`v0:${timestamp}:${body.toString('utf8')}`)
    .digest('hex')}`
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

async function seedChannel(
  gateway: MockGateway,
  name: string,
  spec: Record<string, unknown>
): Promise<void> {
  await gateway.createResource('communicationchannels', { metadata: { name }, spec }, NAMESPACE)
}

/** Seeds every target state except `missing`, which is never created. */
async function seedTargets(gateway: MockGateway): Promise<Record<TargetState, string>> {
  const readySpec = (secretName: string) => ({
    credentialsSecretRef: { name: secretName },
    hostRef: 'agent-a',
    slackSettings: {
      replyInThreads: true,
      replyOnlyWhenMentioned: true,
      workspaceId: WORKSPACE_ID,
    },
  })
  await seedChannel(gateway, CHANNEL_NAMES.ready, readySpec('slack-ready-credentials'))
  gateway.seedSecret('slack-ready-credentials', NAMESPACE, {
    data: {
      'slack-bot-token': b64(BOT_TOKEN),
      'slack-signing-secret': b64(SIGNING_SECRET),
    },
  })
  // Not ready: no hostRef, so resolveSlackTarget answers 409 after one read.
  await seedChannel(gateway, CHANNEL_NAMES.notReady, {
    credentialsSecretRef: { name: 'slack-not-ready-credentials' },
    slackSettings: { workspaceId: WORKSPACE_ID },
  })
  await seedChannel(
    gateway,
    CHANNEL_NAMES.noSigningSecret,
    readySpec('slack-no-signing-secret-credentials')
  )
  gateway.seedSecret('slack-no-signing-secret-credentials', NAMESPACE, {
    data: { 'slack-bot-token': b64(BOT_TOKEN) },
  })
  return {
    ready: encodeSlackTargetId(NAMESPACE, CHANNEL_NAMES.ready),
    notReady: encodeSlackTargetId(NAMESPACE, CHANNEL_NAMES.notReady),
    missing: encodeSlackTargetId(NAMESPACE, CHANNEL_NAMES.missing),
    noSigningSecret: encodeSlackTargetId(NAMESPACE, CHANNEL_NAMES.noSigningSecret),
  }
}

type VerifyBodyOptions = {
  timestamp?: string
  signature?: string
  botIdentity?: unknown
  empty?: 'timestamp' | 'signature' | 'rawBodyBase64'
}

/** A Slack-signed verify body; every field is valid unless an option says otherwise. */
function verifyBody(options: VerifyBodyOptions = {}): Record<string, unknown> {
  const rawBody = Buffer.from(JSON.stringify({ type: 'event_callback', team_id: WORKSPACE_ID }))
  const timestamp = options.timestamp ?? `${nowSeconds()}`
  const body: Record<string, unknown> = {
    rawBodyBase64: rawBody.toString('base64'),
    signature: options.signature ?? slackSignature(SIGNING_SECRET, timestamp, rawBody),
    timestamp,
    botIdentity: 'botIdentity' in options ? options.botIdentity : 'not_required',
  }
  if (options.empty) body[options.empty] = ''
  return body
}

type SlackRoute = 'verify-signature' | 'send-message' | 'update-message'

function post(
  app: ReturnType<typeof createApp>,
  route: SlackRoute,
  targetId: string,
  body: Record<string, unknown>
) {
  return request(app)
    .post(`${ROUTE_ROOT}/${encodeURIComponent(targetId)}/${route}`)
    .set('authorization', `Bearer ${READER_TOKEN}`)
    .set('x-service-token', 'workflow-approval-reader')
    .send(body)
}

const VERIFIED_BODY = {
  ok: true,
  hostRef: 'agent-a',
  communicationChannelRef: `${NAMESPACE}/${CHANNEL_NAMES.ready}`,
  providerWorkspaceId: WORKSPACE_ID,
  replyOnlyWhenMentioned: true,
  replyInThreads: true,
  channelName: CHANNEL_NAMES.ready,
  channelNamespace: NAMESPACE,
}

/**
 * What a complete request with a current timestamp gets on each target state,
 * and the K8s reads it costs: the liveness witness for every "no read" below.
 */
const WITNESS: Record<
  TargetState,
  { status: number; reads: { resource: number; secret: number } }
> = {
  ready: { status: 200, reads: { resource: 1, secret: 1 } },
  notReady: { status: 409, reads: { resource: 1, secret: 0 } },
  missing: { status: 404, reads: { resource: 1, secret: 0 } },
  noSigningSecret: { status: 409, reads: { resource: 1, secret: 1 } },
}

describe('X207 refuses an incomplete or stale Slack request before any K8s read', () => {
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>
  let targets: Record<TargetState, string>
  let getResource: ReturnType<typeof vi.spyOn>
  let getSecret: ReturnType<typeof vi.spyOn>

  function reads(): { resource: number; secret: number } {
    return { resource: getResource.mock.calls.length, secret: getSecret.mock.calls.length }
  }

  function resetReads(): void {
    getResource.mockClear()
    getSecret.mockClear()
  }

  /** Sends a complete current request on the target and checks its answer and read count. */
  async function expectWitness(state: TargetState): Promise<void> {
    resetReads()
    const res = await post(app, 'verify-signature', targets[state], verifyBody())
    expect(res.status).toBe(WITNESS[state].status)
    if (state === 'ready') expect(res.body).toEqual(VERIFIED_BODY)
    expect(reads()).toEqual(WITNESS[state].reads)
  }

  beforeEach(async () => {
    // Date only: faking the other timers would stall supertest's sockets.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(CLOCK_MS)
    gateway = new MockGateway(NAMESPACE)
    app = createApp(gateway as never)
    targets = await seedTargets(gateway)
    // The count starts here: seeding is not counted.
    getResource = vi.spyOn(gateway, 'getResource')
    getSecret = vi.spyOn(gateway, 'getSecret')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('(1) R245: a complete Slack-signed request with a current timestamp is verified after two reads', async () => {
    const res = await post(app, 'verify-signature', targets.ready, verifyBody())

    expect(res.status).toBe(200)
    expect(res.body).toEqual(VERIFIED_BODY)
    expect(reads()).toEqual({ resource: 1, secret: 1 })
  })

  const INCOMPLETE_BODIES: Array<[string, VerifyBodyOptions]> = [
    ['an empty timestamp', { empty: 'timestamp' }],
    ['an empty signature', { empty: 'signature' }],
    ['an empty rawBodyBase64', { empty: 'rawBodyBase64' }],
    ['an invalid botIdentity', { botIdentity: 'sometimes' }],
  ]

  it('(2) R246: an incomplete body on a ready target is refused 400 with no read', async () => {
    for (const [label, options] of INCOMPLETE_BODIES) {
      resetReads()
      const res = await post(app, 'verify-signature', targets.ready, verifyBody(options))
      expect(res.status, label).toBe(400)
      expect(res.body, label).toEqual({ error: 'invalid_signature_payload' })
      expect(reads(), label).toEqual({ resource: 0, secret: 0 })
    }
    await expectWitness('ready')
  })

  it.each(['notReady', 'missing'] as const)(
    '(3) R247: an incomplete body on a %s target is refused 400 with no read',
    async state => {
      for (const [label, options] of INCOMPLETE_BODIES) {
        resetReads()
        const res = await post(app, 'verify-signature', targets[state], verifyBody(options))
        expect(res.status, label).toBe(400)
        expect(res.body, label).toEqual({ error: 'invalid_signature_payload' })
        expect(reads(), label).toEqual({ resource: 0, secret: 0 })
      }
      await expectWitness(state)
    }
  )

  const STALE_TIMESTAMPS: Array<[string, () => string]> = [
    ['301 s old', () => `${nowSeconds() - 301}`],
    ['301 s ahead', () => `${nowSeconds() + 301}`],
    ['non-numeric', () => 'not-a-number'],
  ]

  it.each(['ready', 'noSigningSecret'] as const)(
    '(4) R248, R249: a stale or non-numeric timestamp on a %s target is refused 401 with no read',
    async state => {
      for (const [label, timestamp] of STALE_TIMESTAMPS) {
        resetReads()
        const res = await post(
          app,
          'verify-signature',
          targets[state],
          verifyBody({ timestamp: timestamp() })
        )
        expect(res.status, label).toBe(401)
        expect(res.body, label).toEqual({ error: 'invalid_provider_signature' })
        expect(reads(), label).toEqual({ resource: 0, secret: 0 })
      }
      await expectWitness(state)
    }
  )

  describe('(5) R250, R253 (a), R254 (a): a target id that does not decode', () => {
    const UNDECODABLE_TARGET_ID = 'slack:not-a-target-id'
    const SEND_BODY = { channelId: 'C123', text: 'agent reply' }
    const UPDATE_BODY = { channelId: 'C123', messageTs: '1710000000.000002', text: 'agent reply' }

    function stubSlackWebApi(ts: string) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true, ts }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      )
      vi.stubGlobal('fetch', fetchMock)
      return fetchMock
    }

    it('verify-signature answers 400 invalid_target_id with no read', async () => {
      const res = await post(app, 'verify-signature', UNDECODABLE_TARGET_ID, verifyBody())
      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'invalid_target_id' })
      expect(reads()).toEqual({ resource: 0, secret: 0 })

      await expectWitness('ready')
    })

    it('send-message answers 400 invalid_target_id with no read', async () => {
      const fetchMock = stubSlackWebApi('1710000000.000003')

      const res = await post(app, 'send-message', UNDECODABLE_TARGET_ID, SEND_BODY)
      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'invalid_target_id' })
      expect(reads()).toEqual({ resource: 0, secret: 0 })

      // Witness: the same route on decodable ids, through the same counter.
      resetReads()
      const sent = await post(app, 'send-message', targets.ready, SEND_BODY)
      expect(sent.status).toBe(200)
      expect(sent.body).toEqual({ ok: true, ts: '1710000000.000003' })
      expect(reads()).toEqual({ resource: 1, secret: 1 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]?.[0]).toContain('/chat.postMessage')

      resetReads()
      const missing = await post(app, 'send-message', targets.missing, SEND_BODY)
      expect(missing.status).toBe(404)
      expect(reads()).toEqual({ resource: 1, secret: 0 })
    })

    it('update-message answers 400 invalid_target_id with no read', async () => {
      const fetchMock = stubSlackWebApi('1710000000.000002')

      const res = await post(app, 'update-message', UNDECODABLE_TARGET_ID, UPDATE_BODY)
      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'invalid_target_id' })
      expect(reads()).toEqual({ resource: 0, secret: 0 })

      // Witness: the same route on decodable ids, through the same counter.
      resetReads()
      const updated = await post(app, 'update-message', targets.ready, UPDATE_BODY)
      expect(updated.status).toBe(200)
      expect(updated.body).toEqual({ ok: true, ts: '1710000000.000002' })
      expect(reads()).toEqual({ resource: 1, secret: 1 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]?.[0]).toContain('/chat.update')

      resetReads()
      const missing = await post(app, 'update-message', targets.missing, UPDATE_BODY)
      expect(missing.status).toBe(404)
      expect(reads()).toEqual({ resource: 1, secret: 0 })
    })
  })

  it('(6) R251: a current timestamp with a wrong signature still costs two reads and is refused 401', async () => {
    const res = await post(
      app,
      'verify-signature',
      targets.ready,
      verifyBody({ signature: 'v0=fixture-not-the-signature' })
    )

    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'invalid_provider_signature' })
    expect(reads()).toEqual({ resource: 1, secret: 1 })
  })

  it('(7) R252 (a): a timestamp exactly 300 s old with a valid signature is accepted', async () => {
    expect(Date.now() % 1000).toBe(0)
    const res = await post(
      app,
      'verify-signature',
      targets.ready,
      verifyBody({ timestamp: `${nowSeconds() - 300}` })
    )

    expect(res.status).toBe(200)
    expect(res.body).toEqual(VERIFIED_BODY)
    expect(reads()).toEqual({ resource: 1, secret: 1 })
  })
})
