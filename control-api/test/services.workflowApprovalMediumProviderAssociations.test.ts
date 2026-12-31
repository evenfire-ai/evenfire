import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
          state.next = mutate(current)
        }
      ),
    },
  }
}

describe('workflow approval provider associations', () => {
  it('persists Slack conversation metadata captured during confirmation', async () => {
    const { gateway, state } = mutationGateway({ spec: { slack: [] } })

    await addSlackTargetAssociation(
      gateway as never,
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
        replyOnlyWhenMentioned: true,
        status: 'ready',
      },
      {
        userId: 'user-a',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'G123',
        providerChannelType: 'private_channel',
        providerChannelTitle: '#leadership',
      }
    )

    expect(state.next).toMatchObject({
      spec: {
        slack: [
          {
            channelId: 'G123',
            workspaceId: 'T123',
            conversationType: 'private_channel',
            title: '#leadership',
            userIds: ['U123'],
            confirmedByUserId: 'user-a',
          },
        ],
      },
    })
  })

  it('confirm keeps the flag and the token', async () => {
    const rows = [
      { stored: false, targetReports: true },
      { stored: true, targetReports: false },
    ]
    let ran = 0
    for (const row of rows) {
      const credentialsSecretRef = { name: 'cc-a-credentials' }
      const { gateway, state } = mutationGateway({
        spec: {
          credentialsSecretRef,
          slackSettings: { replyOnlyWhenMentioned: row.stored },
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
          providerChannelType: 'public_channel',
          providerChannelTitle: '#general',
        }
      )

      // Witness: the confirmation wrote the channel, with the new conversation.
      expect(gateway.mutateResource).toHaveBeenCalledTimes(1)
      const next = state.next as { spec: Record<string, unknown> }
      expect(next.spec.slack).toEqual([expect.objectContaining({ channelId: 'C123' })])
      expect(next.spec.slackSettings).toMatchObject({ replyOnlyWhenMentioned: row.stored })
      expect(next.spec.credentialsSecretRef).toEqual(credentialsSecretRef)
      for (const write of Object.values(secretWrites)) expect(write).not.toHaveBeenCalled()
      ran += 1
    }
    expect(ran).toBe(rows.length)
    expect(ran).toBeGreaterThan(0)
  })

  it('persists Teams conversation metadata captured during confirmation', async () => {
    const { gateway, state } = mutationGateway({ spec: { teams: [] } })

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
          },
        ],
      },
    })
    expect(state.next).not.toHaveProperty('spec.teams[0].replyInThreads')
  })

  it.each([true, false])('drops a reply setting of %s stored on the conversation', async stored => {
    const { gateway, state } = mutationGateway({
      spec: {
        teams: [
          {
            channelId: '19:channel@thread.tacv2',
            tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
            userIds: ['29:existing-user'],
            replyInThreads: stored,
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
          },
        ],
      },
    })
    expect(state.next).not.toHaveProperty('spec.teams[0].replyInThreads')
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
  }
  const linkedSpec = {
    hostRef: 'agent-a',
    teamsSettings: {
      tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
      replyOnlyWhenMentioned: true,
    },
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
    const cluster = channelLinkCluster({
      hostRef: 'agent-a',
      teamsSettings: { replyOnlyWhenMentioned: true },
      teams: [],
    })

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

  it.each([true, false])(
    'writes once to drop a stored reply setting of %s and keeps the rest',
    async replyInThreads => {
      vi.setSystemTime(new Date(LATER))
      const cluster = channelLinkCluster({
        ...linkedSpec,
        teams: [{ ...storedGroup, replyInThreads }],
      })

      await addTeamsTargetAssociation(cluster.gateway, target, identity)
      expect(cluster.replaces).toHaveBeenCalledTimes(1)
      expect(cluster.spec()).toEqual(linkedSpec)

      await addTeamsTargetAssociation(cluster.gateway, target, identity)
      expect(cluster.reads).toHaveBeenCalledTimes(2)
      expect(cluster.replaces).toHaveBeenCalledTimes(1)
    }
  )

  it('writes the missing tenant id of the settings and keeps the first date', async () => {
    vi.setSystemTime(new Date(LATER))
    const cluster = channelLinkCluster({
      ...linkedSpec,
      teamsSettings: { replyOnlyWhenMentioned: true },
    })

    await addTeamsTargetAssociation(cluster.gateway, target, identity)

    expect(cluster.replaces).toHaveBeenCalledTimes(1)
    expect(cluster.spec()).toEqual(linkedSpec)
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
