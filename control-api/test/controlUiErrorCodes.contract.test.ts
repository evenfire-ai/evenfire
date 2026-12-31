import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import * as k8s from '@kubernetes/client-node'
import { readFileSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { pino } from 'pino'
import request from 'supertest'
import { config } from '../src/config.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import type { UiAuthedRequest } from '../src/middleware/controlUIAuth.js'
import { correlationIdMiddleware } from '../src/middleware/correlationId.js'
import { createAdminAuthRouter } from '../src/routes/admin/auth.js'
import { createAdminResourcesRouter } from '../src/routes/admin/resources.js'
import {
  MemberRemovalBusyError,
  REPLACED_ADMIN_BUSY,
} from '../src/services/directory/memberRemovalBusy.js'
import { ResourceService } from '../src/services/resourceService.js'
import { SecretService } from '../src/services/secretService.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'

/**
 * Control UI reads the same file, so each refusal below comes from the real
 * route. The Kubernetes errors come from the real client against a local HTTP
 * server: the client gives the body of an error as text, not as an object.
 */
type Answer = { status: number; body: Record<string, unknown> }
const contract = JSON.parse(
  readFileSync(
    new URL('../../tests/contracts/control-ui-error-codes.json', import.meta.url),
    'utf8'
  )
) as Record<
  'adminInvitation' | 'adminPasswordReset' | 'communicationChannel',
  Record<string, Answer>
>

const pendingDesktopInvitation = vi.hoisted(() => vi.fn())
const completeInvitation = vi.hoisted(() => vi.fn())
vi.mock('../src/services/adminAuthService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/adminAuthService.js')>()),
  completeControlAdminInvitation: completeInvitation,
}))
vi.mock('../src/services/controlAdminInvitationRegistrationService.js', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../src/services/controlAdminInvitationRegistrationService.js')
  >()),
  validateControlAdminInvitationToken: async () => ({
    email: 'invitee@example.com',
    invitationUuid: 'fixture-invitation-id',
  }),
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  getPendingMemberInvitationForEmail: pendingDesktopInvitation,
}))
vi.mock('../src/middleware/rateLimitMiddleware.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/middleware/rateLimitMiddleware.js')>()),
  rateLimitMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}))

const NS = config.communicationChannelsNamespace
const CHANNEL = `/apis/clerum.io/v1alpha1/namespaces/${NS}/communicationchannels/sales`
const CHANNELS = CHANNEL.slice(0, -'/sales'.length)
const SECRET = `/api/v1/namespaces/${NS}/secrets/cc-sales-credentials`
const SECRETS = SECRET.slice(0, -'/cc-sales-credentials'.length)

/** A header of every apiserver answer, which must not reach a log. */
const AUDIT_ID = 'fixture-audit-id'

/** The metav1.Status of the apiserver for a refused call. */
function status(code: number, reason: string, message: string): Answer {
  return {
    status: code,
    body: {
      kind: 'Status',
      apiVersion: 'v1',
      metadata: {},
      status: 'Failure',
      message,
      reason,
      code,
    },
  }
}
const channelGone = status(404, 'NotFound', 'communicationchannels.clerum.io "sales" not found')
const channelExists = status(
  409,
  'AlreadyExists',
  'communicationchannels.clerum.io "sales" already exists'
)
const secretGone = status(404, 'NotFound', 'secrets "cc-sales-credentials" not found')
const secretExists = status(409, 'AlreadyExists', 'secrets "cc-sales-credentials" already exists')

const base64 = (value: string) => Buffer.from(value, 'utf8').toString('base64')
const secret = (...keys: string[]): Answer => ({
  status: 200,
  body: {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: 'cc-sales-credentials',
      namespace: NS,
      uid: 'secret-uid',
      resourceVersion: '1',
    },
    type: 'Opaque',
    data: Object.fromEntries(keys.map(key => [key, base64(`fixture-${key}`)])),
  },
})
const channel = (spec: Record<string, unknown>): Answer => ({
  status: 200,
  body: {
    apiVersion: 'clerum.io/v1alpha1',
    kind: 'CommunicationChannel',
    metadata: { name: 'sales', namespace: NS, uid: 'channel-uid', resourceVersion: '1' },
    spec,
  },
})

const OWN_REF = { credentialsSecretRef: { name: 'cc-sales-credentials' } }
const PLAIN = { hostRef: 'agent-a' }
const TELEGRAM = { hostRef: 'agent-a', telegramSettings: { botHandle: '@sales_bot' } }
const SLACK = { hostRef: 'agent-a', slackSettings: { botHandle: 'Sales' } }
const TELEGRAM_KEY = { 'telegram-bot-token': 'fixture-token' }

/** The answers of the apiserver by `METHOD path`; a list is used up in order. */
let answers: Record<string, Answer | Answer[]>
let calls: string[]
/** The lines that the requests logged, as written. */
let logged: string[]
let server: Server
let gateway: K8sGateway

beforeAll(async () => {
  server = createServer((req, res) => {
    const call = `${req.method} ${new URL(req.url!, 'http://apiserver').pathname}`
    calls.push(call)
    const entry = answers[call]
    const answer = Array.isArray(entry) ? entry.shift() : entry
    req.resume()
    if (!answer) {
      res.writeHead(500).end(`unexpected ${call}`)
      return
    }
    res.writeHead(answer.status, { 'content-type': 'application/json', 'audit-id': AUDIT_ID })
    res.end(JSON.stringify(answer.body))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const kubeConfig = new k8s.KubeConfig()
  kubeConfig.loadFromClusterAndUser(
    {
      name: 'local',
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      skipTLSVerify: true,
    },
    { name: 'local' }
  )
  const resources = new ResourceService(kubeConfig.makeApiClient(k8s.CustomObjectsApi), NS, {
    communicationchannels: NS,
  })
  const secrets = new SecretService(kubeConfig.makeApiClient(k8s.CoreV1Api), NS)
  // The same delegation as K8sGateway, which only loads its config from a file.
  gateway = {
    getResource: resources.getResource.bind(resources),
    createResource: resources.createResource.bind(resources),
    updateResource: resources.updateResource.bind(resources),
    mutateResource: resources.mutateResource.bind(resources),
    getSecret: secrets.getSecret.bind(secrets),
    createSecret: secrets.createSecretSnapshot.bind(secrets),
    mergeSecret: secrets.mergeSecretSnapshot.bind(secrets),
    removeSecretKey: secrets.removeSecretKeySnapshot.bind(secrets),
    deleteSecret: secrets.deleteSecret.bind(secrets),
  } as unknown as K8sGateway
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

beforeEach(() => {
  answers = {}
  calls = []
  logged = []
  pendingDesktopInvitation.mockReset().mockResolvedValue(null)
})

function app(): express.Express {
  const instance = express()
  instance.use(correlationIdMiddleware)
  instance.use((req, _res, next) => {
    req.log = pino({ base: null, timestamp: false }, { write: line => void logged.push(line) })
    next()
  })
  instance.use(express.json())
  instance.use((req: UiAuthedRequest, _res, next) => {
    req.adminAuth = { sub: 'admin-id' } as UiAuthedRequest['adminAuth']
    next()
  })
  instance.use(createAdminAuthRouter(fakeChannelGateway({ channels: [] })))
  instance.use(createAdminResourcesRouter(gateway))
  instance.use(clerumErrorHandler)
  return instance
}

const ROUTE = '/admin/communication-channels'
const create = (body: object) =>
  request(app())
    .post(ROUTE)
    .send({ metadata: { name: 'sales' }, ...body })
const edit = (spec: object, extra: object = {}) =>
  request(app())
    .put(`${ROUTE}/sales`)
    .send({ spec, ...extra })
const saveCredentials = () => request(app()).put(`${ROUTE}/sales/credentials`).send(TELEGRAM_KEY)
const deleteCredential = () =>
  request(app()).delete(`${ROUTE}/sales/credentials/telegram-bot-token`)

type Case = [
  name: string,
  answers: () => typeof answers,
  send: () => request.Test,
  lastCall: string,
]

describe('the channel refusals that carry a code', () => {
  const cases: Case[] = [
    [
      'name_taken_by_channel',
      () => ({ [`POST ${CHANNELS}`]: channelExists }),
      () => create({ spec: PLAIN }),
      `POST ${CHANNELS}`,
    ],
    [
      'name_taken_by_channel',
      () => ({
        [`POST ${SECRETS}`]: { ...secret('telegram-bot-token'), status: 201 },
        [`POST ${CHANNELS}`]: channelExists,
        [`GET ${SECRET}`]: secret('telegram-bot-token'),
        [`DELETE ${SECRET}`]: { status: 200, body: { kind: 'Status', status: 'Success' } },
      }),
      () => create({ spec: TELEGRAM, credentials: TELEGRAM_KEY }),
      // The Secret of the refused create is removed before the answer.
      `DELETE ${SECRET}`,
    ],
    [
      'name_taken_by_secret',
      () => ({ [`POST ${SECRETS}`]: secretExists }),
      () => create({ spec: TELEGRAM, credentials: TELEGRAM_KEY }),
      `POST ${SECRETS}`,
    ],
    [
      'not_found_on_read',
      () => ({ [`GET ${CHANNEL}`]: channelGone }),
      () => edit(PLAIN),
      `GET ${CHANNEL}`,
    ],
    [
      'not_found_on_read',
      () => ({
        [`GET ${CHANNEL}`]: [channel(PLAIN), channelGone],
        [`GET ${SECRET}`]: secretGone,
      }),
      () => edit(PLAIN),
      `GET ${CHANNEL}`,
    ],
    [
      'not_found_on_write',
      () => ({
        [`GET ${CHANNEL}`]: channel(PLAIN),
        [`GET ${SECRET}`]: secretGone,
        [`PUT ${CHANNEL}`]: channelGone,
      }),
      () => edit(PLAIN),
      `PUT ${CHANNEL}`,
    ],
    [
      'not_found_on_read',
      () => ({ [`GET ${CHANNEL}`]: channelGone }),
      saveCredentials,
      `GET ${CHANNEL}`,
    ],
    [
      'not_found_on_write',
      () => ({
        [`GET ${CHANNEL}`]: channel(PLAIN),
        [`POST ${SECRETS}`]: { ...secret('telegram-bot-token'), status: 201 },
        [`PUT ${CHANNEL}`]: channelGone,
      }),
      saveCredentials,
      `PUT ${CHANNEL}`,
    ],
    [
      'not_found_on_read',
      () => ({ [`GET ${CHANNEL}`]: channelGone }),
      deleteCredential,
      `GET ${CHANNEL}`,
    ],
  ]

  it.each(cases)('%s (%#)', async (name, prepare, send, lastCall) => {
    answers = prepare()
    const res = await send()
    const expected = contract.communicationChannel[name]!
    expect(res.status).toBe(expected.status)
    expect(res.body).toEqual({
      ...expected.body,
      correlationId: res.headers['x-correlation-id'],
    })
    expect(calls.at(-1)).toBe(lastCall)
  })

  const credentialCases: Array<[string, () => typeof answers, () => request.Test]> = [
    [
      'credential_required_on_create',
      () => ({}),
      () => create({ spec: SLACK, credentials: { 'slack-bot-token': 'fixture-token' } }),
    ],
    [
      'credential_required_on_edit',
      () => ({
        [`GET ${CHANNEL}`]: channel({ ...TELEGRAM, ...OWN_REF }),
        [`GET ${SECRET}`]: secret('telegram-bot-token'),
      }),
      () => edit({ ...TELEGRAM, ...SLACK }),
    ],
    [
      // The stored Secret holds both keys, so only the envelope lacks one.
      'credential_required_in_envelope',
      () => ({ [`GET ${SECRET}`]: secret('slack-bot-token', 'slack-signing-secret') }),
      () =>
        create({
          spec: { ...SLACK, ...OWN_REF },
          credentials: { 'slack-bot-token': 'fixture-token' },
        }),
    ],
    [
      'bot_token_required_to_open',
      () => ({
        [`GET ${CHANNEL}`]: channel({
          ...SLACK,
          ...OWN_REF,
          access: { mode: 'members', users: [], teams: [] },
        }),
        [`GET ${SECRET}`]: secret('slack-signing-secret'),
      }),
      () =>
        edit(SLACK, {
          accessChange: {
            base: { hostRef: 'agent-a', mode: 'members', users: [], teams: [] },
            access: { mode: 'workspace' },
          },
        }),
    ],
  ]

  it.each(credentialCases)('%s', async (name, prepare, send) => {
    answers = prepare()
    const res = await send()
    expect({ status: res.status, body: res.body }).toEqual(contract.communicationChannel[name])
    expect(calls.filter(call => !call.startsWith('GET '))).toEqual([])
  })

  it('logs what the global handler logs for the same error, plus the code', async () => {
    const correlationId = '11111111-1111-4111-8111-111111111111'
    const send = async (save: () => request.Test) => {
      logged = []
      const res = await save().set('x-correlation-id', correlationId)
      expect(res.status).toBe(409)
      expect(logged).toHaveLength(1)
      return logged[0]!
    }
    answers = { [`GET ${CHANNEL}`]: channel(TELEGRAM), [`POST ${SECRETS}`]: secretExists }
    // The same refused create of a Secret: this route leaves it to the global handler.
    const global = await send(saveCredentials)
    const coded = await send(() => create({ spec: TELEGRAM, credentials: TELEGRAM_KEY }))

    expect(JSON.parse(global)).toMatchObject({ event: 'forwarded_client_error', correlationId })
    expect(JSON.parse(coded)).toEqual({
      ...JSON.parse(global),
      code: 'communication_channel_name_taken',
    })
    expect(coded).not.toContain(AUDIT_ID)
    expect(coded).not.toContain('metadata')
  })

  it('has a save for every refusal of the contract', () => {
    expect(new Set([...cases, ...credentialCases].map(([name]) => name))).toEqual(
      new Set(Object.keys(contract.communicationChannel))
    )
  })
})

describe('the same status with another cause carries no code', () => {
  const conflict = status(
    409,
    'Conflict',
    'Operation cannot be fulfilled on communicationchannels.clerum.io "sales": it already exists'
  )
  const noNamespace = status(404, 'NotFound', `namespaces "${NS}" not found`)

  const cases: Case[] = [
    [
      'a create refused by a conflict',
      () => ({ [`POST ${CHANNELS}`]: conflict }),
      () => create({ spec: PLAIN }),
      `POST ${CHANNELS}`,
    ],
    [
      'a create without its namespace',
      () => ({ [`POST ${SECRETS}`]: noNamespace }),
      () => create({ spec: TELEGRAM, credentials: TELEGRAM_KEY }),
      `POST ${SECRETS}`,
    ],
    [
      'saved credentials whose Secret is gone',
      () => ({
        [`GET ${CHANNEL}`]: channel({ ...TELEGRAM, ...OWN_REF }),
        [`GET ${SECRET}`]: secretGone,
      }),
      saveCredentials,
      `GET ${SECRET}`,
    ],
    [
      'saved credentials whose Secret already exists',
      () => ({ [`GET ${CHANNEL}`]: channel(TELEGRAM), [`POST ${SECRETS}`]: secretExists }),
      saveCredentials,
      `POST ${SECRETS}`,
    ],
    [
      'a deleted credential whose Secret is gone',
      () => ({
        [`GET ${CHANNEL}`]: channel({ ...TELEGRAM, ...OWN_REF }),
        [`GET ${SECRET}`]: secretGone,
      }),
      deleteCredential,
      `GET ${SECRET}`,
    ],
  ]

  it.each(cases)('%s', async (_name, prepare, send, lastCall) => {
    answers = prepare()
    // Read before the request, which uses up the lists.
    const refused = answers[lastCall] as Answer
    const res = await send()
    expect(res.status).toBe(refused.status)
    expect(res.body).toEqual({
      error: refused.body.message,
      correlationId: res.headers['x-correlation-id'],
    })
    expect(calls.at(-1)).toBe(lastCall)
  })

  it('an edit that lost a race keeps its reason', async () => {
    answers = {
      [`GET ${CHANNEL}`]: channel(PLAIN),
      [`GET ${SECRET}`]: secretGone,
      [`PUT ${CHANNEL}`]: conflict,
    }
    const res = await edit(PLAIN)
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'conflict', reason: 'resource_changed' })
  })

  it.each([
    [
      'a provider without any credentials',
      () => ({}),
      () => create({ spec: TELEGRAM }),
      /requires credentials\. Supply a "credentials" envelope/,
    ],
    [
      'a credentials Secret that cannot be read',
      () => ({
        [`GET ${CHANNEL}`]: channel({ ...TELEGRAM, ...OWN_REF }),
        [`GET ${SECRET}`]: status(403, 'Forbidden', 'secrets is forbidden'),
      }),
      () => edit({ ...TELEGRAM, ...SLACK }),
      /^Cannot read the credentials Secret/,
    ],
  ])('%s', async (_name, prepare, send, error) => {
    answers = prepare()
    const res = await send()
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: expect.stringMatching(error) })
  })
})

describe('the refusals of the public admin forms that carry a code', () => {
  const INVITATION = {
    token: 'fixture-invitation',
    email: 'invitee@example.com',
    username: 'new-admin',
    password: 'fixture-password',
  }
  const invalidInvitations: Record<string, object> = {
    invalid_username: { username: 'a b' },
    invalid_password: { password: 'fixture' },
    invalid_member_password: { useSameMemberPassword: false, memberPassword: 'fixture' },
  }

  const { removal_busy: removalBusy, ...invalidForms } = contract.adminInvitation

  it('has a form for every refusal of the contract', () => {
    expect(Object.keys(invalidInvitations)).toEqual(Object.keys(invalidForms))
  })

  it('invitation: removal_busy', async () => {
    pendingDesktopInvitation.mockResolvedValue(null)
    completeInvitation.mockRejectedValueOnce(
      new MemberRemovalBusyError(new Error('fixture lock failure'), REPLACED_ADMIN_BUSY)
    )
    const res = await request(app())
      .post('/admin/auth/control-admin-invitations/complete')
      .set('x-correlation-id', String(removalBusy!.body.correlationId))
      .send(INVITATION)
    expect(completeInvitation).toHaveBeenCalledTimes(1)
    expect({ status: res.status, body: res.body }).toEqual(removalBusy)
    expect(res.headers['retry-after']).toBe('5')
  })

  it.each(Object.entries(invalidForms))('invitation: %s', async (code, expected) => {
    pendingDesktopInvitation.mockResolvedValue({ id: 'desktop-invitation', teams: [] })
    const res = await request(app())
      .post('/admin/auth/control-admin-invitations/complete')
      .send({ ...INVITATION, ...invalidInvitations[code] })
    expect({ status: res.status, body: res.body }).toEqual(expected)
  })

  it('password reset: invalid_password', async () => {
    const res = await request(app())
      .post('/admin/auth/password-reset/complete')
      .send({ token: 'fixture-reset', email: 'admin@example.com', password: 'x'.repeat(257) })
    expect({ status: res.status, body: res.body }).toEqual(
      contract.adminPasswordReset.invalid_password
    )
  })

  it.each([
    [
      '/admin/auth/control-admin-invitations/complete',
      { ...INVITATION, username: '' },
      'token, email, username and password are required',
    ],
    [
      '/admin/auth/control-admin-invitations/complete',
      { ...INVITATION, email: 'nobody' },
      'email must be valid',
    ],
    [
      '/admin/auth/password-reset/complete',
      { token: 'fixture-reset', email: 'admin@example.com' },
      'token, email and password are required',
    ],
  ])('another 400 of %s carries no code (%#)', async (path, body, error) => {
    const res = await request(app()).post(path).send(body)
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error })
  })
})
