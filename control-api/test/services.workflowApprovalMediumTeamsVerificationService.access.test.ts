import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getTeamAgents, getUserAgents, listTeams } from '../src/services/directory/index.js'
import { ResourceService } from '../src/services/resourceService.js'
import type { VerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  attachTeamsTargetsToAccounts,
  listTeamsApprovalTargets,
  readTeamsCommunicationChannelAccess,
} from '../src/services/workflowApprovalMediumTeamsVerificationService.js'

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

const NAMESPACE = 'channels'
const HOST = 'agent-fixture'
const OTHER_HOST = 'agent-other-fixture'
const USER = 'user-fixture'
const TEAM = 'team-fixture'
const TENANT = '11111111-1111-4111-8111-111111111111'
const APP_ID = '22222222-2222-4222-8222-222222222222'
const SLACK_WORKSPACE = 'T0FIXTURE1'
const CONVERSATION_ID = '19:conversation-fixture@thread.tacv2'
const SENDER_ID = 'sender-fixture'
const TEAMS_CHANNEL = 'teams-fixture'
const SLACK_CHANNEL = 'slack-fixture'

type ChannelFixture = {
  metadata: { name: string; namespace: string; annotations?: Record<string, string> }
  spec: {
    hostRef?: string
    credentialsSecretRef?: { name?: string }
    teamsSettings?: Record<string, unknown>
    slackSettings?: Record<string, unknown>
    access?: { users?: string[]; teams?: string[] }
    teams?: Array<Record<string, unknown>>
    slack?: Array<Record<string, unknown>>
  }
}

function fTeamsChannel(name = TEAMS_CHANNEL): ChannelFixture {
  return {
    metadata: { name, namespace: NAMESPACE },
    spec: {
      hostRef: HOST,
      credentialsSecretRef: { name: `${name}-credentials` },
      teamsSettings: {
        appName: 'Fixture Teams app',
        appId: APP_ID,
        tenantId: TENANT,
      },
      access: { users: [USER] },
    },
  }
}

function fSlackChannel(name = SLACK_CHANNEL): ChannelFixture {
  return {
    metadata: { name, namespace: NAMESPACE },
    spec: {
      hostRef: HOST,
      credentialsSecretRef: { name: `${name}-credentials` },
      slackSettings: { workspaceId: SLACK_WORKSPACE },
      access: { users: [USER] },
    },
  }
}

function teamsSecretData(): Record<string, string> {
  return {
    'teams-app-password': Buffer.from('fixture-teams-app-password').toString('base64'),
  }
}

function slackSecretData(): Record<string, string> {
  return {
    'slack-bot-token': Buffer.from('fixture-slack-bot-token').toString('base64'),
  }
}

type GatewayFixture = ReturnType<typeof createGateway>

function createGateway(channels: ChannelFixture[] = []) {
  const storedChannels = new Map<string, ChannelFixture>()
  const storedSecrets = new Map<string, Record<string, string>>()
  for (const channel of channels) {
    storedChannels.set(`${channel.metadata.namespace}/${channel.metadata.name}`, channel)
    const secretName = channel.spec.credentialsSecretRef?.name
    if (secretName) {
      storedSecrets.set(
        `${channel.metadata.namespace}/${secretName}`,
        channel.spec.slackSettings ? slackSecretData() : teamsSecretData()
      )
    }
  }
  const getResourceCounts = new Map<string, number>()
  const getSecretCounts = new Map<string, number>()
  let channelReadError: unknown = null

  const customApi = {
    getNamespacedCustomObject: vi.fn(
      async (options: { namespace: string; plural: string; name: string }) => {
        if (channelReadError) throw channelReadError
        const channel = storedChannels.get(`${options.namespace}/${options.name}`)
        if (options.plural !== 'communicationchannels' || !channel) {
          throw Object.assign(new Error('not found'), { statusCode: 404 })
        }
        return structuredClone(channel)
      }
    ),
    listNamespacedCustomObject: vi.fn(async (options: { namespace: string; plural: string }) => {
      if (options.plural !== 'communicationchannels') return { items: [] }
      return {
        items: [...storedChannels.values()]
          .filter(channel => channel.metadata.namespace === options.namespace)
          .map(channel => structuredClone(channel)),
      }
    }),
  }
  const resources = new ResourceService(customApi as never, 'control-plane', {
    communicationchannels: NAMESPACE,
  })
  const getResource = vi.fn(async (plural: string, name: string, namespace: string) => {
    getResourceCounts.set(name, (getResourceCounts.get(name) ?? 0) + 1)
    return resources.getResource(plural as never, name, namespace)
  })
  const getSecret = vi.fn(async (name: string, namespace: string) => {
    getSecretCounts.set(name, (getSecretCounts.get(name) ?? 0) + 1)
    const data = storedSecrets.get(`${namespace}/${name}`)
    if (!data) throw Object.assign(new Error('not found'), { statusCode: 404 })
    return { data: structuredClone(data) }
  })
  const listResource = vi.fn(async (plural: string, namespace?: string) =>
    resources.listResource(plural as never, namespace)
  )

  return {
    gateway: {
      getResource,
      getSecret,
      listResource,
    },
    getResource,
    getSecret,
    listResource,
    customApi,
    getResourceCounts,
    getSecretCounts,
    setChannelReadError(error: unknown) {
      channelReadError = error
    },
  }
}

function resourceCount(gateway: GatewayFixture, name: string): number {
  return gateway.getResourceCounts.get(name) ?? 0
}

function secretCount(gateway: GatewayFixture, name: string): number {
  return gateway.getSecretCounts.get(name) ?? 0
}

type TeamMembership = { id: string; agentNames: string[] }

function configureDirectory(
  config: {
    directAgents?: Record<string, string[]>
    teamMemberships?: Record<string, TeamMembership[]>
  } = {}
): void {
  const directAgents = config.directAgents ?? { [USER]: [HOST] }
  const teamMemberships = config.teamMemberships ?? {}
  vi.mocked(getUserAgents).mockImplementation(async (userId: string) => ({
    userId,
    agentNames: directAgents[userId] ?? [],
  }))
  vi.mocked(listTeams).mockImplementation(async (userId: string) => ({
    currentTeamId: '',
    items: (teamMemberships[userId] ?? []).map(team => ({
      id: team.id,
      name: `fixture-${team.id}`,
    })),
  }))
  vi.mocked(getTeamAgents).mockImplementation(async (teamId: string) => {
    const team = Object.values(teamMemberships)
      .flat()
      .find(candidate => candidate.id === teamId)
    return { teamId, agentNames: team?.agentNames ?? [] }
  })
}

function accessInput(
  gateway: GatewayFixture,
  overrides: {
    userId?: string
    hostRef?: string
    channelName?: string
    channelNamespace?: string
  } = {}
) {
  return {
    gateway: gateway.gateway as never,
    userId: overrides.userId ?? USER,
    hostRef: overrides.hostRef ?? HOST,
    channelName: overrides.channelName ?? TEAMS_CHANNEL,
    channelNamespace: overrides.channelNamespace ?? NAMESPACE,
    providerScopeId: TENANT,
  }
}

describe('readTeamsCommunicationChannelAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    configureDirectory()
  })

  it('allows a direct user entry on F-T and reads the channel once and the grants once', async () => {
    const fixture = createGateway([fTeamsChannel()])

    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).resolves.toEqual({
      allowed: true,
      channel: fTeamsChannel(),
    })

    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(1)
    expect(secretCount(fixture, `${TEAMS_CHANNEL}-credentials`)).toBe(0)
    expect(vi.mocked(getUserAgents)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(listTeams)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(getTeamAgents)).not.toHaveBeenCalled()
  })

  it('allows a team entry on the annotation variant without appName', async () => {
    configureDirectory({
      directAgents: { [USER]: [] },
      teamMemberships: { [USER]: [{ id: TEAM, agentNames: [HOST] }] },
    })
    const channel = fTeamsChannel()
    channel.metadata.annotations = { 'clerum.io/teams-app-name': 'Fixture Teams app' }
    delete channel.spec.teamsSettings!.appName
    channel.spec.access = { teams: [TEAM] }
    const fixture = createGateway([channel])

    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).resolves.toEqual({
      allowed: true,
      channel,
    })

    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(1)
    expect(vi.mocked(getUserAgents)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(listTeams)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(getTeamAgents)).toHaveBeenCalledWith(TEAM)
    expect(vi.mocked(getTeamAgents)).toHaveBeenCalledTimes(1)
  })

  it('refuses for a missing channel without reading the grants', async () => {
    const fixture = createGateway([])

    await expect(
      readTeamsCommunicationChannelAccess(accessInput(fixture, { channelName: 'missing-fixture' }))
    ).resolves.toEqual({ allowed: false, accessRefusal: null })

    expect(resourceCount(fixture, 'missing-fixture')).toBe(1)
    expect(vi.mocked(getUserAgents)).not.toHaveBeenCalled()
    expect(vi.mocked(listTeams)).not.toHaveBeenCalled()
    expect(vi.mocked(getTeamAgents)).not.toHaveBeenCalled()
  })

  it.each<{ label: string; channel: () => ChannelFixture }>([
    { label: 'a Slack-only channel (F-S)', channel: () => fSlackChannel() },
    {
      label: 'no appName and no annotation',
      channel: () => {
        const channel = fTeamsChannel()
        delete channel.spec.teamsSettings!.appName
        return channel
      },
    },
    {
      label: 'appId missing',
      channel: () => {
        const channel = fTeamsChannel()
        delete channel.spec.teamsSettings!.appId
        return channel
      },
    },
    {
      label: 'appId not a UUID',
      channel: () => {
        const channel = fTeamsChannel()
        channel.spec.teamsSettings!.appId = 'not-a-uuid-fixture'
        return channel
      },
    },
    {
      label: 'tenantId missing',
      channel: () => {
        const channel = fTeamsChannel()
        delete channel.spec.teamsSettings!.tenantId
        return channel
      },
    },
    {
      label: 'tenantId not a UUID',
      channel: () => {
        const channel = fTeamsChannel()
        channel.spec.teamsSettings!.tenantId = 'not-a-uuid-fixture'
        return channel
      },
    },
    {
      label: 'no hostRef',
      channel: () => {
        const channel = fTeamsChannel()
        delete channel.spec.hostRef
        return channel
      },
    },
    {
      label: 'no credentialsSecretRef.name',
      channel: () => {
        const channel = fTeamsChannel()
        delete channel.spec.credentialsSecretRef!.name
        return channel
      },
    },
  ])('refuses without a grants read when $label', async ({ channel }) => {
    const fixtureChannel = channel()
    const fixture = createGateway([fixtureChannel])

    await expect(
      readTeamsCommunicationChannelAccess(
        accessInput(fixture, { channelName: fixtureChannel.metadata.name })
      )
    ).resolves.toEqual({ allowed: false, accessRefusal: null })

    expect(resourceCount(fixture, fixtureChannel.metadata.name)).toBe(1)
    expect(vi.mocked(getUserAgents)).not.toHaveBeenCalled()
    expect(vi.mocked(listTeams)).not.toHaveBeenCalled()
    expect(vi.mocked(getTeamAgents)).not.toHaveBeenCalled()
  })

  it('refuses another Host before reading the grants, while the named Host is allowed', async () => {
    const fixture = createGateway([fTeamsChannel()])

    // Liveness: the same user and channel accept when the caller names the
    // channel's Host.
    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).resolves.toEqual({
      allowed: true,
      channel: fTeamsChannel(),
    })
    expect(vi.mocked(getUserAgents)).toHaveBeenCalledTimes(1)
    vi.mocked(getUserAgents).mockClear()
    vi.mocked(listTeams).mockClear()
    vi.mocked(getTeamAgents).mockClear()

    await expect(
      readTeamsCommunicationChannelAccess(accessInput(fixture, { hostRef: OTHER_HOST }))
    ).resolves.toEqual({ allowed: false, accessRefusal: null })

    // The channel's Host grant and access entry are intact; only the named
    // Host differs, and the grants are not read for that refusal.
    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(2)
    expect(vi.mocked(getUserAgents)).not.toHaveBeenCalled()
    expect(vi.mocked(listTeams)).not.toHaveBeenCalled()
    expect(vi.mocked(getTeamAgents)).not.toHaveBeenCalled()
  })

  it('refuses after reading the grants when the person holds no grant of the channel Host', async () => {
    configureDirectory({ directAgents: { [USER]: [] } })
    const fixture = createGateway([fTeamsChannel()])

    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).resolves.toEqual({
      allowed: false,
      accessRefusal: 'agent_missing',
    })

    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(1)
    expect(vi.mocked(getUserAgents)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(listTeams)).toHaveBeenCalledTimes(1)
  })

  it('refuses after reading the grants when the person has no access entry', async () => {
    const channel = fTeamsChannel()
    channel.spec.access = { users: ['someone-else-fixture'], teams: [] }
    const fixture = createGateway([channel])

    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).resolves.toEqual({
      allowed: false,
      accessRefusal: 'channel_missing',
    })

    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(1)
    expect(vi.mocked(getUserAgents)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(listTeams)).toHaveBeenCalledTimes(1)
  })

  it('propagates a 503 channel read and never reads the grants', async () => {
    const serverError = Object.assign(new Error('HTTP-Code: 503 Message: service unavailable'), {
      code: 503,
    })
    const fixture = createGateway([fTeamsChannel()])
    fixture.setChannelReadError(serverError)

    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).rejects.toBe(
      serverError
    )

    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(1)
    expect(vi.mocked(getUserAgents)).not.toHaveBeenCalled()
    expect(vi.mocked(listTeams)).not.toHaveBeenCalled()
    expect(vi.mocked(getTeamAgents)).not.toHaveBeenCalled()
  })

  it('propagates a timeout channel read and never reads the grants', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const fixture = createGateway([fTeamsChannel()])
    fixture.setChannelReadError(timeout)

    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).rejects.toBe(timeout)

    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(1)
    expect(vi.mocked(getUserAgents)).not.toHaveBeenCalled()
  })

  it('rejects a namespace outside the configured set before the cluster call', async () => {
    const fixture = createGateway([fTeamsChannel()])

    await expect(
      readTeamsCommunicationChannelAccess(accessInput(fixture, { channelNamespace: 'other-ns' }))
    ).rejects.toThrow('Namespace not allowed: other-ns')

    expect(fixture.getResource).toHaveBeenCalledTimes(1)
    expect(fixture.customApi.getNamespacedCustomObject).not.toHaveBeenCalled()
    expect(vi.mocked(getUserAgents)).not.toHaveBeenCalled()
  })

  it('propagates a getUserAgents failure and never answers a refusal', async () => {
    const grantsError = new Error('directory unavailable (fixture)')
    vi.mocked(getUserAgents).mockRejectedValue(grantsError)
    const fixture = createGateway([fTeamsChannel()])

    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).rejects.toBe(
      grantsError
    )

    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(1)
    expect(vi.mocked(getUserAgents)).toHaveBeenCalledTimes(1)
  })

  it('propagates a listTeams failure and never answers a refusal', async () => {
    const grantsError = new Error('directory unavailable (fixture)')
    vi.mocked(listTeams).mockRejectedValue(grantsError)
    const fixture = createGateway([fTeamsChannel()])

    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).rejects.toBe(
      grantsError
    )

    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(1)
    expect(vi.mocked(listTeams)).toHaveBeenCalledTimes(1)
  })

  it('propagates a getTeamAgents failure and never answers a refusal', async () => {
    const grantsError = new Error('directory unavailable (fixture)')
    configureDirectory({
      directAgents: { [USER]: [] },
      teamMemberships: { [USER]: [{ id: TEAM, agentNames: [HOST] }] },
    })
    vi.mocked(getTeamAgents).mockRejectedValue(grantsError)
    const fixture = createGateway([fTeamsChannel()])

    await expect(readTeamsCommunicationChannelAccess(accessInput(fixture))).rejects.toBe(
      grantsError
    )

    expect(resourceCount(fixture, TEAMS_CHANNEL)).toBe(1)
    expect(vi.mocked(getTeamAgents)).toHaveBeenCalledWith(TEAM)
    expect(vi.mocked(getTeamAgents)).toHaveBeenCalledTimes(1)
  })
})

function teamsAccount(overrides: Partial<VerifiedMediumAccount> = {}): VerifiedMediumAccount {
  return {
    id: 'account-fixture',
    userId: USER,
    medium: 'teams',
    providerUserId: SENDER_ID,
    providerWorkspaceId: TENANT,
    providerChannelId: CONVERSATION_ID,
    communicationChannelRef: `${NAMESPACE}/${TEAMS_CHANNEL}`,
    displayName: null,
    disabledAt: null,
    ...overrides,
  }
}

describe('Profile Teams targets', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    configureDirectory()
  })

  it('lists the Teams channel of a person with access who never linked in Teams, and not the Slack-only one', async () => {
    const fixture = createGateway([fTeamsChannel(), fSlackChannel()])

    const targets = await listTeamsApprovalTargets({
      gateway: fixture.gateway as never,
      userId: USER,
    })

    expect(targets.items).toHaveLength(1)
    expect(targets.items[0]).toMatchObject({
      medium: 'teams',
      agentName: HOST,
      channelName: TEAMS_CHANNEL,
      channelNamespace: NAMESPACE,
      providerWorkspaceId: TENANT,
    })
    expect(vi.mocked(getUserAgents)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(listTeams)).toHaveBeenCalledTimes(1)
  })

  it('attaches a Teams account target from its channel ref and the person access, not from spec.teams[].userIds', async () => {
    const channel = fTeamsChannel()
    // The conversation lists another sender only: the account still gets its
    // target from the channel and the person's access.
    channel.spec.teams = [
      { channelId: CONVERSATION_ID, tenantId: TENANT, userIds: ['someone-else-fixture'] },
    ]
    const fixture = createGateway([channel])
    const account = teamsAccount()

    const attached = await attachTeamsTargetsToAccounts(fixture.gateway as never, USER, [account])

    expect(attached).toHaveLength(1)
    expect(attached[0]!.targets).toHaveLength(1)
    expect(attached[0]!.targets![0]).toMatchObject({
      medium: 'teams',
      agentName: HOST,
      channelName: TEAMS_CHANNEL,
      channelNamespace: NAMESPACE,
    })
    expect(fixture.listResource).toHaveBeenCalledTimes(1)
    expect(vi.mocked(getUserAgents)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(listTeams)).toHaveBeenCalledTimes(1)
  })

  it('leaves the target out when access is removed, the channel is Slack-only, the account is disabled or points to another ref', async () => {
    const teamsClosed = fTeamsChannel('teams-closed-fixture')
    teamsClosed.spec.access = { users: [], teams: [] }
    const fixture = createGateway([fTeamsChannel(), teamsClosed, fSlackChannel()])
    const accessible = teamsAccount({
      id: 'account-accessible-fixture',
      communicationChannelRef: `${NAMESPACE}/${TEAMS_CHANNEL}`,
    })
    const removedAccess = teamsAccount({
      id: 'account-removed-fixture',
      userId: 'user-without-access-fixture',
      communicationChannelRef: `${NAMESPACE}/teams-closed-fixture`,
    })
    const slackOnly = teamsAccount({
      id: 'account-slack-channel-fixture',
      communicationChannelRef: `${NAMESPACE}/${SLACK_CHANNEL}`,
    })
    const disabled = teamsAccount({
      id: 'account-disabled-fixture',
      disabledAt: '2026-12-01T00:00:00.000Z',
    })
    const otherRef = teamsAccount({
      id: 'account-other-ref-fixture',
      communicationChannelRef: `${NAMESPACE}/deleted-fixture`,
    })
    const slackAccount: VerifiedMediumAccount = {
      ...accessible,
      id: 'account-slack-fixture',
      medium: 'slack',
    }

    // Make the first account's user hold access for the positive witness.
    configureDirectory({ directAgents: { [USER]: [HOST] } })
    const attached = await attachTeamsTargetsToAccounts(fixture.gateway as never, USER, [
      accessible,
      slackOnly,
      disabled,
      otherRef,
      slackAccount,
    ])

    expect(attached.map(account => [account.id, account.targets?.length ?? null])).toEqual([
      ['account-accessible-fixture', 1],
      ['account-slack-channel-fixture', 0],
      ['account-disabled-fixture', 0],
      ['account-other-ref-fixture', 0],
      ['account-slack-fixture', null],
    ])

    // The second user has no access entry: the same channel ref yields no
    // target for them.
    configureDirectory({ directAgents: { [removedAccess.userId]: [HOST] } })
    const unattached = await attachTeamsTargetsToAccounts(
      fixture.gateway as never,
      removedAccess.userId,
      [removedAccess]
    )
    expect(unattached[0]!.targets).toEqual([])
  })
})
