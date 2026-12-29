import { beforeEach, describe, expect, it, vi } from 'vitest'
import { withTransaction } from '../src/db.js'
import { getTeamAgents, getUserAgents, listTeams } from '../src/services/directory/index.js'
import { ResourceService } from '../src/services/resourceService.js'
import {
  confirmTelegramProviderEventChallenge,
  disableVerifiedMediumAccountWithTelegramAssociations,
} from '../src/services/workflowApprovalMediumTelegramProviderEventService.js'
import { attachTelegramTargetsToAccounts } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import {
  TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
  createTelegramProviderEventChallenge,
  listTelegramApprovalTargets,
  readTelegramCommunicationChannelAccess,
  telegramApprovalTargetIdOrNull,
  telegramProviderEventCodeHash,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import { MockGateway } from './mockGateway.js'

const mockedQuery = vi.hoisted(() => vi.fn())

vi.mock('../src/db.js', () => ({
  pool: {
    // Nobody here is excluded; every other statement goes to the double.
    query: async (sql: string, params?: unknown[]) =>
      sql.includes('FROM external_channel_exclusions')
        ? { rows: [], rowCount: 0 }
        : mockedQuery(sql, params),
  },
  withTransaction: vi.fn(),
}))

vi.mock('../src/services/directory/index.js', () => ({
  getTeamAgents: vi.fn(),
  getUserAgents: vi.fn(),
  listTeams: vi.fn(),
}))

const mockedWithTransaction = vi.mocked(withTransaction)
const mockedGetUserAgents = vi.mocked(getUserAgents)
const mockedGetTeamAgents = vi.mocked(getTeamAgents)
const mockedListTeams = vi.mocked(listTeams)

type ClerumPlural = Parameters<ResourceService['getResource']>[0]

// The channel read goes through the real ResourceService, so each failure is
// the error that service raises for that Kubernetes answer (see the Slack twin
// in services.workflowApprovalMediumSlackVerificationService.test.ts).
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

function telegramProviderTarget(hostRef = 'agent-a') {
  return {
    hostRef,
    communicationChannelNamespace: 'channels',
    communicationChannelName: `${hostRef}-telegram`,
  }
}

async function seedTelegramChannel(
  gateway: MockGateway,
  hostRef = 'agent-a',
  userIds: string[] = ['seed-user']
) {
  return gateway.createResource(
    'communicationchannels',
    {
      metadata: {
        name: `${hostRef}-telegram`,
      },
      spec: {
        hostRef,
        access: { users: ['user-1'], teams: [] },
        credentialsSecretRef: { name: `${hostRef}-credentials` },
        telegramSettings: { botHandle: '@clerum_test_bot' },
        telegram: [{ channelId: 'seed-chat', chatType: 'private', userIds }],
      },
    },
    'channels'
  )
}

describe('Telegram workflow approval medium verification', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedQuery.mockReset()
    mockedWithTransaction.mockReset()
    mockedGetUserAgents.mockResolvedValue({ userId: 'user-1', agentNames: ['agent-a'] })
    mockedGetTeamAgents.mockResolvedValue({ teamId: 'team-1', agentNames: [] })
    mockedListTeams.mockResolvedValue({ currentTeamId: '', items: [] })
  })

  it('lists only active Telegram targets for agents the user can access', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway, 'agent-a')
    await seedTelegramChannel(gateway, 'agent-b')
    await gateway.createResource(
      'communicationchannels',
      {
        metadata: { name: 'agent-a-email-only' },
        spec: { hostRef: 'agent-a', credentialsSecretRef: { name: 'email-creds' }, email: [] },
      },
      'channels'
    )

    const targets = await listTelegramApprovalTargets({
      gateway: gateway as never,
      userId: 'user-1',
    })

    expect(targets.items).toHaveLength(1)
    expect(targets.items[0]).toMatchObject({
      agentName: 'agent-a',
      botDeepLink: 'https://t.me/clerum_test_bot',
      botUsername: 'clerum_test_bot',
      medium: 'telegram',
    })
    expect(JSON.stringify(targets.items[0])).not.toContain('telegram-bot-token')
  })

  it('does not list a target when the user has agent access but no channel access grant', async () => {
    const gateway = new MockGateway('channels')
    await gateway.createResource(
      'communicationchannels',
      {
        metadata: { name: 'agent-a-telegram' },
        spec: {
          hostRef: 'agent-a',
          access: { users: ['user-2'], teams: [] },
          credentialsSecretRef: { name: 'agent-a-credentials' },
          telegramSettings: { botHandle: '@clerum_test_bot' },
        },
      },
      'channels'
    )

    const targets = await listTelegramApprovalTargets({
      gateway: gateway as never,
      userId: 'user-1',
    })

    expect(targets.items).toEqual([])
  })

  it('does not list a team-granted target when the team has no agent access', async () => {
    const gateway = new MockGateway('channels')
    await gateway.createResource(
      'communicationchannels',
      {
        metadata: { name: 'agent-a-telegram' },
        spec: {
          hostRef: 'agent-a',
          access: { users: [], teams: ['team-1'] },
          credentialsSecretRef: { name: 'agent-a-credentials' },
          telegramSettings: { botHandle: '@clerum_test_bot' },
        },
      },
      'channels'
    )
    mockedGetUserAgents.mockResolvedValue({ userId: 'user-1', agentNames: [] })
    mockedListTeams.mockResolvedValue({ currentTeamId: 'team-1', items: [{ id: 'team-1' }] })
    mockedGetTeamAgents.mockResolvedValue({ teamId: 'team-1', agentNames: [] })

    const targets = await listTelegramApprovalTargets({
      gateway: gateway as never,
      userId: 'user-1',
    })

    expect(targets.items).toEqual([])
  })

  it('lists a target when the user has direct channel and agent access', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway, 'agent-a', [])

    const targets = await listTelegramApprovalTargets({
      gateway: gateway as never,
      userId: 'user-1',
    })

    expect(targets.items).toHaveLength(1)
    expect(targets.items[0]).toMatchObject({
      agentName: 'agent-a',
      channelName: 'agent-a-telegram',
    })
  })

  it('does not treat empty telegramSettings as an enabled Telegram provider', async () => {
    const gateway = new MockGateway('channels')
    await gateway.createResource(
      'communicationchannels',
      {
        metadata: { name: 'agent-a-empty-telegram' },
        spec: {
          hostRef: 'agent-a',
          access: { users: ['user-1'], teams: [] },
          credentialsSecretRef: { name: 'agent-a-credentials' },
          telegramSettings: {},
        },
      },
      'channels'
    )

    const targets = await listTelegramApprovalTargets({
      gateway: gateway as never,
      userId: 'user-1',
    })

    expect(targets.items).toEqual([])
  })

  it('revokes operational access when the user loses current agent access', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway)
    const input = {
      gateway: gateway as never,
      userId: 'user-1',
      hostRef: 'agent-a',
      channelName: 'agent-a-telegram',
      channelNamespace: 'channels',
    }

    await expect(readTelegramCommunicationChannelAccess(input)).resolves.toEqual({ allowed: true })

    mockedGetUserAgents.mockResolvedValueOnce({ userId: 'user-1', agentNames: [] })
    await expect(readTelegramCommunicationChannelAccess(input)).resolves.toEqual({
      allowed: false,
      accessRefusal: 'agent_missing',
    })
  })

  it('a CommunicationChannel read error propagates; a missing channel is still refused', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway)
    const input = {
      gateway: gateway as never,
      userId: 'user-1',
      hostRef: 'agent-a',
      channelName: 'agent-a-telegram',
      channelNamespace: 'channels',
    }

    await expect(readTelegramCommunicationChannelAccess(input)).resolves.toEqual({ allowed: true })

    gateway.failGetResource(
      'communicationchannels',
      Object.assign(new Error('apiserver unavailable'), { statusCode: 503 })
    )
    await expect(readTelegramCommunicationChannelAccess(input)).rejects.toMatchObject({
      statusCode: 503,
    })

    await expect(
      readTelegramCommunicationChannelAccess({ ...input, channelName: 'missing-telegram' })
    ).resolves.toEqual({ allowed: false, accessRefusal: null })
  })

  it('only a missing channel means not linked', async () => {
    const accessInput = (gateway: never, channelNamespace = 'channels') => ({
      gateway,
      userId: 'user-1',
      hostRef: 'agent-a',
      channelName: 'agent-a-telegram',
      channelNamespace,
    })
    mockedGetUserAgents.mockClear()

    const missing = gatewayOverCustomApi(async () => {
      throw Object.assign(new Error('HTTP-Code: 404 Message: not found'), { code: 404 })
    })
    await expect(
      readTelegramCommunicationChannelAccess(accessInput(missing.gateway))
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
      readTelegramCommunicationChannelAccess(accessInput(unavailable.gateway))
    ).rejects.toBe(serverError)
    expect(unavailable.getResource).toHaveBeenCalledTimes(1)

    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const timedOut = gatewayOverCustomApi(async () => {
      throw timeout
    })
    await expect(
      readTelegramCommunicationChannelAccess(accessInput(timedOut.gateway))
    ).rejects.toBe(timeout)
    expect(timedOut.getResource).toHaveBeenCalledTimes(1)

    const outsideNamespace = gatewayOverCustomApi(async () => ({}))
    await expect(
      readTelegramCommunicationChannelAccess(accessInput(outsideNamespace.gateway, 'other-ns'))
    ).rejects.toThrow('Namespace not allowed: other-ns')
    expect(outsideNamespace.getResource).toHaveBeenCalledTimes(1)
    expect(outsideNamespace.customApi.getNamespacedCustomObject).not.toHaveBeenCalled()

    // No case reached the access lookup: each one ended at the channel read.
    expect(mockedGetUserAgents).not.toHaveBeenCalled()
  })

  it('creates a target-scoped challenge with a provider-event pending marker', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway)
    const [target] = (
      await listTelegramApprovalTargets({ gateway: gateway as never, userId: 'user-1' })
    ).items
    mockedQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never).mockResolvedValueOnce({
      rows: [{ id: 'challenge-1', expiresAt: '2026-06-02T12:00:00.000Z' }],
      rowCount: 1,
    } as never)

    const challenge = await createTelegramProviderEventChallenge({
      gateway: gateway as never,
      userId: 'user-1',
      targetId: target!.id,
    })

    expect(challenge.code).toMatch(/^\d{6}$/)
    expect(mockedQuery).toHaveBeenCalledTimes(2)
    const seededChannel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as { spec: { hostRef?: unknown } }
    expect(seededChannel.spec.hostRef).toBe('agent-a')
    expect(target!.agentName).toBe('agent-a')
    expect(String(mockedQuery.mock.calls[0]![0])).toContain('SET consumed_at = NOW()')
    expect(mockedQuery.mock.calls[0]![1]).toEqual([telegramProviderEventCodeHash(challenge.code)])
    expect(String(mockedQuery.mock.calls[1]![0])).toContain('ON CONFLICT (medium, code_hash)')
    expect(String(mockedQuery.mock.calls[1]![0])).toContain('DO NOTHING')
    expect(String(mockedQuery.mock.calls[1]![0])).toContain('issuing_host_ref')
    expect(mockedQuery.mock.calls[1]![1]).toEqual([
      'user-1',
      TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
      target!.id,
      telegramProviderEventCodeHash(challenge.code),
      expect.any(Number),
      'agent-a',
    ])
  })

  it('lists a Telegram target before any user is verified for that bot', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway, 'agent-a', [])

    const targets = await listTelegramApprovalTargets({
      gateway: gateway as never,
      userId: 'user-1',
    })

    expect(targets.items).toHaveLength(1)
    expect(targets.items[0]).toMatchObject({ agentName: 'agent-a', medium: 'telegram' })
  })

  it('does not attach an account to unverified Telegram transport rows', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway, 'agent-a', ['telegram-user-1'])
    const accounts = await attachTelegramTargetsToAccounts(gateway as never, 'user-1', [
      {
        id: 'account-1',
        userId: 'user-1',
        medium: 'telegram',
        providerUserId: 'telegram-user-1',
        providerWorkspaceId: null,
        providerChannelId: 'seed-chat',
        communicationChannelRef: 'channels/agent-a-telegram',
        disabledAt: null,
      },
    ])

    expect(accounts[0]?.targets).toEqual([])
    expect(accounts[0]?.providerChannelType).toBeNull()
  })

  it('answers challenge_not_found when the named channel does not exist', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway, 'agent-a')
    const getResource = vi.spyOn(gateway, 'getResource')
    const missingTargetId = telegramApprovalTargetIdOrNull('channels', 'agent-b-telegram')
    if (!missingTargetId) throw new Error('agent-b-telegram is not a Kubernetes name')
    mockedQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'challenge-1',
          userId: 'user-1',
          userEmail: 'user@example.com',
          targetId: missingTargetId,
          isExpired: false,
          consumedAt: null,
        },
      ],
      rowCount: 1,
    } as never)

    await expect(
      confirmTelegramProviderEventChallenge({
        gateway: gateway as never,
        callerHostRefs: ['agent-a'],
        code: '123456',
        providerUserId: '777',
        providerChannelId: '777',
        providerChannelType: 'private',
        providerTarget: telegramProviderTarget('agent-b'),
      })
    ).resolves.toEqual({ ok: false, error: 'challenge_not_found' })
    // Witness: the lookup ran and the named channel was read once.
    expect(mockedQuery).toHaveBeenCalledTimes(1)
    expect(getResource).toHaveBeenCalledWith(
      'communicationchannels',
      'agent-b-telegram',
      'channels'
    )
    expect(mockedWithTransaction).not.toHaveBeenCalled()
    const channel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as { spec: { telegram: Array<{ channelId: string; chatType?: string; userIds: string[] }> } }
    expect(channel.spec.telegram).not.toContainEqual({
      channelId: '777',
      chatType: 'private',
      userIds: ['777'],
    })
  })

  it("answers telegram_target_not_found when the body hostRef differs from the channel's", async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway, 'agent-a')
    const [target] = (
      await listTelegramApprovalTargets({ gateway: gateway as never, userId: 'user-1' })
    ).items
    mockedQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'challenge-1',
          userId: 'user-1',
          userEmail: 'user@example.com',
          targetId: target!.id,
          isExpired: false,
          consumedAt: null,
        },
      ],
      rowCount: 1,
    } as never)

    await expect(
      confirmTelegramProviderEventChallenge({
        gateway: gateway as never,
        callerHostRefs: ['agent-a'],
        code: '123456',
        providerUserId: '777',
        providerChannelId: '777',
        providerChannelType: 'private',
        providerTarget: {
          hostRef: 'agent-b',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'agent-a-telegram',
        },
      })
    ).resolves.toEqual({ ok: false, error: 'telegram_target_not_found' })
    // Witness: the challenge lookup ran.
    expect(mockedQuery).toHaveBeenCalledTimes(1)
    expect(mockedWithTransaction).not.toHaveBeenCalled()
  })

  it('rejects provider confirmation when Telegram private chat identity is inconsistent', async () => {
    const gateway = new MockGateway('channels')

    await expect(
      confirmTelegramProviderEventChallenge({
        gateway: gateway as never,
        callerHostRefs: ['agent-a'],
        code: '123456',
        providerUserId: '777',
        providerChannelId: '778',
        providerChannelType: 'private',
        providerTarget: telegramProviderTarget('agent-a'),
      })
    ).resolves.toEqual({ ok: false, error: 'invalid_provider_identity' })
    expect(mockedQuery).not.toHaveBeenCalled()
    expect(mockedWithTransaction).not.toHaveBeenCalled()
  })

  it('disables the account and removes only that confirmed Telegram association', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway, 'agent-a', [])
    const channel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as {
      spec: {
        telegram: Array<{
          channelId: string
          chatType?: string
          userIds?: string[]
          confirmedByUserId?: string
        }>
      }
    }
    channel.spec.telegram.push({
      channelId: '777',
      chatType: 'private',
      confirmedByUserId: 'user-1',
    })
    channel.spec.telegram.push({
      channelId: '777',
      chatType: 'private',
      confirmedByUserId: 'user-2',
    })
    channel.spec.telegram.push({ channelId: '777', chatType: 'private', userIds: ['777'] })
    mockedQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'account-1',
            medium: 'telegram',
            providerUserId: '777',
            providerChannelId: '777',
            disabledAt: null,
          },
        ],
        rowCount: 1,
      } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)

    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({
        gateway: gateway as never,
        userId: 'user-1',
        accountId: 'account-1',
      })
    ).resolves.toBe(true)

    const updated = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as {
      spec: {
        telegram: Array<{
          channelId: string
          chatType?: string
          userIds?: string[]
          confirmedByUserId?: string
        }>
      }
    }
    expect(updated.spec.telegram).toContainEqual({
      channelId: 'seed-chat',
      chatType: 'private',
      userIds: [],
    })
    expect(updated.spec.telegram).not.toContainEqual(
      expect.objectContaining({ channelId: '777', confirmedByUserId: 'user-1' })
    )
    expect(updated.spec.telegram).toContainEqual(
      expect.objectContaining({ channelId: '777', confirmedByUserId: 'user-2' })
    )
    expect(updated.spec.telegram).toContainEqual({
      channelId: '777',
      chatType: 'private',
      userIds: ['777'],
    })
  })

  it('removes an already disconnected Telegram account record without mutating channel targets', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway, 'agent-a', ['777'])
    mockedQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'account-1',
            medium: 'telegram',
            providerUserId: '777',
            providerChannelId: '777',
            disabledAt: '2026-06-05T18:00:00.000Z',
          },
        ],
        rowCount: 1,
      } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)

    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({
        gateway: gateway as never,
        userId: 'user-1',
        accountId: 'account-1',
      })
    ).resolves.toBe(true)

    expect(String(mockedQuery.mock.calls[1]![0])).toContain('DELETE FROM')
    const channel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as {
      spec: { telegram: Array<{ channelId: string; chatType?: string; userIds: string[] }> }
    }
    expect(channel.spec.telegram[0]?.userIds).toEqual(['777'])
  })
})
