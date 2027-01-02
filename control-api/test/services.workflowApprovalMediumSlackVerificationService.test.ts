import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getUserAgents, listTeams } from '../src/services/directory/index.js'
import { ResourceService } from '../src/services/resourceService.js'
import {
  type SlackApprovalTarget,
  addSlackTargetAssociation,
  hasSlackProviderEnabled,
  readSlackCommunicationChannelAccess,
  resolveSlackCommunicationChannelTarget,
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

describe('the Slack target of a channel', () => {
  // The list that earlier versions stored on every confirmation.
  const oldList = [{ channelId: 'G000', workspaceId: 'T999', userIds: ['U000'] }]
  const baseSpec = {
    hostRef: 'agent-a',
    access: { mode: 'members', users: ['user-a'], teams: [] },
    credentialsSecretRef: { name: 'cc-a-credentials' },
  }
  const resolveTarget = (spec: Record<string, unknown>) =>
    resolveSlackCommunicationChannelTarget({
      gateway: gatewayOverCustomApi(async () => ({
        metadata: { name: LINK_CHANNEL_NAME, namespace: LINK_CHANNEL_NAMESPACE },
        spec,
      })).gateway,
      userId: 'user-a',
      channelName: LINK_CHANNEL_NAME,
      channelNamespace: LINK_CHANNEL_NAMESPACE,
    })

  beforeEach(() => {
    vi.mocked(getUserAgents).mockResolvedValue({ userId: 'user-a', agentNames: ['agent-a'] })
    vi.mocked(listTeams).mockResolvedValue({ currentTeamId: '', items: [] })
  })

  afterEach(() => {
    vi.mocked(getUserAgents).mockReset()
    vi.mocked(listTeams).mockReset()
  })

  it.each([
    { name: 'its workspace', settings: { workspaceId: 'T123' }, workspace: 'T123' },
    {
      name: 'its workspace, not the one of an old list',
      settings: { workspaceId: 'T123' },
      slack: oldList,
      workspace: 'T123',
    },
    {
      name: 'no workspace when only an old list has one',
      settings: { botHandle: 'Evenfire' },
      slack: oldList,
      workspace: null,
    },
  ])('has $name', async ({ settings, slack, workspace }) => {
    const target = await resolveTarget({
      ...baseSpec,
      slackSettings: settings,
      ...(slack ? { slack } : {}),
    })

    expect(target).toMatchObject({ channelName: LINK_CHANNEL_NAME, providerWorkspaceId: workspace })
  })

  it('does not exist on a channel that holds only an old list', async () => {
    await expect(resolveTarget({ ...baseSpec, slack: oldList })).rejects.toThrow(
      'slack_target_not_ready'
    )

    // Witness: one setting on the same channel gives it a target.
    await expect(
      resolveTarget({ ...baseSpec, slack: oldList, slackSettings: { botHandle: 'Evenfire' } })
    ).resolves.toMatchObject({ channelName: LINK_CHANNEL_NAME })
  })

  it.each([
    { name: 'the workspace', spec: { slackSettings: { workspaceId: 'T123' } }, serves: true },
    { name: 'the bot handle', spec: { slackSettings: { botHandle: 'Evenfire' } }, serves: true },
    {
      name: 'the mention choice',
      spec: { slackSettings: { replyOnlyWhenMentioned: false } },
      serves: true,
    },
    { name: 'the thread choice', spec: { slackSettings: { replyInThreads: false } }, serves: true },
    { name: 'empty settings', spec: { slackSettings: {} }, serves: false },
    { name: 'only an old list', spec: { slack: oldList }, serves: false },
  ])('a channel with $name serves Slack: $serves', ({ spec, serves }) => {
    expect(hasSlackProviderEnabled({ spec })).toBe(serves)
  })
})

describe('confirming a Slack conversation', () => {
  const target: SlackApprovalTarget = {
    id: 'target-1',
    medium: 'slack',
    agentName: 'agent-a',
    channelName: LINK_CHANNEL_NAME,
    channelNamespace: LINK_CHANNEL_NAMESPACE,
    botLabel: 'Evenfire',
    botUsername: 'Evenfire',
    botDeepLink: null,
    providerWorkspaceId: null,
    replyOnlyWhenMentioned: true,
    status: 'ready',
  }
  const identity = {
    userId: 'user-a',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'G123',
  }
  // An entry of the list that earlier versions wrote on every confirmation.
  const oldEntry = { channelId: 'G000', workspaceId: 'T123', userIds: ['U000'] }
  const settings = { botHandle: 'Evenfire', replyOnlyWhenMentioned: true }
  const firstSpec = {
    hostRef: 'agent-a',
    access: { mode: 'members', users: ['user-a'], teams: [] },
    credentialsSecretRef: { name: 'cc-a-credentials' },
    slackSettings: settings,
  }
  const withWorkspace = (workspaceId: string, spec: Record<string, unknown> = firstSpec) => ({
    ...spec,
    slackSettings: { ...(spec.slackSettings as Record<string, unknown>), workspaceId },
  })

  beforeEach(() => {
    vi.mocked(getUserAgents).mockResolvedValue({ userId: 'user-a', agentNames: ['agent-a'] })
    vi.mocked(listTeams).mockResolvedValue({ currentTeamId: '', items: [] })
  })

  afterEach(() => {
    vi.mocked(getUserAgents).mockReset()
    vi.mocked(listTeams).mockReset()
  })

  it.each([
    { name: 'no list', spec: firstSpec },
    { name: 'an empty list', spec: { ...firstSpec, slack: [] } },
    { name: 'an old list', spec: { ...firstSpec, slack: [oldEntry] } },
  ])('stores only the missing workspace on a channel with $name', async ({ spec }) => {
    const cluster = channelLinkCluster(spec)

    await addSlackTargetAssociation(cluster.gateway, target, identity)

    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual(withWorkspace('T123', spec))
  })

  it.each([
    { name: 'the same workspace', stored: 'T123' },
    { name: 'another workspace', stored: 'T999' },
  ])('writes nothing on a channel that stores $name', async ({ stored }) => {
    const spec = withWorkspace(stored, { ...firstSpec, slack: [oldEntry] })
    const cluster = channelLinkCluster(spec)

    await addSlackTargetAssociation(cluster.gateway, target, identity)

    // Witness: the confirmation read the channel.
    expect(cluster.reads).toHaveBeenCalledTimes(1)
    expect(cluster.replaces).not.toHaveBeenCalled()
    expect(cluster.spec()).toEqual(spec)
  })

  it('writes the first confirmation and nothing for the second', async () => {
    const cluster = channelLinkCluster(firstSpec)

    const first = await addSlackTargetAssociation(cluster.gateway, target, identity)
    const second = await addSlackTargetAssociation(cluster.gateway, target, identity)

    expect(cluster.reads).toHaveBeenCalledTimes(2)
    expect(second).toEqual(first)
    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual(withWorkspace('T123'))
  })

  it('keeps the workspace that another first confirmation stored before its write', async () => {
    const cluster = channelLinkCluster(firstSpec)
    cluster.writeBeforeNextReplace(() => withWorkspace('T999'))

    await addSlackTargetAssociation(cluster.gateway, target, identity)

    // Witness: the only replace was refused, and the channel was read again.
    expect(cluster.reads).toHaveBeenCalledTimes(2)
    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    await expect(cluster.replaces.mock.results[0]?.value).rejects.toMatchObject({ code: 409 })
    expect(cluster.spec()).toEqual(withWorkspace('T999'))
  })

  it('keeps the change another writer stored between the read and the write', async () => {
    const cluster = channelLinkCluster(firstSpec)
    const changed = {
      ...firstSpec,
      slackSettings: { ...settings, replyOnlyWhenMentioned: false },
      slack: [oldEntry],
    }
    cluster.writeBeforeNextReplace(() => changed)

    await addSlackTargetAssociation(cluster.gateway, target, identity)

    expect(cluster.reads).toHaveBeenCalledTimes(2)
    expect(cluster.replaces).toHaveBeenCalledTimes(2)
    expect(cluster.spec()).toEqual(withWorkspace('T123', changed))
  })

  it('refuses another workspace than the checked one before it reads the channel', async () => {
    const cluster = channelLinkCluster(withWorkspace('T123'))

    await expect(
      addSlackTargetAssociation(
        cluster.gateway,
        { ...target, providerWorkspaceId: 'T123' },
        { ...identity, providerWorkspaceId: 'T999' }
      )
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
