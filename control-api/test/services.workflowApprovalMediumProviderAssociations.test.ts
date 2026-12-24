import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getUserAgents, listTeams } from '../src/services/directory/index.js'
import { addSlackTargetAssociation } from '../src/services/workflowApprovalMediumSlackVerificationService.js'
import {
  type TeamsApprovalTarget,
  addTeamsTargetAssociation,
} from '../src/services/workflowApprovalMediumTeamsVerificationService.js'
import {
  LINK_CHANNEL_NAME,
  LINK_CHANNEL_NAMESPACE,
  channelLinkCluster,
} from './helpers/channelLinkCluster.js'

vi.mock('../src/db.js', () => ({
  // Nobody is excluded.
  pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) },
}))

vi.mock('../src/services/directory/index.js', () => ({
  getTeamAgents: vi.fn(),
  getUserAgents: vi.fn(),
  listTeams: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(getUserAgents).mockImplementation(async userId => ({
    userId,
    agentNames: ['agent-a'],
  }))
  vi.mocked(listTeams).mockResolvedValue({ currentTeamId: '', items: [] })
})

const metadata = { name: 'cc-a', namespace: 'channels' }
// What a ready channel stores besides the settings of its provider.
const readySpec = {
  hostRef: 'agent-a',
  access: { mode: 'members', users: ['user-a', 'user-b'], teams: [] },
  credentialsSecretRef: { name: 'cc-a-credentials' },
}
const teamsSettings = {
  appName: 'Evenfire',
  appId: '41e08d37-8d53-4144-87cb-557b8298aed3',
  tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
}

function mutationGateway(current: Record<string, unknown>) {
  const state = { next: null as unknown }
  return {
    state,
    gateway: {
      mutateResource: vi.fn(
        async (
          _resource: string,
          _name: string,
          mutate: (resource: Record<string, unknown>) => unknown,
          _namespace?: string
        ) => {
          state.next = await mutate(current)
        }
      ),
    },
  }
}

describe('workflow approval provider associations', () => {
  it('confirm keeps the flag and the token', async () => {
    const rows = [
      { stored: false, targetReports: true },
      { stored: true, targetReports: false },
    ]
    let ran = 0
    for (const row of rows) {
      const { gateway, state } = mutationGateway({
        metadata,
        spec: {
          ...readySpec,
          slackSettings: { botHandle: 'evenfire', replyOnlyWhenMentioned: row.stored },
          slack: [],
        },
      })
      const secretWrites = {
        createSecret: vi.fn(),
        mergeSecret: vi.fn(),
        removeSecretKey: vi.fn(),
        deleteSecret: vi.fn(),
      }

      await addSlackTargetAssociation(
        { ...gateway, ...secretWrites } as never,
        {
          id: 'target-1',
          medium: 'slack',
          agentName: 'agent-a',
          channelName: 'cc-a',
          channelNamespace: 'channels',
          botLabel: 'Evenfire',
          botUsername: null,
          botDeepLink: null,
          providerWorkspaceId: 'T123',
          replyOnlyWhenMentioned: row.targetReports,
          status: 'ready',
        },
        {
          userId: 'user-a',
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
          providerChannelId: 'C123',
        }
      )

      // Witness: the confirmation wrote the channel, with its workspace.
      expect(gateway.mutateResource).toHaveBeenCalledTimes(1)
      const next = state.next as { spec: Record<string, unknown> }
      expect(next.spec.slackSettings).toEqual({
        botHandle: 'evenfire',
        replyOnlyWhenMentioned: row.stored,
        workspaceId: 'T123',
      })
      expect(next.spec.slack).toEqual([])
      expect(next.spec.credentialsSecretRef).toEqual(readySpec.credentialsSecretRef)
      for (const write of Object.values(secretWrites)) expect(write).not.toHaveBeenCalled()
      ran += 1
    }
    expect(ran).toBe(rows.length)
    expect(ran).toBeGreaterThan(0)
  })

  it('persists Teams conversation metadata captured during confirmation and replies in the thread in a new conversation', async () => {
    const { gateway, state } = mutationGateway({
      metadata,
      spec: { ...readySpec, teamsSettings, teams: [] },
    })

    await addTeamsTargetAssociation(
      gateway as never,
      {
        id: 'target-1',
        medium: 'teams',
        agentName: 'agent-a',
        channelName: 'cc-a',
        channelNamespace: 'channels',
        botLabel: 'Evenfire',
        botUsername: null,
        botDeepLink: null,
        providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
        replyOnlyWhenMentioned: true,
        status: 'ready',
      },
      {
        userId: 'user-a',
        providerUserId: '29:user',
        providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
        providerChannelId: '19:channel@thread.tacv2',
        providerChannelType: 'channel',
        providerChannelTitle: 'General',
        providerTeamId: 'team-1',
        providerTeamsChannelId: '19:channel@thread.tacv2',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
      }
    )

    expect(state.next).toMatchObject({
      spec: {
        teams: [
          {
            channelId: '19:channel@thread.tacv2',
            tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
            serviceUrl: 'https://smba.trafficmanager.net/amer/',
            conversationType: 'channel',
            title: 'General',
            teamId: 'team-1',
            teamsChannelId: '19:channel@thread.tacv2',
            userIds: ['29:user'],
            confirmedByUserId: 'user-a',
            replyInThreads: true,
          },
        ],
      },
    })
  })

  it('preserves an existing Teams conversation thread reply preference', async () => {
    const { gateway, state } = mutationGateway({
      metadata,
      spec: {
        ...readySpec,
        teamsSettings,
        teams: [
          {
            channelId: '19:channel@thread.tacv2',
            tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
            userIds: ['29:existing-user'],
            replyInThreads: false,
          },
        ],
      },
    })

    await addTeamsTargetAssociation(
      gateway as never,
      {
        id: 'target-1',
        medium: 'teams',
        agentName: 'agent-a',
        channelName: 'cc-a',
        channelNamespace: 'channels',
        botLabel: 'Evenfire',
        botUsername: null,
        botDeepLink: null,
        providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
        replyOnlyWhenMentioned: true,
        status: 'ready',
      },
      {
        userId: 'user-a',
        providerUserId: '29:new-user',
        providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
        providerChannelId: '19:channel@thread.tacv2',
        providerChannelType: 'channel',
        providerChannelTitle: 'General',
      }
    )

    expect(state.next).toMatchObject({
      spec: {
        teams: [
          {
            channelId: '19:channel@thread.tacv2',
            tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
            userIds: ['29:existing-user', '29:new-user'],
            replyInThreads: false,
          },
        ],
      },
    })
  })
})

describe('confirming the same Teams conversation again', () => {
  const FIRST = '2026-12-01T10:00:00.000Z'
  const LATER = '2026-12-02T10:00:00.000Z'

  const target: TeamsApprovalTarget = {
    id: 'target-1',
    medium: 'teams',
    agentName: 'agent-a',
    channelName: LINK_CHANNEL_NAME,
    channelNamespace: LINK_CHANNEL_NAMESPACE,
    botLabel: 'Evenfire',
    botUsername: null,
    botDeepLink: null,
    providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
    replyOnlyWhenMentioned: true,
    status: 'ready',
  }
  const identity = {
    userId: 'user-a',
    providerUserId: '29:user',
    providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
    providerChannelId: '19:channel@thread.tacv2',
    providerChannelType: 'channel',
    providerChannelTitle: 'General',
    providerTeamId: 'team-1',
    providerTeamsChannelId: '19:channel@thread.tacv2',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
  }
  const storedGroup = {
    channelId: '19:channel@thread.tacv2',
    tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    conversationType: 'channel',
    teamId: 'team-1',
    teamsChannelId: '19:channel@thread.tacv2',
    title: 'General',
    userIds: ['29:user'],
    confirmedByUserId: 'user-a',
    confirmedAt: FIRST,
    replyInThreads: true,
  }
  const linkedSpec = {
    ...readySpec,
    teamsSettings: { ...teamsSettings, replyOnlyWhenMentioned: true },
    teams: [storedGroup],
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(FIRST))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes the first confirmation and nothing for the second', async () => {
    const cluster = channelLinkCluster({ ...linkedSpec, teams: [] })

    const first = await addTeamsTargetAssociation(cluster.gateway, target, identity)
    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual(linkedSpec)

    vi.setSystemTime(new Date(LATER))
    const second = await addTeamsTargetAssociation(cluster.gateway, target, identity)

    // Witness: the second confirmation read the channel and ended as the first.
    expect(cluster.reads).toHaveBeenCalledTimes(2)
    expect(second).toEqual(first)
    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual(linkedSpec)
  })

  it('writes nothing for an equal stored group that has no confirmation date', async () => {
    const { confirmedAt: _confirmedAt, ...undated } = storedGroup
    const spec = { ...linkedSpec, teams: [undated] }
    const cluster = channelLinkCluster(spec)

    await addTeamsTargetAssociation(cluster.gateway, target, identity)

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
      confirmation: { providerUserId: '29:user-2' },
      changed: { userIds: ['29:user', '29:user-2'] },
    },
    {
      name: 'the title changed',
      confirmation: { providerChannelTitle: 'Board' },
      changed: { title: 'Board' },
    },
    {
      name: 'the service URL changed',
      confirmation: { serviceUrl: 'https://smba.trafficmanager.net/emea/' },
      changed: { serviceUrl: 'https://smba.trafficmanager.net/emea/' },
    },
  ])('writes once and keeps the first date when $name', async ({ confirmation, changed }) => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster(linkedSpec)

    await addTeamsTargetAssociation(cluster.gateway, target, { ...identity, ...confirmation })

    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual({
      ...linkedSpec,
      teams: [{ ...storedGroup, ...changed, confirmedAt: FIRST }],
    })
  })

  it.each([
    {
      conversation: 'a new conversation is refused',
      providerChannelId: '19:other@thread.tacv2',
      result: 'target_not_ready',
    },
    {
      conversation: 'an equal stored conversation has nothing to write',
      providerChannelId: identity.providerChannelId,
      result: null,
    },
  ])('writes nothing on a channel whose settings lost the tenant id: $conversation', async row => {
    const { tenantId: _tenantId, ...withoutTenant } = linkedSpec.teamsSettings
    const spec = { ...linkedSpec, teamsSettings: withoutTenant }
    const cluster = channelLinkCluster(spec)

    await expect(
      addTeamsTargetAssociation(cluster.gateway, target, {
        ...identity,
        providerChannelId: row.providerChannelId,
      })
    ).resolves.toBe(row.result)

    // Witness: the confirmation read the channel.
    expect(cluster.reads).toHaveBeenCalledTimes(1)
    expect(cluster.replaces).not.toHaveBeenCalled()
    expect(cluster.spec()).toEqual(spec)
  })

  it('dates a new conversation with its own confirmation', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster(linkedSpec)

    await addTeamsTargetAssociation(cluster.gateway, target, {
      ...identity,
      providerChannelId: '19:other@thread.tacv2',
    })

    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual({
      ...linkedSpec,
      teams: [
        storedGroup,
        { ...storedGroup, channelId: '19:other@thread.tacv2', confirmedAt: LATER },
      ],
    })
  })

  it('keeps the change another writer stored between the read and the write', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster(linkedSpec)
    cluster.writeBeforeNextReplace(spec => ({
      ...spec,
      teams: [{ ...storedGroup, userIds: ['29:user', '29:user-2'] }],
    }))

    await addTeamsTargetAssociation(cluster.gateway, target, {
      ...identity,
      providerUserId: '29:user-3',
    })

    expect(cluster.reads).toHaveBeenCalledTimes(2)
    expect(cluster.replaces).toHaveBeenCalledTimes(2)
    expect(cluster.spec()).toEqual({
      ...linkedSpec,
      teams: [{ ...storedGroup, userIds: ['29:user', '29:user-2', '29:user-3'] }],
    })
  })

  it('does not write again when the other writer stored the same conversation', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster({ ...linkedSpec, teams: [] })
    cluster.writeBeforeNextReplace(() => linkedSpec)

    await addTeamsTargetAssociation(cluster.gateway, target, identity)

    // Witness: the only replace was refused, and the channel was read again.
    expect(cluster.reads).toHaveBeenCalledTimes(2)
    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    await expect(cluster.replaces.mock.results[0]?.value).rejects.toMatchObject({ code: 409 })
    expect(cluster.spec()).toEqual(linkedSpec)
  })

  it('writes the conversation back when the other writer removed it', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster(linkedSpec)
    cluster.writeBeforeNextReplace(spec => ({ ...spec, teams: [] }))

    await addTeamsTargetAssociation(cluster.gateway, target, { ...identity, userId: 'user-b' })

    expect(cluster.replaces).toHaveBeenCalledTimes(2)
    expect(cluster.spec()).toEqual({
      ...linkedSpec,
      teams: [{ ...storedGroup, confirmedByUserId: 'user-b', confirmedAt: LATER }],
    })
  })

  it('refuses another tenant before it reads the channel', async () => {
    const cluster = channelLinkCluster(linkedSpec)

    await expect(
      addTeamsTargetAssociation(cluster.gateway, target, {
        ...identity,
        providerWorkspaceId: '31e08d37-8d53-4144-87cb-557b8298aed3',
      })
    ).rejects.toThrow('teams_tenant_mismatch')

    expect(cluster.mutateResource).not.toHaveBeenCalled()
    expect(cluster.reads).not.toHaveBeenCalled()
  })
})
