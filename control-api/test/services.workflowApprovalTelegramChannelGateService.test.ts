import { describe, expect, it, vi } from 'vitest'
import { K8sNotFoundError } from '../src/services/resourceService.js'
import { verifyTelegramOperationalChannelBinding } from '../src/services/workflowApprovalTelegramChannelGateService.js'
import { MockGateway } from './mockGateway.js'

const TARGET = {
  hostRef: 'agent-a',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'agent-a-telegram',
  providerBotUsername: 'clerum_test_bot',
}

async function gatewayWithTelegramChannel() {
  const gateway = new MockGateway('channels')
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: {
        name: 'agent-a-telegram',
      },
      spec: {
        hostRef: 'agent-a',
        telegramSettings: { botHandle: '@clerum_test_bot' },
        telegram: [
          { channelId: 'private-4242', chatType: 'private' },
          { channelId: 'group-1', chatType: 'group' },
          { channelId: 'supergroup-1', chatType: 'supergroup' },
        ],
      },
    },
    'channels'
  )
  return gateway
}

async function gatewayWithConfirmedTelegramChannel() {
  const gateway = new MockGateway('channels')
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: {
        name: 'agent-a-telegram',
      },
      spec: {
        hostRef: 'agent-a',
        telegramSettings: { botHandle: '@clerum_test_bot' },
        telegram: [
          {
            channelId: 'group-1',
            chatType: 'group',
            confirmedByUserId: 'user-1',
          },
        ],
      },
    },
    'channels'
  )
  return gateway
}

describe('workflowApprovalTelegramChannelGateService', () => {
  it('allows a verified actor to use a configured group even when userIds is absent', async () => {
    const gateway = await gatewayWithTelegramChannel()

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget: TARGET,
      })
    ).resolves.toEqual({ ok: true })
  })

  it('allows configured private operational chats with explicit private chatType', async () => {
    const gateway = await gatewayWithTelegramChannel()

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'private-4242',
        providerChannelType: 'private',
        providerTarget: TARGET,
      })
    ).resolves.toEqual({ ok: true })
  })

  it('allows configured supergroup operational chats with explicit supergroup chatType', async () => {
    const gateway = await gatewayWithTelegramChannel()

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'supergroup-1',
        providerChannelType: 'supergroup',
        providerTarget: TARGET,
      })
    ).resolves.toEqual({ ok: true })
  })

  it('fails closed for wrong group and wrong CommunicationChannel binding', async () => {
    const gateway = await gatewayWithTelegramChannel()

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-2',
        providerChannelType: 'group',
        providerTarget: TARGET,
      })
    ).resolves.toEqual({ ok: false, error: 'communication_channel_not_allowed' })

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget: { ...TARGET, hostRef: 'agent-b' },
      })
    ).resolves.toEqual({ ok: false, error: 'communication_channel_binding_mismatch' })

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget: { ...TARGET, communicationChannelName: 'other-telegram' },
      })
    ).resolves.toEqual({ ok: false, error: 'communication_channel_not_found' })
  })

  it('a CommunicationChannel read error propagates; a missing channel is still refused', async () => {
    const gateway = await gatewayWithTelegramChannel()
    const call = (providerTarget: typeof TARGET) =>
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget,
      })

    await expect(call(TARGET)).resolves.toEqual({ ok: true })

    gateway.failGetResource(
      'communicationchannels',
      Object.assign(new Error('apiserver unavailable'), { statusCode: 503 })
    )
    await expect(call(TARGET)).rejects.toMatchObject({ statusCode: 503 })

    await expect(call({ ...TARGET, communicationChannelName: 'other-telegram' })).resolves.toEqual({
      ok: false,
      error: 'communication_channel_not_found',
    })
  })

  it('fails closed for unsupported Telegram channel chat type and bot target mismatch', async () => {
    const gateway = await gatewayWithTelegramChannel()

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'channel',
        providerTarget: TARGET,
      })
    ).resolves.toEqual({ ok: false, error: 'unsupported_chat_type' })

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget: { ...TARGET, providerBotUsername: 'other_bot' },
      })
    ).resolves.toEqual({ ok: false, error: 'communication_channel_binding_mismatch' })
  })

  it('requires the current channel conversation to match the verified account user', async () => {
    const gateway = await gatewayWithConfirmedTelegramChannel()

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget: TARGET,
        accountUserId: 'user-1',
        providerUserId: 'telegram-user-1',
      })
    ).resolves.toEqual({ ok: true })

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget: TARGET,
        accountUserId: 'user-2',
        providerUserId: 'telegram-user-2',
      })
    ).resolves.toEqual({ ok: false, error: 'communication_channel_not_allowed' })
  })

  it('does not use Telegram userIds as approval verification', async () => {
    const gateway = await gatewayWithTelegramChannel()
    const channel = (await gateway.getResource(
      'communicationchannels',
      'agent-a-telegram',
      'channels'
    )) as {
      spec: { telegram: Array<{ channelId: string; chatType: string; userIds?: string[] }> }
    }
    channel.spec.telegram.push({
      channelId: 'transport-group',
      chatType: 'group',
      userIds: ['telegram-user-1'],
    })

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'transport-group',
        providerChannelType: 'group',
        providerTarget: TARGET,
        accountUserId: 'user-1',
        providerUserId: 'telegram-user-1',
      })
    ).resolves.toEqual({ ok: false, error: 'communication_channel_not_allowed' })

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'transport-group',
        providerChannelType: 'group',
        providerTarget: TARGET,
        accountUserId: 'user-1',
        providerUserId: 'telegram-user-1',
        requireAccountMatch: false,
      })
    ).resolves.toEqual({ ok: true })
  })

  it('can allow operational group chat while keeping approval binding per verifier', async () => {
    const gateway = await gatewayWithConfirmedTelegramChannel()

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget: TARGET,
        accountUserId: 'user-2',
        providerUserId: 'telegram-user-2',
        requireAccountMatch: false,
      })
    ).resolves.toEqual({ ok: true })

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget: TARGET,
        accountUserId: 'user-2',
        providerUserId: 'telegram-user-2',
      })
    ).resolves.toEqual({ ok: false, error: 'communication_channel_not_allowed' })
  })

  it('can verify the current channel by communicationChannelRef for alias-only events', async () => {
    const gateway = await gatewayWithConfirmedTelegramChannel()

    await expect(
      verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        communicationChannelRef: 'channels/agent-a-telegram',
        accountUserId: 'user-1',
        providerUserId: 'telegram-user-1',
      })
    ).resolves.toEqual({ ok: true })
  })

  it('only a missing channel is not found', async () => {
    const notFound = new K8sNotFoundError('communicationchannels/agent-a-telegram not found')
    const unavailable = Object.assign(new Error('HTTP-Code: 503 Message: service unavailable'), {
      code: 503,
    })
    const plain = new Error('Namespace not allowed: channels')
    const forbidden = Object.assign(new Error('HTTP-Code: 403 Message: forbidden'), {
      statusCode: 403,
    })
    const cases = [
      { name: 'K8sNotFoundError', error: notFound, expected: 'not_found' },
      { name: '503-shaped', error: unavailable, expected: 'rejects' },
      { name: 'plain Error', error: plain, expected: 'rejects' },
      { name: '403-shaped', error: forbidden, expected: 'rejects' },
    ] as const
    let ran = 0
    for (const testCase of cases) {
      const gateway = await gatewayWithTelegramChannel()
      const read = vi.spyOn(gateway, 'getResource')
      gateway.failGetResource('communicationchannels', testCase.error)

      const result = verifyTelegramOperationalChannelBinding({
        gateway: gateway as never,
        providerChannelId: 'group-1',
        providerChannelType: 'group',
        providerTarget: TARGET,
      })

      if (testCase.expected === 'not_found') {
        await expect(result, testCase.name).resolves.toEqual({
          ok: false,
          error: 'communication_channel_not_found',
        })
      } else {
        await expect(result, testCase.name).rejects.toBe(testCase.error)
      }
      expect(read, testCase.name).toHaveBeenCalledTimes(1)
      expect(read, testCase.name).toHaveBeenCalledWith(
        'communicationchannels',
        'agent-a-telegram',
        'channels'
      )
      ran += 1
    }
    expect(ran).toBe(cases.length)
  })
})
