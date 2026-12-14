import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../../../src/config.js'
import type { K8sGateway } from '../../../src/k8s.js'
import {
  runSlackSharedWorkspaceStartupCheck,
  slackSharedWorkspaceLogger,
} from '../../../src/services/slackSharedWorkspaceCheck.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../../helpers/fakeSlackAuthTest.js'
import {
  fakeSlackChannelCluster,
  fixtureBotToken,
  slackSpec,
} from '../../helpers/fakeSlackChannelCluster.js'

vi.mock('../../../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/db.js')>()),
  pool: { query: vi.fn() },
}))

const T1 = 'T0FIXTURE1'

let fake: FakeSlackAuthTest
let previousSlackApiRoot: string

beforeAll(async () => {
  fake = await startFakeSlackAuthTest()
  previousSlackApiRoot = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = fake.baseUrl
})

afterAll(async () => {
  config.workflowApprovalSlackApiRoot = previousSlackApiRoot
  await fake.close()
})

beforeEach(() => fake.reset())

afterEach(() => {
  vi.restoreAllMocks()
})

describe('admin CommunicationChannel saves and the shared-workspace mention rule', () => {
  it('no save is refused by the shared-workspace rule', async () => {
    const cluster = fakeSlackChannelCluster()
    // Peer p replies to every message and its bot is in T1.
    const peerToken = fixtureBotToken('p')
    cluster.addSlackSecret('cc-p-credentials', peerToken)
    cluster.addChannel('p', slackSpec({ flag: false, secret: 'cc-p-credentials' }))
    fake.identity(peerToken, T1, 'U0PEERBOT')
    // Peer q has a Secret without a bot token, so its workspace cannot be read.
    cluster.addSlackSecret('q-credentials', null)
    cluster.addChannel('q', slackSpec({ flag: false, secret: 'q-credentials' }))
    // Slack refuses the saved channel's token while the saves run.
    const savedToken = fixtureBotToken('saved')
    fake.answer(savedToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'invalid_auth' },
    })
    const app = cluster.app()

    const created = await request(app)
      .post('/admin/communicationchannels')
      .send({
        metadata: { name: 'saved' },
        spec: slackSpec({ flag: false }),
        credentials: {
          'slack-bot-token': savedToken,
          'slack-signing-secret': `fixture-signing-${Date.now()}`,
        },
      })
    expect(created.status).toBe(201)

    const peerFlagOff = await request(app)
      .put('/admin/communicationchannels/p')
      .send({ spec: slackSpec({ flag: false, secret: 'cc-p-credentials', botHandle: 'Peer Bot' }) })
    expect(peerFlagOff.status).toBe(200)

    const peerFlagOn = await request(app)
      .put('/admin/communicationchannels/p')
      .send({ spec: slackSpec({ flag: true, secret: 'cc-p-credentials', botHandle: 'Peer Bot' }) })
    expect(peerFlagOn.status).toBe(200)

    // Witnesses: every save was written.
    expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(cluster.gateway.createSecret.mock.calls[0]![0]).toMatchObject({
      name: 'cc-saved-credentials',
    })
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
    expect(cluster.gateway.updateResource).toHaveBeenCalledTimes(2)
    expect(cluster.channel('saved')!.spec).toMatchObject({
      credentialsSecretRef: { name: 'cc-saved-credentials' },
      slackSettings: { replyOnlyWhenMentioned: false },
    })
    expect(cluster.channel('p')!.spec).toMatchObject({
      credentialsSecretRef: { name: 'cc-p-credentials' },
      slackSettings: { botHandle: 'Peer Bot', replyOnlyWhenMentioned: true },
    })
    // The saves read nothing for the mention rule.
    expect(cluster.gateway.listResource).not.toHaveBeenCalled()
    expect(fake.requests).toHaveLength(0)

    // The startup report on the same cluster names the violation the saves let through.
    fake.identity(savedToken, T1, 'U0SAVEDBOT')
    const error = vi.spyOn(slackSharedWorkspaceLogger, 'error')
    const info = vi.spyOn(slackSharedWorkspaceLogger, 'info')

    await runSlackSharedWorkspaceStartupCheck(cluster.gateway as unknown as K8sGateway)

    // Liveness witness: the fake Slack answered the startup run.
    expect(fake.requests.length).toBeGreaterThan(0)
    expect(fake.requests.map(entry => entry.token)).toEqual(
      expect.arrayContaining([savedToken, peerToken])
    )
    const errorEvents = error.mock.calls.map(call => call[0] as Record<string, unknown>)
    expect(errorEvents.filter(event => event.event === 'slack_shared_workspace_violation')).toEqual(
      [
        {
          event: 'slack_shared_workspace_violation',
          name: 'saved',
          namespace: 'channels',
          workspace: T1,
          conflictingChannels: ['channels/p'],
        },
      ]
    )
    expect(
      errorEvents.filter(event => event.event === 'slack_shared_workspace_startup_auth_test_failed')
    ).toEqual([
      {
        event: 'slack_shared_workspace_startup_auth_test_failed',
        channel: 'channels/q',
        providerError: 'slack_bot_token_missing',
      },
    ])
    expect(info.mock.calls.map(call => call[0])).toEqual([
      {
        event: 'slack_shared_workspace_startup_check',
        slackChannels: 3,
        unreadableChannels: 1,
        violatingChannels: 1,
        workspaceMismatches: 0,
      },
    ])
  })
})
