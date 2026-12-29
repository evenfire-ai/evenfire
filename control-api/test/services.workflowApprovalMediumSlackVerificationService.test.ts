import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getUserAgents, listTeams } from '../src/services/directory/index.js'
import { ResourceService } from '../src/services/resourceService.js'
import {
  type SlackApprovalTarget,
  addSlackTargetAssociation,
  readSlackCommunicationChannelAccess,
  resolveSlackProviderEventTarget,
} from '../src/services/workflowApprovalMediumSlackVerificationService.js'
import { encodeSlackTargetId } from '../src/utils/slackTargetId.js'
import {
  LINK_CHANNEL_NAME,
  LINK_CHANNEL_NAMESPACE,
  channelLinkCluster,
} from './helpers/channelLinkCluster.js'

const slackLog = vi.hoisted(() => ({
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
        bindings?.service === 'workflow_approval_medium_slack'
          ? slackLog
          : target.child(bindings, options)
    },
  })
  return { ...actual, rootLogger }
})

vi.mock('../src/db.js', () => ({
  pool: {
    // Nobody here is excluded; any other statement throws.
    query: async (sql: string) => {
      if (sql.includes('FROM external_channel_exclusions')) return { rows: [], rowCount: 0 }
      throw new Error(`unexpected statement: ${sql}`)
    },
  },
  withTransaction: vi.fn(),
}))

vi.mock('../src/services/directory/index.js', () => ({
  getTeamAgents: vi.fn(),
  getUserAgents: vi.fn(),
  listTeams: vi.fn(),
}))

type ClerumPlural = Parameters<ResourceService['getResource']>[0]

// The gateway's channel read goes through the real ResourceService, so each
// failure below is the error that service actually raises for that Kubernetes
// answer: a 404 becomes K8sNotFoundError, any other status and a transport
// failure propagate unchanged, and a namespace outside the configured set is a
// plain Error raised before any Kubernetes call.
function gatewayOverCustomApi(getNamespacedCustomObject: () => Promise<unknown>) {
  const customApi = {
    getNamespacedCustomObject: vi.fn(getNamespacedCustomObject),
    listNamespacedCustomObject: vi.fn(),
  }
  const resources = new ResourceService(customApi as never, 'control-plane', {
    communicationchannels: 'channels',
  })
  const getResource = vi.fn((plural: ClerumPlural, name: string, namespace?: string) =>
    resources.getResource(plural, name, namespace)
  )
  return { gateway: { getResource } as never, getResource, customApi }
}

function accessInput(gateway: never, channelNamespace = 'channels') {
  return {
    gateway,
    userId: 'user-1',
    hostRef: 'agent-a',
    channelName: 'agent-a-slack',
    channelNamespace,
  }
}

describe('readSlackCommunicationChannelAccess', () => {
  it('only a missing channel means not linked', async () => {
    const missing = gatewayOverCustomApi(async () => {
      throw Object.assign(new Error('HTTP-Code: 404 Message: not found'), { code: 404 })
    })
    await expect(
      readSlackCommunicationChannelAccess(accessInput(missing.gateway))
    ).resolves.toEqual({ allowed: false, accessRefusal: null })
    expect(missing.getResource).toHaveBeenCalledTimes(1)
    expect(missing.customApi.getNamespacedCustomObject).toHaveBeenCalledTimes(1)

    const serverError = Object.assign(new Error('HTTP-Code: 503 Message: service unavailable'), {
      code: 503,
    })
    const unavailable = gatewayOverCustomApi(async () => {
      throw serverError
    })
    await expect(
      readSlackCommunicationChannelAccess(accessInput(unavailable.gateway))
    ).rejects.toBe(serverError)
    expect(unavailable.getResource).toHaveBeenCalledTimes(1)

    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const timedOut = gatewayOverCustomApi(async () => {
      throw timeout
    })
    await expect(readSlackCommunicationChannelAccess(accessInput(timedOut.gateway))).rejects.toBe(
      timeout
    )
    expect(timedOut.getResource).toHaveBeenCalledTimes(1)

    const outsideNamespace = gatewayOverCustomApi(async () => ({}))
    await expect(
      readSlackCommunicationChannelAccess(accessInput(outsideNamespace.gateway, 'other-ns'))
    ).rejects.toThrow('Namespace not allowed: other-ns')
    expect(outsideNamespace.getResource).toHaveBeenCalledTimes(1)
    expect(outsideNamespace.customApi.getNamespacedCustomObject).not.toHaveBeenCalled()

    // No case reached the access lookup: each one ended at the channel read.
    expect(vi.mocked(getUserAgents)).not.toHaveBeenCalled()
  })
})

describe('confirming the same Slack conversation again', () => {
  const FIRST = '2026-12-01T10:00:00.000Z'
  const LATER = '2026-12-02T10:00:00.000Z'

  const target: SlackApprovalTarget = {
    id: 'target-1',
    medium: 'slack',
    agentName: 'agent-a',
    channelName: LINK_CHANNEL_NAME,
    channelNamespace: LINK_CHANNEL_NAMESPACE,
    botLabel: 'Evenfire',
    botUsername: null,
    botDeepLink: null,
    providerWorkspaceId: 'T123',
    replyOnlyWhenMentioned: true,
    status: 'ready',
  }
  const identity = {
    userId: 'user-a',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'G123',
    providerChannelType: 'private_channel',
    providerChannelTitle: '#leadership',
  }
  const storedGroup = {
    channelId: 'G123',
    workspaceId: 'T123',
    conversationType: 'private_channel',
    title: '#leadership',
    userIds: ['U123'],
    confirmedByUserId: 'user-a',
    confirmedAt: FIRST,
  }
  const linkedSpec = {
    hostRef: 'agent-a',
    slackSettings: { workspaceId: 'T123', replyOnlyWhenMentioned: true },
    slack: [storedGroup],
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(FIRST))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes the first confirmation and nothing for the second', async () => {
    const cluster = channelLinkCluster({
      hostRef: 'agent-a',
      slackSettings: { replyOnlyWhenMentioned: true },
      slack: [],
    })

    const first = await addSlackTargetAssociation(cluster.gateway, target, identity)
    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual(linkedSpec)

    vi.setSystemTime(new Date(LATER))
    const second = await addSlackTargetAssociation(cluster.gateway, target, identity)

    // Witness: the second confirmation read the channel and ended as the first.
    expect(cluster.reads).toHaveBeenCalledTimes(2)
    expect(second).toEqual(first)
    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual(linkedSpec)
  })

  it('writes nothing for an equal stored group that has no confirmation date', async () => {
    const { confirmedAt: _confirmedAt, ...undated } = storedGroup
    const spec = { ...linkedSpec, slack: [undated] }
    const cluster = channelLinkCluster(spec)

    await addSlackTargetAssociation(cluster.gateway, target, identity)

    expect(cluster.reads).toHaveBeenCalledTimes(1)
    expect(cluster.replaces).not.toHaveBeenCalled()
    expect(cluster.spec()).toEqual(spec)
  })

  it.each([
    {
      name: 'another person confirms',
      confirmation: { userId: 'user-b' },
      changed: { confirmedByUserId: 'user-b' },
    },
    {
      name: 'a new user confirms',
      confirmation: { providerUserId: 'U456' },
      changed: { userIds: ['U123', 'U456'] },
    },
    {
      name: 'the title changed',
      confirmation: { providerChannelTitle: '#board' },
      changed: { title: '#board' },
    },
    {
      name: 'the conversation type changed',
      confirmation: { providerChannelType: 'public_channel' },
      changed: { conversationType: 'public_channel' },
    },
  ])('writes once and keeps the first date when $name', async ({ confirmation, changed }) => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster(linkedSpec)

    await addSlackTargetAssociation(cluster.gateway, target, { ...identity, ...confirmation })

    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual({
      ...linkedSpec,
      slack: [{ ...storedGroup, ...changed, confirmedAt: FIRST }],
    })
  })

  it('writes the missing workspace id of the settings and keeps the first date', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster({
      ...linkedSpec,
      slackSettings: { replyOnlyWhenMentioned: true },
    })

    await addSlackTargetAssociation(cluster.gateway, target, identity)

    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual(linkedSpec)
  })

  it('dates a new conversation with its own confirmation', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster(linkedSpec)

    await addSlackTargetAssociation(cluster.gateway, target, {
      ...identity,
      providerChannelId: 'G456',
    })

    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual({
      ...linkedSpec,
      slack: [storedGroup, { ...storedGroup, channelId: 'G456', confirmedAt: LATER }],
    })
  })

  it('keeps the change another writer stored between the read and the write', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster(linkedSpec)
    cluster.writeBeforeNextReplace(spec => ({
      ...spec,
      slack: [{ ...storedGroup, userIds: ['U123', 'U456'] }],
    }))

    await addSlackTargetAssociation(cluster.gateway, target, {
      ...identity,
      providerUserId: 'U789',
    })

    expect(cluster.reads).toHaveBeenCalledTimes(2)
    expect(cluster.replaces).toHaveBeenCalledTimes(2)
    expect(cluster.spec()).toEqual({
      ...linkedSpec,
      slack: [{ ...storedGroup, userIds: ['U123', 'U456', 'U789'] }],
    })
  })

  it('does not write again when the other writer stored the same conversation', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster({ ...linkedSpec, slack: [] })
    cluster.writeBeforeNextReplace(() => linkedSpec)

    await addSlackTargetAssociation(cluster.gateway, target, identity)

    // Witness: the only replace was refused, and the channel was read again.
    expect(cluster.reads).toHaveBeenCalledTimes(2)
    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    await expect(cluster.replaces.mock.results[0]?.value).rejects.toMatchObject({ code: 409 })
    expect(cluster.spec()).toEqual(linkedSpec)
  })

  it('writes the conversation back when the other writer removed it', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster(linkedSpec)
    cluster.writeBeforeNextReplace(spec => ({ ...spec, slack: [] }))

    await addSlackTargetAssociation(cluster.gateway, target, { ...identity, userId: 'user-b' })

    expect(cluster.replaces).toHaveBeenCalledTimes(2)
    expect(cluster.spec()).toEqual({
      ...linkedSpec,
      slack: [{ ...storedGroup, confirmedByUserId: 'user-b', confirmedAt: LATER }],
    })
  })

  it('refuses another workspace before it reads the channel', async () => {
    const cluster = channelLinkCluster(linkedSpec)

    await expect(
      addSlackTargetAssociation(cluster.gateway, target, {
        ...identity,
        providerWorkspaceId: 'T999',
      })
    ).rejects.toThrow('slack_workspace_mismatch')

    expect(cluster.mutateResource).not.toHaveBeenCalled()
    expect(cluster.reads).not.toHaveBeenCalled()
  })
})

describe('the Slack link session workspace read', () => {
  beforeEach(() => {
    slackLog.debug.mockClear()
    slackLog.info.mockClear()
    slackLog.warn.mockClear()
    slackLog.error.mockClear()
  })

  it('the link session reports a header-refused token as invalid_token_format and logs no token', async () => {
    const tokenMarker = 'fixture-link-session-marker'
    const refusedToken = `${['xoxb', 'fixture', tokenMarker].join('-')}\n${'more'}`
    vi.mocked(getUserAgents).mockResolvedValueOnce({
      userId: 'user-1',
      agentNames: ['agent-a'],
    } as never)
    vi.mocked(listTeams).mockResolvedValueOnce({ currentTeamId: '', items: [] } as never)
    const gateway = {
      getResource: vi.fn().mockResolvedValue({
        metadata: { name: LINK_CHANNEL_NAME, namespace: LINK_CHANNEL_NAMESPACE },
        spec: {
          hostRef: 'agent-a',
          credentialsSecretRef: { name: 'cc-a-credentials' },
          slackSettings: { botHandle: 'Fixture Bot' },
          access: { users: ['user-1'], teams: [] },
        },
      }),
      getSecret: vi.fn().mockResolvedValue({
        metadata: { name: 'cc-a-credentials', namespace: LINK_CHANNEL_NAMESPACE },
        data: { 'slack-bot-token': Buffer.from(refusedToken, 'utf8').toString('base64') },
      }),
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      await expect(
        resolveSlackProviderEventTarget({
          gateway: gateway as never,
          userId: 'user-1',
          targetId: encodeSlackTargetId(LINK_CHANNEL_NAMESPACE, LINK_CHANNEL_NAME),
        })
      ).rejects.toThrow('slack_workspace_unavailable')

      // Witness: the warning line is present with the fixed reason and no err field.
      expect(slackLog.warn).toHaveBeenCalledOnce()
      const line = slackLog.warn.mock.calls[0]![0] as Record<string, unknown>
      expect(line).toEqual({
        event: 'slack_link_session_workspace_unavailable',
        communicationChannelRef: `${LINK_CHANNEL_NAMESPACE}/${LINK_CHANNEL_NAME}`,
        reason: 'invalid_token_format',
      })
      expect(line).not.toHaveProperty('err')
      expect(fetchSpy).not.toHaveBeenCalled()
      const logged = JSON.stringify([...slackLog.warn.mock.calls, ...slackLog.error.mock.calls])
      expect(logged).not.toContain(refusedToken)
      expect(logged).not.toContain(tokenMarker)
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
