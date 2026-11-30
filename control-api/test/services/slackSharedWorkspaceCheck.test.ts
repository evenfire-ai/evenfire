import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../../src/config.js'
import type { K8sGateway } from '../../src/k8s.js'
import { checkSlackSharedWorkspace } from '../../src/services/slackSharedWorkspaceCheck.js'
import {
  addSlackTargetAssociation,
  hasSlackProviderEnabled,
} from '../../src/services/workflowApprovalMediumSlackVerificationService.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../helpers/fakeSlackAuthTest.js'
import {
  fakeSlackChannelCluster,
  fixtureBotToken,
  slackSpec,
} from '../helpers/fakeSlackChannelCluster.js'

vi.mock('../../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/db.js')>()),
  pool: { query: vi.fn() },
}))

const T1 = 'T0FIXTURE1'
const T2 = 'T0FIXTURE2'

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

type Peer = { name: string; flag: boolean; workspace: string; onlyReplyFlags?: boolean }

/**
 * A cluster with the given peers, each with its own Secret and bot token in the
 * given workspace, and a saved channel `saved` whose token is in `savedWorkspace`.
 * Returns the token of each channel by name, to read the call list.
 */
function scenario(peers: Peer[], savedWorkspace: string) {
  const cluster = fakeSlackChannelCluster()
  const tokens = new Map<string, string>()
  for (const peer of peers) {
    const token = fixtureBotToken(peer.name)
    tokens.set(token, peer.name)
    cluster.addSlackSecret(`${peer.name}-credentials`, token)
    cluster.addChannel(
      peer.name,
      slackSpec({
        flag: peer.flag,
        secret: `${peer.name}-credentials`,
        onlyReplyFlags: peer.onlyReplyFlags,
      })
    )
    fake.identity(token, peer.workspace)
  }
  const savedToken = fixtureBotToken('saved')
  tokens.set(savedToken, 'saved')
  fake.identity(savedToken, savedWorkspace)
  return {
    cluster,
    savedToken,
    calledFor: () => fake.requests.map(entry => tokens.get(entry.token) ?? 'unknown'),
  }
}

function check(
  cluster: ReturnType<typeof fakeSlackChannelCluster>,
  savedToken: string,
  spec: Record<string, unknown>
) {
  return checkSlackSharedWorkspace({
    gateway: cluster.gateway as unknown as K8sGateway,
    channel: { name: 'saved', namespace: 'channels', spec },
    readSavedBotToken: async () => savedToken,
  })
}

describe('shared-workspace mention check on save', () => {
  it('all flags true: allowed without auth.test', async () => {
    const { cluster, savedToken, calledFor } = scenario(
      [
        { name: 'peer-a', flag: true, workspace: T1 },
        { name: 'peer-b', flag: true, workspace: T1 },
      ],
      T1
    )

    const refusal = await check(cluster, savedToken, slackSpec({ flag: true }))

    expect(refusal).toBeNull()
    expect(cluster.gateway.listResource).toHaveBeenCalledOnce()
    expect(cluster.gateway.listResource).toHaveBeenCalledWith('communicationchannels', '*')
    expect(calledFor()).toEqual([])
  })

  const savedTrueRows = [
    {
      name: 'a flag-false peer in the same workspace refuses',
      peers: [{ name: 'peer-a', flag: false, workspace: T1 }],
      channels: ['channels/peer-a'],
      calls: ['saved', 'peer-a'],
    },
    {
      name: 'a flag-false peer in another workspace is allowed',
      peers: [{ name: 'peer-a', flag: false, workspace: T2 }],
      channels: null,
      calls: ['saved', 'peer-a'],
    },
    {
      name: 'only the flag-false peers are read, and only same-workspace ones are named',
      peers: [
        { name: 'peer-a', flag: false, workspace: T1 },
        { name: 'peer-b', flag: true, workspace: T1 },
        { name: 'peer-c', flag: false, workspace: T2 },
      ],
      channels: ['channels/peer-a'],
      calls: ['saved', 'peer-a', 'peer-c'],
    },
  ]

  it('saved flag true: the refusal names the flag-false peers of its workspace', async () => {
    let ran = 0
    for (const row of savedTrueRows) {
      fake.reset()
      const { cluster, savedToken, calledFor } = scenario(row.peers, T1)

      const refusal = await check(cluster, savedToken, slackSpec({ flag: true }))

      if (row.channels) {
        expect(refusal?.status, row.name).toBe(409)
        expect(refusal?.body.error, row.name).toBe('slack_shared_workspace_requires_mentions')
        expect(refusal?.body.channels, row.name).toEqual(row.channels)
        expect(String(refusal?.body.message), row.name).toContain('channels/peer-a')
      } else {
        expect(refusal, row.name).toBeNull()
      }
      expect(calledFor(), row.name).toEqual(row.calls)
      ran += 1
    }
    expect(savedTrueRows.length).toBeGreaterThan(0)
    expect(ran).toBe(savedTrueRows.length)
  })

  const savedFalseRows = [
    {
      name: 'every peer of the workspace is named, whatever its flag',
      peers: [
        { name: 'peer-a', flag: true, workspace: T1 },
        { name: 'peer-b', flag: false, workspace: T1 },
        { name: 'peer-c', flag: true, workspace: T2 },
      ],
      channels: ['channels/peer-a', 'channels/peer-b'],
      calls: ['saved', 'peer-a', 'peer-b', 'peer-c'],
    },
    {
      name: 'alone in its workspace is allowed',
      peers: [
        { name: 'peer-a', flag: true, workspace: T2 },
        { name: 'peer-b', flag: false, workspace: T2 },
      ],
      channels: null,
      calls: ['saved', 'peer-a', 'peer-b'],
    },
    { name: 'no Slack peer at all is allowed', peers: [], channels: null, calls: [] },
  ]

  it('saved flag false: the refusal names every peer of its workspace', async () => {
    let ran = 0
    for (const row of savedFalseRows) {
      fake.reset()
      const { cluster, savedToken, calledFor } = scenario(row.peers, T1)

      const refusal = await check(cluster, savedToken, slackSpec({ flag: false }))

      if (row.channels) {
        expect(refusal?.status, row.name).toBe(409)
        expect(refusal?.body.error, row.name).toBe('slack_shared_workspace_requires_mentions')
        expect(refusal?.body.channels, row.name).toEqual(row.channels)
      } else {
        expect(refusal, row.name).toBeNull()
      }
      expect(cluster.gateway.listResource, row.name).toHaveBeenCalledOnce()
      expect(calledFor(), row.name).toEqual(row.calls)
      ran += 1
    }
    expect(savedFalseRows.length).toBeGreaterThan(0)
    expect(ran).toBe(savedFalseRows.length)
  })

  it('an unreadable peer refuses the save', async () => {
    // Through the POST route, so the refusal is shown to stop the writes.
    const signing = `fixture-signing-${Date.now()}`
    const post = (
      cluster: ReturnType<typeof fakeSlackChannelCluster>,
      name: string,
      token: string
    ) =>
      request(cluster.app())
        .post('/admin/communicationchannels')
        .send({
          metadata: { name },
          spec: slackSpec({ flag: false }),
          credentials: { 'slack-bot-token': token, 'slack-signing-secret': signing },
        })

    // A peer with no bot token in its Secret: 409 naming it.
    const missing = scenario([{ name: 'peer-a', flag: true, workspace: T1 }], T1)
    missing.cluster.addSlackSecret('peer-a-credentials', null)
    const missingRes = await post(missing.cluster, 'saved', missing.savedToken)
    expect(missingRes.status).toBe(409)
    expect(missingRes.body).toEqual({
      error: 'slack_peer_workspace_unreadable',
      channel: 'channels/peer-a',
      providerError: 'slack_bot_token_missing',
    })
    expect(missing.calledFor()).toEqual(['saved'])

    // A peer whose auth.test fails: 502 naming it.
    fake.reset()
    const failing = scenario([{ name: 'peer-a', flag: true, workspace: T1 }], T1)
    const peerSecret = failing.cluster.secretData('peer-a-credentials')!
    const peerBotToken = Buffer.from(peerSecret['slack-bot-token']!, 'base64').toString('utf8')
    fake.answer(peerBotToken, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'invalid_auth' },
    })
    const failingRes = await post(failing.cluster, 'saved', failing.savedToken)
    expect(failingRes.status).toBe(502)
    expect(failingRes.body).toEqual({
      error: 'slack_peer_workspace_unreadable',
      channel: 'channels/peer-a',
      providerError: 'invalid_auth',
    })

    // The saved channel's own auth.test fails: 502 slack_auth_test_failed.
    fake.reset()
    const own = scenario([{ name: 'peer-a', flag: true, workspace: T1 }], T1)
    fake.answer(own.savedToken, { kind: 'json', status: 500, body: {} })
    const ownRes = await post(own.cluster, 'saved', own.savedToken)
    expect(ownRes.status).toBe(502)
    expect(ownRes.body).toEqual({
      error: 'slack_auth_test_failed',
      channel: 'channels/saved',
      providerError: 'http_500',
    })
    expect(own.calledFor()).toEqual(['saved'])

    for (const refused of [missing, failing, own]) {
      expect(refused.cluster.gateway.listResource).toHaveBeenCalledWith(
        'communicationchannels',
        '*'
      )
      expect(refused.cluster.gateway.createSecret).not.toHaveBeenCalled()
      expect(refused.cluster.gateway.createResource).not.toHaveBeenCalled()
    }

    // The allowed case writes: the same POST when the peer is in another workspace.
    fake.reset()
    const allowed = scenario([{ name: 'peer-a', flag: true, workspace: T2 }], T1)
    const allowedRes = await post(allowed.cluster, 'saved', allowed.savedToken)
    expect(allowedRes.status).toBe(201)
    expect(allowed.cluster.gateway.createSecret).toHaveBeenCalledOnce()
    expect(allowed.cluster.gateway.createResource).toHaveBeenCalledOnce()

    // A failed peer listing rejects; the route passes it to the error handler.
    const listing = scenario([], T1)
    listing.cluster.gateway.listResource.mockRejectedValueOnce(new Error('apiserver unavailable'))
    await expect(
      check(listing.cluster, listing.savedToken, slackSpec({ flag: false }))
    ).rejects.toThrow('apiserver unavailable')
    expect(listing.cluster.gateway.listResource).toHaveBeenCalledOnce()
  })

  it('strict: a pre-existing violator blocks other saves in its workspace', async () => {
    const { cluster, savedToken, calledFor } = scenario(
      [{ name: 'violator', flag: false, workspace: T1 }],
      T1
    )

    const refusal = await check(cluster, savedToken, slackSpec({ flag: true }))
    expect(refusal?.status).toBe(409)
    expect(refusal?.body.channels).toEqual(['channels/violator'])
    expect(calledFor()).toEqual(['saved', 'violator'])

    // The violator itself saved with the flag true: its only peer replies only
    // when mentioned, so it is allowed.
    fake.reset()
    const peerWithFlag = scenario([{ name: 'saved-peer', flag: true, workspace: T1 }], T1)
    const fixed = await checkSlackSharedWorkspace({
      gateway: peerWithFlag.cluster.gateway as unknown as K8sGateway,
      channel: { name: 'violator', namespace: 'channels', spec: slackSpec({ flag: true }) },
      readSavedBotToken: async () => peerWithFlag.savedToken,
    })
    expect(fixed).toBeNull()
    expect(peerWithFlag.cluster.gateway.listResource).toHaveBeenCalledOnce()
  })

  it('a violation in another workspace does not refuse the save', async () => {
    const { cluster, savedToken, calledFor } = scenario(
      [
        { name: 'violator', flag: false, workspace: T2 },
        { name: 'other', flag: true, workspace: T2 },
      ],
      T1
    )

    const refusal = await check(cluster, savedToken, slackSpec({ flag: true }))

    expect(refusal).toBeNull()
    expect(calledFor()).toEqual(['saved', 'violator'])
  })

  it('a channel with only the reply flags counts as a Slack channel', async () => {
    const { cluster, savedToken, calledFor } = scenario(
      [{ name: 'peer-a', flag: true, workspace: T1 }],
      T1
    )

    const refusal = await check(
      cluster,
      savedToken,
      slackSpec({ flag: false, onlyReplyFlags: true })
    )

    expect(refusal?.status).toBe(409)
    expect(refusal?.body.channels).toEqual(['channels/peer-a'])
    expect(cluster.gateway.listResource).toHaveBeenCalledWith('communicationchannels', '*')
    expect(calledFor()).toEqual(['saved', 'peer-a'])
  })

  it('verification does not change membership', async () => {
    const onlyFlags = slackSpec({ flag: false, onlyReplyFlags: true, secret: 'peer-a-credentials' })
    expect(hasSlackProviderEnabled({ spec: onlyFlags } as never)).toBe(true)

    let confirmed: { spec?: Record<string, unknown> } | null = null
    const mutationGateway = {
      mutateResource: vi.fn(
        async (
          _plural: string,
          _name: string,
          mutate: (resource: Record<string, unknown>) => { spec?: Record<string, unknown> }
        ) => {
          confirmed = mutate({ spec: onlyFlags })
        }
      ),
    }
    await addSlackTargetAssociation(
      mutationGateway as never,
      {
        id: 'target-1',
        medium: 'slack',
        agentName: 'sandbox-recipes/agent-a',
        channelName: 'peer-a',
        channelNamespace: 'channels',
        botLabel: 'Fixture Bot',
        botUsername: null,
        botDeepLink: null,
        providerWorkspaceId: null,
        replyOnlyWhenMentioned: false,
        status: 'ready',
      },
      {
        userId: 'user-a',
        providerUserId: 'U0FIXTUREH',
        providerWorkspaceId: T1,
        providerChannelId: 'C0FIXTURE1',
      }
    )
    expect(mutationGateway.mutateResource).toHaveBeenCalledOnce()
    const confirmedSpec = confirmed!.spec!
    expect(hasSlackProviderEnabled({ spec: confirmedSpec } as never)).toBe(true)

    // The same save, against the channel before and after the confirm: both
    // count it as a Slack peer in the workspace, so both refuse the same way.
    for (const peerSpec of [onlyFlags, confirmedSpec]) {
      fake.reset()
      const { cluster, savedToken, calledFor } = scenario(
        [{ name: 'peer-a', flag: false, workspace: T1, onlyReplyFlags: true }],
        T1
      )
      cluster.addChannel('peer-a', peerSpec)

      const refusal = await check(cluster, savedToken, slackSpec({ flag: true }))

      expect(cluster.gateway.listResource).toHaveBeenCalledWith('communicationchannels', '*')
      expect(refusal?.body.channels).toEqual(['channels/peer-a'])
      expect(calledFor()).toEqual(['saved', 'peer-a'])
    }
  })
})
