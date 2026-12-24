import { beforeEach, describe, expect, it, vi } from 'vitest'
import { withTransaction } from '../src/db.js'
import { getTeamAgents, getUserAgents, listTeams } from '../src/services/directory/index.js'
import { confirmTelegramProviderEventChallenge } from '../src/services/workflowApprovalMediumTelegramProviderEventService.js'
import {
  addTelegramTargetAssociation,
  removeTelegramTargetAssociation,
} from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { listTelegramApprovalTargets } from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import { MockGateway } from './mockGateway.js'

const mockedQuery = vi.hoisted(() => vi.fn())

// The access check reads the member's exclusions on the pool: nobody is
// excluded here. Every other pool statement takes the next queued answer.
vi.mock('../src/db.js', () => ({
  pool: {
    query: (text: string, params?: unknown[]) =>
      /FROM external_channel_exclusions\s+WHERE user_id = \$1 AND reverted_at IS NULL/.test(text)
        ? Promise.resolve({ rows: [], rowCount: 0 })
        : mockedQuery(text, params),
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

// The two reads each confirm transaction makes after it locks the challenge.
const NO_EXCLUSIONS = { rows: [], rowCount: 0 }
const ACCOUNT_NOT_EXCLUDED = { rows: [{ excluded: false }], rowCount: 1 }

function telegramProviderTarget() {
  return {
    hostRef: 'agent-a',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'agent-a-telegram',
  }
}

async function seedTelegramChannel(gateway: MockGateway, name = 'agent-a-telegram') {
  return gateway.createResource(
    'communicationchannels',
    {
      metadata: { name },
      spec: {
        hostRef: 'agent-a',
        access: { users: ['user-1'], teams: [] },
        credentialsSecretRef: { name: `${name}-credentials` },
        telegram: [{ channelId: 'seed-chat', chatType: 'private', userIds: ['seed-user'] }],
      },
    },
    'channels'
  )
}

function seedFinalChallengeExpiredMocks(targetId: string) {
  const row = {
    id: 'challenge-1',
    userId: 'user-1',
    userEmail: 'user@example.com',
    targetId,
    isExpired: false,
    consumedAt: null,
  }
  mockedQuery.mockResolvedValueOnce({ rows: [row], rowCount: 1 } as never)
  const txQuery = vi.fn()
  mockedWithTransaction.mockImplementation(async work => work({ query: txQuery } as never))
  txQuery
    .mockResolvedValueOnce({ rows: [row], rowCount: 1 })
    .mockResolvedValueOnce(NO_EXCLUSIONS)
    .mockResolvedValueOnce(ACCOUNT_NOT_EXCLUDED)
    .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    .mockResolvedValueOnce({ rows: [{ ...row, isExpired: true }], rowCount: 1 })
}

function seedFinalChallengeConsumedMocks(targetId: string, verifiedAfterConsumption: boolean) {
  const row = {
    id: 'challenge-1',
    userId: 'user-1',
    userEmail: 'user@example.com',
    targetId,
    isExpired: false,
    consumedAt: null,
  }
  mockedQuery.mockResolvedValueOnce({ rows: [row], rowCount: 1 } as never).mockResolvedValueOnce({
    rows: verifiedAfterConsumption ? [{ id: 'account-1' }] : [],
    rowCount: verifiedAfterConsumption ? 1 : 0,
  } as never)
  const txQuery = vi.fn()
  mockedWithTransaction.mockImplementation(async work => work({ query: txQuery } as never))
  txQuery
    .mockResolvedValueOnce({ rows: [row], rowCount: 1 })
    .mockResolvedValueOnce(NO_EXCLUSIONS)
    .mockResolvedValueOnce(ACCOUNT_NOT_EXCLUDED)
    .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    .mockResolvedValueOnce({
      rows: [{ ...row, consumedAt: new Date().toISOString() }],
      rowCount: 1,
    })
}

function seedFinalIdentityAlreadyVerifiedBySameUserMocks(targetId: string) {
  const row = {
    id: 'challenge-1',
    userId: 'user-1',
    userEmail: 'user@example.com',
    targetId,
    isExpired: false,
    consumedAt: null,
  }
  mockedQuery.mockResolvedValueOnce({ rows: [row], rowCount: 1 } as never)
  const txQuery = vi.fn()
  mockedWithTransaction.mockImplementation(async work => work({ query: txQuery } as never))
  txQuery
    .mockResolvedValueOnce({ rows: [row], rowCount: 1 })
    .mockResolvedValueOnce(NO_EXCLUSIONS)
    .mockResolvedValueOnce(ACCOUNT_NOT_EXCLUDED)
    .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    .mockResolvedValueOnce({ rows: [row], rowCount: 1 })
    .mockResolvedValueOnce(NO_EXCLUSIONS)
    .mockResolvedValueOnce(ACCOUNT_NOT_EXCLUDED)
    .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    .mockResolvedValueOnce({ rows: [{ id: 'account-1', user_id: 'user-1' }], rowCount: 1 })
    .mockResolvedValueOnce({ rows: [], rowCount: 1 })
  return txQuery
}

describe('Telegram provider event association rollback', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedQuery.mockReset()
    mockedWithTransaction.mockReset()
    mockedGetUserAgents.mockResolvedValue({ userId: 'user-1', agentNames: ['agent-a'] })
    mockedGetTeamAgents.mockResolvedValue({ teamId: 'team-1', agentNames: [] })
    mockedListTeams.mockResolvedValue({ currentTeamId: '', items: [] })
  })

  it('rolls back only the selected target when final challenge consumption fails', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway)
    await seedTelegramChannel(gateway, 'agent-a-secondary')
    const secondary = (await gateway.getResource(
      'communicationchannels',
      'agent-a-secondary',
      'channels'
    )) as { spec: { telegram: Array<{ channelId: string; chatType: string; userIds: string[] }> } }
    secondary.spec.telegram.push({ channelId: '777', chatType: 'private', userIds: ['777'] })
    const targets = await listTelegramApprovalTargets({
      gateway: gateway as never,
      userId: 'user-1',
    })
    const selected = targets.items.find(target => target.channelName === 'agent-a-telegram')!
    seedFinalChallengeExpiredMocks(selected.id)

    await expect(
      confirmTelegramProviderEventChallenge({
        gateway: gateway as never,
        callerHostRefs: ['agent-a'],
        code: '123456',
        providerUserId: '777',
        providerChannelId: '777',
        providerChannelType: 'private',
        providerTarget: telegramProviderTarget(),
      })
    ).resolves.toEqual({ ok: false, error: 'challenge_expired' })

    const selectedChannel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as { spec: { telegram: Array<{ channelId: string; chatType: string; userIds: string[] }> } }
    expect(selectedChannel.spec.telegram).not.toContainEqual({
      channelId: '777',
      chatType: 'private',
      userIds: ['777'],
    })
    expect(secondary.spec.telegram).toContainEqual({
      channelId: '777',
      chatType: 'private',
      userIds: ['777'],
    })
  })

  it('rolls back the selected target when a consumed challenge did not verify this identity', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway)
    const [selected] = (
      await listTelegramApprovalTargets({ gateway: gateway as never, userId: 'user-1' })
    ).items
    seedFinalChallengeConsumedMocks(selected!.id, false)

    await expect(
      confirmTelegramProviderEventChallenge({
        gateway: gateway as never,
        callerHostRefs: ['agent-a'],
        code: '123456',
        providerUserId: '777',
        providerChannelId: '777',
        providerChannelType: 'private',
        providerTarget: telegramProviderTarget(),
      })
    ).resolves.toEqual({ ok: false, error: 'challenge_consumed' })

    const selectedChannel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as { spec: { telegram: Array<{ channelId: string; chatType: string; userIds: string[] }> } }
    expect(selectedChannel.spec.telegram).not.toContainEqual({
      channelId: '777',
      chatType: 'private',
      userIds: ['777'],
    })
  })

  it('keeps the selected target when a consumed challenge already verified this identity', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway)
    const [selected] = (
      await listTelegramApprovalTargets({ gateway: gateway as never, userId: 'user-1' })
    ).items
    seedFinalChallengeConsumedMocks(selected!.id, true)

    await expect(
      confirmTelegramProviderEventChallenge({
        gateway: gateway as never,
        callerHostRefs: ['agent-a'],
        code: '123456',
        providerUserId: '777',
        providerChannelId: '777',
        providerChannelType: 'private',
        providerTarget: telegramProviderTarget(),
      })
    ).resolves.toEqual({ ok: false, error: 'challenge_consumed' })

    const selectedChannel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as { spec: { telegram: Array<{ channelId: string; chatType: string; userIds: string[] }> } }
    expect(selectedChannel.spec.telegram).toContainEqual(
      expect.objectContaining({
        channelId: '777',
        chatType: 'private',
        confirmedByUserId: 'user-1',
      })
    )
  })

  it('keeps the selected target when the same user already owns the verified identity', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway)
    const [selected] = (
      await listTelegramApprovalTargets({ gateway: gateway as never, userId: 'user-1' })
    ).items
    const txQuery = seedFinalIdentityAlreadyVerifiedBySameUserMocks(selected!.id)

    await expect(
      confirmTelegramProviderEventChallenge({
        gateway: gateway as never,
        callerHostRefs: ['agent-a'],
        code: '123456',
        providerUserId: '777',
        providerChannelId: '777',
        providerChannelType: 'private',
        providerTarget: telegramProviderTarget(),
      })
    ).resolves.toEqual({
      ok: true,
      accountId: 'account-1',
      userEmail: 'user@example.com',
    })

    const selectedChannel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as { spec: { telegram: Array<{ channelId: string; chatType: string; userIds: string[] }> } }
    expect(selectedChannel.spec.telegram).toContainEqual(
      expect.objectContaining({
        channelId: '777',
        chatType: 'private',
        confirmedByUserId: 'user-1',
      })
    )
    expect(
      txQuery.mock.calls.some(call => String(call[0]).includes('SET consumed_at = NOW()'))
    ).toBe(true)
  })

  it('does not remove a pre-existing transport filter when association was already present', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway)
    const channel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as { spec: { telegram: Array<{ channelId: string; chatType: string; userIds: string[] }> } }
    channel.spec.telegram.push({ channelId: '777', chatType: 'private', userIds: ['777'] })
    const [selected] = (
      await listTelegramApprovalTargets({ gateway: gateway as never, userId: 'user-1' })
    ).items
    seedFinalChallengeExpiredMocks(selected!.id)

    await expect(
      confirmTelegramProviderEventChallenge({
        gateway: gateway as never,
        callerHostRefs: ['agent-a'],
        code: '123456',
        providerUserId: '777',
        providerChannelId: '777',
        providerChannelType: 'private',
        providerTarget: telegramProviderTarget(),
      })
    ).resolves.toEqual({ ok: false, error: 'challenge_expired' })

    expect(channel.spec.telegram).toContainEqual({
      channelId: '777',
      chatType: 'private',
      userIds: ['777'],
    })
  })

  it('rolls back a provider-id confirmed row when the member id is not available', async () => {
    const gateway = new MockGateway('channels')
    await seedTelegramChannel(gateway)
    const [selected] = (
      await listTelegramApprovalTargets({ gateway: gateway as never, userId: 'user-1' })
    ).items
    const channel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as {
      spec: {
        telegram: Array<{
          channelId: string
          chatType: string
          userIds?: string[]
          confirmedByUserId?: string
        }>
      }
    }
    channel.spec.telegram.push({
      channelId: '777',
      chatType: 'private',
      confirmedByUserId: '777',
    })

    await removeTelegramTargetAssociation(
      gateway as never,
      selected!,
      {
        providerUserId: '777',
        providerChannelId: '777',
        providerChannelType: 'private',
      },
      { changed: true, previousGroup: null }
    )

    const updatedChannel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as {
      spec: {
        telegram: Array<{
          channelId: string
          chatType: string
          userIds?: string[]
          confirmedByUserId?: string
        }>
      }
    }

    expect(updatedChannel.spec.telegram).not.toContainEqual(
      expect.objectContaining({
        channelId: '777',
        chatType: 'private',
        confirmedByUserId: '777',
      })
    )
  })

  it('reports no local mutation when a retry observes an association from another writer', async () => {
    const mutateResource = vi.fn(async (_plural, _name, mutate) => {
      const channel = (telegram: unknown[]) => ({
        metadata: { name: 'agent-a-telegram', namespace: 'channels' },
        spec: {
          hostRef: 'agent-a',
          access: { users: ['user-1'], teams: [] },
          credentialsSecretRef: { name: 'agent-a-credentials' },
          telegramSettings: { botHandle: '@agent_a_bot' },
          telegram,
        },
      })
      // Witness: the first attempt had a conversation to write.
      expect(await mutate(channel([]))).toMatchObject({
        spec: { telegram: [{ channelId: '777', confirmedByUserId: 'user-1' }] },
      })
      return mutate(
        channel([{ channelId: '777', chatType: 'private', confirmedByUserId: 'user-1' }])
      )
    })

    await expect(
      addTelegramTargetAssociation(
        { mutateResource } as never,
        {
          id: 'telegram:target',
          medium: 'telegram',
          agentName: 'agent-a',
          channelName: 'agent-a-telegram',
          channelNamespace: 'channels',
          botLabel: 'Agent Telegram bot',
          botUsername: null,
          botDeepLink: null,
          status: 'ready',
        },
        { userId: 'user-1', providerUserId: '777', providerChannelId: '777' }
      )
    ).resolves.toEqual({ changed: false })
  })
})
