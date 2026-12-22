import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { config } from '../src/config.js'
import type { K8sGateway } from '../src/k8s.js'
import { adminResourcesLogger, createAdminResourcesRouter } from '../src/routes/admin/resources.js'
import { channelSaveCluster } from './helpers/channelSaveCluster.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from './helpers/fakeSlackAuthTest.js'

// The CC delete disables the channel's account rows in the database;
// these route tests have no database, so the service is replaced and its call
// asserted where the delete succeeds.
const identityMocks = vi.hoisted(() => ({
  disableCommunicationChannelAccounts: vi.fn(),
}))
vi.mock('../src/services/externalChannelIdentityService.js', () => identityMocks)

// vi.fn() arrays mirror the pattern in routes.adminChannelSecrets.test.ts —
// minimal hand-crafted gateway double that exposes only the K8sGateway methods
// the CC-credentials cascade touches. K8sGateway has no `patchResource`; the
// credentials save changes one field of the channel through `mutateResource`.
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
  listResource: vi.fn(),
}

// A request that carries slack-bot-token runs the one-app-per-channel check
// when the stored channel has Slack on: the check asks Slack's auth.test for
// that token and lists the other channels. Slack is answered locally, and the
// cluster holds no other channel.
const SLACK_TEAM = 'T0FIXTURE1'
const SLACK_BOT = 'U0CREDBOT01'
let fakeSlack: FakeSlackAuthTest
let previousSlackApiRoot: string

beforeAll(async () => {
  fakeSlack = await startFakeSlackAuthTest()
  previousSlackApiRoot = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = fakeSlack.baseUrl
})

afterAll(async () => {
  config.workflowApprovalSlackApiRoot = previousSlackApiRoot
  await fakeSlack.close()
})

function makeApp(): express.Express {
  const app = express()
  app.use(express.json())
  app.use(createAdminResourcesRouter(gatewayMock as unknown as K8sGateway))
  return app
}

describe('admin communicationchannels — credentials cascade', () => {
  beforeEach(() => {
    Object.values(gatewayMock).forEach(fn => fn.mockReset())
    gatewayMock.listResource.mockResolvedValue([])
    fakeSlack.reset()
    identityMocks.disableCommunicationChannelAccounts.mockReset().mockResolvedValue(0)
  })

  // ── B4: mandatory credentials for provider CommunicationChannels ─────────

  it('B4: POST provider CC (telegram) WITHOUT credentials envelope → 400', async () => {
    const res = await request(makeApp())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'bot' },
        spec: {
          hostRef: 'h1',
          telegram: [{ channelId: '1', chatType: 'private', userIds: ['123'] }],
          // No credentials envelope, no credentialsSecretRef
        },
      })

    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/credentials/)
  })

  it('B4: POST provider CC (telegram) WITH credentials envelope → 201 (creates Secret + CC)', async () => {
    gatewayMock.createSecret.mockResolvedValue({ name: 'cc-bot-credentials' })
    gatewayMock.createResource.mockResolvedValue({
      metadata: { name: 'bot', namespace: 'channels' },
      spec: {
        hostRef: 'h1',
        telegram: [{ channelId: '1', chatType: 'private', userIds: ['123'] }],
        credentialsSecretRef: { name: 'cc-bot-credentials' },
      },
    })

    const res = await request(makeApp())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'bot' },
        spec: {
          hostRef: 'h1',
          telegram: [{ channelId: '1', chatType: 'private', userIds: ['123'] }],
        },
        credentials: { 'telegram-bot-token': 'tg-abc' },
      })

    expect(res.status).toBe(201)
  })

  it('B4: POST provider CC (telegram) WITH credentialsSecretRef already in spec → ok (no 400)', async () => {
    // A user may create the channel's own credentials Secret first and reference it.
    // The Secret must actually hold the provider's key: since #312 a ref alone
    // no longer proves the provider can work (routes.providerTransition.test.ts).
    gatewayMock.getSecret.mockResolvedValue({ data: { 'telegram-bot-token': 'dGc=' } })
    gatewayMock.createResource.mockResolvedValue({
      metadata: { name: 'bot', namespace: 'channels' },
      spec: { hostRef: 'h1', credentialsSecretRef: { name: 'cc-bot-credentials' } },
    })

    const res = await request(makeApp())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'bot' },
        spec: {
          hostRef: 'h1',
          telegram: [{ channelId: '1', chatType: 'private', userIds: ['123'] }],
          credentialsSecretRef: { name: 'cc-bot-credentials' },
        },
      })

    expect(res.status).toBe(201)
  })

  it('B4: POST CC with NO provider fields (hostRef only) → ok (no credentials required)', async () => {
    gatewayMock.createResource.mockResolvedValue({
      metadata: { name: 'bare', namespace: 'channels' },
      spec: { hostRef: 'h1' },
    })

    const res = await request(makeApp())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'bare' },
        spec: { hostRef: 'h1' },
      })

    expect(res.status).toBe(201)
  })

  it('B4: PUT re-injects credentialsSecretRef when existing cc-<name>-credentials Secret is found', async () => {
    // The PUT body does NOT include credentialsSecretRef.
    // The existing CC also has no credentialsSecretRef.
    // BUT the conventional cc-<name>-credentials Secret EXISTS.
    const e404 = Object.assign(new Error('not found'), { statusCode: 404 })
    gatewayMock.getResource.mockRejectedValue(e404) // existing CC 404 → no existing ref
    // Holds the Telegram key, so enabling telegram on a channel that had no
    // provider before passes the #312 transition check and the assertion under
    // test stays about ref re-injection.
    gatewayMock.getSecret.mockResolvedValue({
      metadata: { name: 'cc-bot-credentials' },
      data: { 'telegram-bot-token': 'dGc=' },
    })
    gatewayMock.updateResource.mockResolvedValue({
      metadata: { name: 'bot', namespace: 'channels' },
      spec: { hostRef: 'h1', credentialsSecretRef: { name: 'cc-bot-credentials' } },
    })

    const res = await request(makeApp())
      .put('/admin/communicationchannels/bot')
      .send({
        spec: {
          hostRef: 'h1',
          telegram: [{ channelId: '1', chatType: 'private', userIds: ['123'] }],
          // No credentialsSecretRef in the incoming body
        },
      })

    expect(res.status).toBe(200)
    expect(gatewayMock.getResource).toHaveBeenCalledTimes(1)
    // The ref must have been re-injected by preserveCommunicationChannelCredentialsSecretRef
    expect(gatewayMock.updateResource).toHaveBeenCalledWith(
      'communicationchannels',
      'bot',
      expect.objectContaining({
        spec: expect.objectContaining({
          credentialsSecretRef: { name: 'cc-bot-credentials' },
        }),
      }),
      'channels'
    )
  })

  it('POST communicationchannels with credentials creates Secret + CC and injects credentialsSecretRef', async () => {
    gatewayMock.createSecret.mockResolvedValue({
      name: 'cc-foo-credentials',
      uid: 'uid-cc-foo-credentials',
      resourceVersion: '1',
    })
    gatewayMock.createResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: {
        hostRef: 'h1',
        telegram: [{ channelId: '1', chatType: 'private', userIds: ['1'] }],
        credentialsSecretRef: { name: 'cc-foo-credentials' },
      },
    })

    const res = await request(makeApp())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'foo' },
        spec: {
          hostRef: 'h1',
          telegram: [{ channelId: '1', chatType: 'private', userIds: ['1'] }],
        },
        credentials: { 'telegram-bot-token': 'tg-token' },
      })

    expect(res.status).toBe(201)
    expect(gatewayMock.createSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-foo-credentials',
        namespace: 'channels',
        stringData: { 'telegram-bot-token': 'tg-token' },
      })
    )
    expect(gatewayMock.createResource).toHaveBeenCalledWith(
      'communicationchannels',
      expect.objectContaining({
        spec: expect.objectContaining({
          credentialsSecretRef: { name: 'cc-foo-credentials' },
        }),
      }),
      'channels'
    )
    // `credentials` envelope must not be passed through to K8s.
    const createCall = gatewayMock.createResource.mock.calls[0]
    expect(createCall[1]).not.toHaveProperty('credentials')
  })

  it('POST: rolls back Secret if CC create fails', async () => {
    gatewayMock.createSecret.mockResolvedValue({
      name: 'cc-foo-credentials',
      uid: 'uid-cc-foo-credentials',
      resourceVersion: '1',
    })
    gatewayMock.createResource.mockRejectedValue(new Error('CC create failed'))
    gatewayMock.deleteSecret.mockResolvedValue({})

    const res = await request(makeApp())
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'foo' },
        spec: {
          hostRef: 'h1',
          telegram: [{ channelId: '1', chatType: 'private', userIds: ['1'] }],
        },
        credentials: { 'telegram-bot-token': 'tg-token' },
      })

    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(gatewayMock.deleteSecret).toHaveBeenCalledWith('cc-foo-credentials', 'channels', {
      uid: 'uid-cc-foo-credentials',
      resourceVersion: '1',
    })
  })

  it('PUT /admin/communication-channels/:name/credentials patches existing Secret', async () => {
    gatewayMock.getResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: {
        hostRef: 'h1',
        slackSettings: { botHandle: 'Fixture Bot' },
        credentialsSecretRef: { name: 'cc-foo-credentials' },
      },
    })
    gatewayMock.mergeSecret.mockResolvedValue({
      name: 'cc-foo-credentials',
      namespace: 'channels',
      keys: ['slack-bot-token', 'telegram-bot-token'],
    })

    fakeSlack.identity('slack-token', SLACK_TEAM, SLACK_BOT)

    const res = await request(makeApp())
      .put('/admin/communication-channels/foo/credentials')
      .send({ 'telegram-bot-token': 'new-token', 'slack-bot-token': 'slack-token' })

    expect(res.status).toBe(200)
    // The check ran: it asked Slack for the sent token and found no peer.
    expect(fakeSlack.requests.map(entry => entry.token)).toEqual(['slack-token'])
    expect(res.body).toEqual({
      name: 'foo',
      secretName: 'cc-foo-credentials',
      namespace: 'channels',
      rotated: true,
      rotatedKeys: ['slack-bot-token', 'telegram-bot-token'],
    })
    expect(gatewayMock.mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-foo-credentials',
        namespace: 'channels',
        stringData: { 'telegram-bot-token': 'new-token', 'slack-bot-token': 'slack-token' },
      })
    )
    // Existing-ref branch must NOT recreate the Secret or rewrite the CC.
    expect(gatewayMock.createSecret).not.toHaveBeenCalled()
    expect(gatewayMock.mutateResource).not.toHaveBeenCalled()
  })

  it('SECURITY: PUT credentials (rotated:true) response is names-only and leaks no secret VALUE', async () => {
    // Regression for a pre-existing confidentiality leak (blame 5d663a4): the
    // rotated:true branch used to respond `result: merged`, and `merged` is the
    // full k8s Secret returned by patchNamespacedSecret — its `.data` carries
    // the base64 VALUES of every stored key, INCLUDING keys the caller never
    // sent. Those values then travel in the HTTP response body into surfaces
    // that don't protect secrets (access logs, proxies, error trackers,
    // DevTools). The route must mirror the #223 policy (secrets.ts): names-only.
    //
    // Mutation guard: mock mergeSecret to return exactly such a populated Secret
    // and assert NO secret value appears at any depth. This test goes RED if the
    // handler ever echoes the Secret object again (e.g. `result: merged`).
    gatewayMock.getResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: {
        hostRef: 'h1',
        slackSettings: { botHandle: 'Fixture Bot' },
        credentialsSecretRef: { name: 'cc-foo-credentials' },
      },
    })
    const NEW_TOKEN_PLAIN = 'tg-new-token'
    const SLACK_TOKEN_PLAIN = 'xoxb-super-secret'
    const EMAIL_PW_PLAIN = 'hunter2'
    const NEW_TOKEN_B64 = Buffer.from(NEW_TOKEN_PLAIN, 'utf8').toString('base64')
    const SLACK_TOKEN_B64 = Buffer.from(SLACK_TOKEN_PLAIN, 'utf8').toString('base64')
    const EMAIL_PW_B64 = Buffer.from(EMAIL_PW_PLAIN, 'utf8').toString('base64')
    gatewayMock.mergeSecret.mockResolvedValue({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'cc-foo-credentials', namespace: 'channels' },
      type: 'Opaque',
      data: {
        'telegram-bot-token': NEW_TOKEN_B64,
        // Keys the caller did NOT send — over-return must never bring these back.
        'slack-bot-token': SLACK_TOKEN_B64,
        'email-password': EMAIL_PW_B64,
      },
    })

    fakeSlack.identity(SLACK_TOKEN_PLAIN, SLACK_TEAM, SLACK_BOT)

    const res = await request(makeApp()).put('/admin/communication-channels/foo/credentials').send({
      'telegram-bot-token': NEW_TOKEN_PLAIN,
      'slack-bot-token': SLACK_TOKEN_PLAIN,
    })

    expect(res.status).toBe(200)
    expect(fakeSlack.requests.map(entry => entry.token)).toEqual([SLACK_TOKEN_PLAIN])
    // Names-only contract: metadata + the rotated key NAMES the caller sent.
    expect(res.body).toEqual({
      name: 'foo',
      secretName: 'cc-foo-credentials',
      namespace: 'channels',
      rotated: true,
      rotatedKeys: ['slack-bot-token', 'telegram-bot-token'],
    })
    expect(res.body).not.toHaveProperty('result')
    // Belt-and-suspenders: no secret value (base64 or plaintext) at ANY depth,
    // including the caller-sent token in either encoding.
    const serialized = JSON.stringify(res.body)
    for (const needle of [
      NEW_TOKEN_B64,
      NEW_TOKEN_PLAIN,
      SLACK_TOKEN_B64,
      EMAIL_PW_B64,
      SLACK_TOKEN_PLAIN,
      EMAIL_PW_PLAIN,
    ]) {
      expect(serialized).not.toContain(needle)
    }
  })

  it('PUT credentials on CC without credentialsSecretRef creates Secret + patches CC', async () => {
    gatewayMock.getResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: { hostRef: 'h1', slackSettings: { botHandle: 'Fixture Bot' } },
    })
    gatewayMock.createSecret.mockResolvedValue({})
    gatewayMock.mutateResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: { hostRef: 'h1', credentialsSecretRef: { name: 'cc-foo-credentials' } },
    })

    fakeSlack.identity('slack-tok', SLACK_TEAM, SLACK_BOT)

    const res = await request(makeApp())
      .put('/admin/communication-channels/foo/credentials')
      .send({ 'telegram-bot-token': 'tok', 'slack-bot-token': 'slack-tok' })

    expect(res.status).toBe(200)
    expect(fakeSlack.requests.map(entry => entry.token)).toEqual(['slack-tok'])
    // Names-only for the rotated:false branch too: return the written key NAMES,
    // never the raw CRD object.
    expect(res.body).toEqual({
      name: 'foo',
      secretName: 'cc-foo-credentials',
      namespace: 'channels',
      rotated: false,
      rotatedKeys: ['slack-bot-token', 'telegram-bot-token'],
    })
    expect(res.body).not.toHaveProperty('result')
    expect(gatewayMock.createSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cc-foo-credentials',
        namespace: 'channels',
        stringData: { 'telegram-bot-token': 'tok', 'slack-bot-token': 'slack-tok' },
      })
    )
    expect(gatewayMock.mutateResource).toHaveBeenCalledExactlyOnceWith(
      'communicationchannels',
      'foo',
      expect.any(Function),
      'channels'
    )
    const mutate = gatewayMock.mutateResource.mock.calls[0]![2]
    expect(mutate({ spec: { hostRef: 'h1' } })).toEqual({
      spec: { hostRef: 'h1', credentialsSecretRef: { name: 'cc-foo-credentials' } },
    })
  })

  it('PUT credentials keeps an access restriction saved after the route read the channel', async () => {
    const cluster = channelSaveCluster()
    cluster.addChannel('foo', { hostRef: 'h1', access: { mode: 'workspace', users: ['u1'] } })
    cluster.on('replace', 'before', () => {
      cluster.setSpec('foo', { hostRef: 'h1', access: { mode: 'members', users: ['u2'] } })
    })

    const res = await request(cluster.app())
      .put('/admin/communication-channels/foo/credentials')
      .send({ 'telegram-bot-token': 'fixture-token' })

    expect(res.status).toBe(200)
    expect(cluster.spec('foo')).toEqual({
      hostRef: 'h1',
      access: { mode: 'members', users: ['u2'] },
      credentialsSecretRef: { name: 'cc-foo-credentials' },
    })
    // The first write lost to the restriction, and the second one read it.
    expect(cluster.calls.filter(call => call === 'replace foo')).toHaveLength(2)
  })

  it('PUT credentials on a missing channel answers 404 and creates no Secret', async () => {
    const cluster = channelSaveCluster()
    const res = await request(cluster.app())
      .put('/admin/communication-channels/foo/credentials')
      .send({ 'telegram-bot-token': 'fixture-token' })

    expect(res.status).toBe(404)
    expect(cluster.calls).toEqual(['get foo'])
    expect(cluster.secret('cc-foo-credentials')).toBeUndefined()
  })

  it('DELETE credential key removes only the requested Secret key', async () => {
    gatewayMock.getResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: { hostRef: 'h1', credentialsSecretRef: { name: 'cc-foo-credentials' } },
    })
    gatewayMock.removeSecretKey.mockResolvedValue({})

    const res = await request(makeApp()).delete(
      '/admin/communication-channels/foo/credentials/telegram-bot-token'
    )

    expect(res.status).toBe(200)
    expect(gatewayMock.removeSecretKey).toHaveBeenCalledWith({
      name: 'cc-foo-credentials',
      namespace: 'channels',
      key: 'telegram-bot-token',
    })
    expect(gatewayMock.mergeSecret).not.toHaveBeenCalled()
  })

  it('DELETE communicationchannels cascades the credentials Secret (CC deleted BEFORE Secret)', async () => {
    gatewayMock.getResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: { hostRef: 'h1', credentialsSecretRef: { name: 'cc-foo-credentials' } },
    })
    // The identity is captured BEFORE the CC is deleted, so the cascade delete
    // is fenced against the object that was actually inspected. Without this
    // read the route cannot fence, skips the delete, and every assertion below
    // about deleteSecret would be vacuous.
    gatewayMock.getSecret.mockResolvedValue({
      metadata: {
        name: 'cc-foo-credentials',
        namespace: 'channels',
        uid: 'uid-cc-foo-credentials',
        resourceVersion: '7',
      },
      data: {},
    })
    gatewayMock.deleteSecret.mockResolvedValue({})
    gatewayMock.deleteResource.mockResolvedValue({ deleted: true })

    const res = await request(makeApp()).delete('/admin/communicationchannels/foo')

    expect(res.status).toBe(200)
    expect(gatewayMock.deleteResource).toHaveBeenCalledWith(
      'communicationchannels',
      'foo',
      'channels'
    )
    expect(identityMocks.disableCommunicationChannelAccounts).toHaveBeenCalledWith('channels/foo')
    // A name-addressed delete would remove a same-name Secret created in the
    // gap after the CC was deleted. The preconditions bind the delete to the
    // object this request read.
    expect(gatewayMock.deleteSecret).toHaveBeenCalledWith('cc-foo-credentials', 'channels', {
      uid: 'uid-cc-foo-credentials',
      resourceVersion: '7',
    })
    // Order matters: CC delete must precede Secret delete so HCC's
    // SecretInformer doesn't observe the Secret-gone event while the CC is
    // still in the cache (which would produce a transient empty-data hash
    // patch on the channel-reader Deployment).
    const deleteResourceOrder = gatewayMock.deleteResource.mock.invocationCallOrder[0]
    const deleteSecretOrder = gatewayMock.deleteSecret.mock.invocationCallOrder[0]
    expect(deleteResourceOrder).toBeLessThan(deleteSecretOrder)
  })

  it('DELETE: Secret 404 after CC delete is tolerated', async () => {
    gatewayMock.getResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: { hostRef: 'h1', credentialsSecretRef: { name: 'cc-foo-credentials' } },
    })
    // The Secret is present at capture time and disappears before the cascade
    // delete lands — that race is exactly what this test covers. Without the
    // read the route skips the delete entirely and the 200 below is reached
    // without ever exercising the 404 tolerance the test name claims.
    gatewayMock.getSecret.mockResolvedValue({
      metadata: {
        name: 'cc-foo-credentials',
        namespace: 'channels',
        uid: 'uid-gone',
        resourceVersion: '3',
      },
      data: {},
    })
    const e404 = Object.assign(new Error('not found'), { statusCode: 404 })
    gatewayMock.deleteSecret.mockRejectedValue(e404)
    gatewayMock.deleteResource.mockResolvedValue({ deleted: true })

    const res = await request(makeApp()).delete('/admin/communicationchannels/foo')

    expect(res.status).toBe(200)
    expect(gatewayMock.deleteResource).toHaveBeenCalledWith(
      'communicationchannels',
      'foo',
      'channels'
    )
    // Liveness witness: the 200 only means "tolerated" if the delete was
    // actually attempted and rejected. A skipped delete also yields 200.
    expect(gatewayMock.deleteSecret).toHaveBeenCalledWith('cc-foo-credentials', 'channels', {
      uid: 'uid-gone',
      resourceVersion: '3',
    })
  })

  it('DELETE: non-404 Secret error after CC delete is logged but does not fail the request', async () => {
    gatewayMock.getResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: { hostRef: 'h1', credentialsSecretRef: { name: 'cc-foo-credentials' } },
    })
    gatewayMock.getSecret.mockResolvedValue({
      metadata: {
        name: 'cc-foo-credentials',
        namespace: 'channels',
        uid: 'uid-cc-foo-credentials',
        resourceVersion: '9',
      },
      data: {},
    })
    const e500 = Object.assign(new Error('boom'), { statusCode: 500 })
    gatewayMock.deleteSecret.mockRejectedValue(e500)
    gatewayMock.deleteResource.mockResolvedValue({ deleted: true })
    const errorSpy = vi.spyOn(adminResourcesLogger, 'error').mockImplementation(() => undefined)

    const res = await request(makeApp()).delete('/admin/communicationchannels/foo')

    // CC delete already succeeded; the Secret-cleanup failure is logged (now via
    // the pino logger, not console) and MUST NOT crash the request — the observable
    // contract is a 200 with the Secret-delete attempted (T4: assert the outcome,
    // not the log transport).
    expect(res.status).toBe(200)
    expect(gatewayMock.deleteResource).toHaveBeenCalledWith(
      'communicationchannels',
      'foo',
      'channels'
    )
    // Liveness witness: a failed capture ALSO logs an error and returns 200, so
    // the spy alone cannot tell "delete failed" from "delete never attempted".
    expect(gatewayMock.deleteSecret).toHaveBeenCalledWith('cc-foo-credentials', 'channels', {
      uid: 'uid-cc-foo-credentials',
      resourceVersion: '9',
    })
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  it('DELETE: a failure to disable the account rows after CC delete fails the request', async () => {
    gatewayMock.getResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: { hostRef: 'h1' },
    })
    gatewayMock.deleteResource.mockResolvedValue({ deleted: true })
    identityMocks.disableCommunicationChannelAccounts.mockRejectedValue(
      new Error('account rows not disabled')
    )

    const res = await request(makeApp()).delete('/admin/communicationchannels/foo')

    expect(res.status).toBe(500)
    // Witness: the request failed at the account rows, after the CC was deleted.
    expect(gatewayMock.deleteResource).toHaveBeenCalledExactlyOnceWith(
      'communicationchannels',
      'foo',
      'channels'
    )
    expect(identityMocks.disableCommunicationChannelAccounts).toHaveBeenCalledExactlyOnceWith(
      'channels/foo'
    )
  })

  it('a slack-bot-token outside printable ASCII is refused; other keys are not', async () => {
    const expectedError =
      'credentials["slack-bot-token"] must contain only printable ASCII characters and no spaces'
    const badTokens = [
      ['inner line break', `${['xoxb', 'fixture', 'line-break'].join('-')}\n${'more'}`],
      ['space', ['xoxb', 'fixture', 'with space'].join('-')],
      ['non-ASCII', ['xoxb', 'fixture', 'café'].join('-')],
    ] as const

    for (const [label, badToken] of badTokens) {
      const res = await request(makeApp())
        .put('/admin/communication-channels/foo/credentials')
        .send({ 'slack-bot-token': badToken })
      expect(res.status, label).toBe(400)
      expect(res.body.error, label).toBe(expectedError)
      expect(JSON.stringify(res.body), label).not.toContain(badToken)
      // Negative: the refused token is never written; the 400 names the key.
      expect(gatewayMock.mergeSecret, label).not.toHaveBeenCalled()
      expect(gatewayMock.createSecret, label).not.toHaveBeenCalled()
      expect(gatewayMock.getResource, label).not.toHaveBeenCalled()
    }

    gatewayMock.getResource.mockResolvedValue({
      metadata: { name: 'foo', namespace: 'channels' },
      spec: {
        hostRef: 'h1',
        slackSettings: { botHandle: 'Fixture Bot' },
        credentialsSecretRef: { name: 'cc-foo-credentials' },
      },
    })
    gatewayMock.mergeSecret.mockResolvedValue({
      name: 'cc-foo-credentials',
      namespace: 'channels',
      keys: ['slack-bot-token'],
    })
    const cleanToken = ['xoxb', 'fixture', 'clean-token'].join('-')
    fakeSlack.identity(cleanToken, SLACK_TEAM, SLACK_BOT)
    const clean = await request(makeApp())
      .put('/admin/communication-channels/foo/credentials')
      .send({ 'slack-bot-token': cleanToken })
    expect(clean.status).toBe(200)
    expect(fakeSlack.requests.map(entry => entry.token)).toEqual([cleanToken])
    expect(clean.body).toMatchObject({ rotated: true, rotatedKeys: ['slack-bot-token'] })
    expect(gatewayMock.mergeSecret).toHaveBeenCalledOnce()
    expect(gatewayMock.mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({ stringData: { 'slack-bot-token': cleanToken } })
    )

    gatewayMock.mergeSecret.mockClear()
    const emailPassword = 'fixture pässword with space'
    const email = await request(makeApp())
      .put('/admin/communication-channels/foo/credentials')
      .send({ 'email-password': emailPassword })
    expect(email.status).toBe(200)
    expect(gatewayMock.mergeSecret).toHaveBeenCalledOnce()
    expect(gatewayMock.mergeSecret).toHaveBeenCalledWith(
      expect.objectContaining({ stringData: { 'email-password': emailPassword } })
    )

    const badToken = badTokens[0][1]
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('fixture-unexpected-slack-request'))
    try {
      const created = await request(makeApp())
        .post('/admin/communicationchannels')
        .send({
          metadata: { name: 'bot' },
          spec: {
            hostRef: 'h1',
            slackSettings: {
              botHandle: 'Fixture Bot',
              replyInThreads: true,
              replyOnlyWhenMentioned: true,
            },
          },
          credentials: {
            'slack-bot-token': badToken,
            'slack-signing-secret': 'fixture-signing-secret',
          },
        })
      expect(created.status).toBe(400)
      expect(created.body.error).toBe(expectedError)
      expect(JSON.stringify(created.body)).not.toContain(badToken)
      // Negative: the create never reached Slack or wrote anything.
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(gatewayMock.createSecret).not.toHaveBeenCalled()
      expect(gatewayMock.createResource).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
