/**
 * The receiving channel in the Host's delivery key (PR07 X16; C6 S12, rows
 * R7, R80, R100; safety SF-8).
 *
 * Two CommunicationChannels on one Host can receive the same provider message
 * from one person: two bots in one Slack channel, one Teams chat or one
 * Telegram group. Before X16 the delivery key had no receiving channel, so the
 * second channel's delivery was suppressed as a duplicate of the first and
 * joined its run. The key now names `<namespace>/<name>` of
 * `providerIdentity.providerTarget` when both parts are non-empty strings, for
 * every medium; a message without them keeps the base key.
 *
 * Run count = deliveries `admit()` accepts on a queue wired to a real
 * TaskLifecycle (the same sink messageHandler and IncomingDelivery use).
 */
import { describe, expect, it } from 'vitest'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { IncomingMessage } from '../../server'
import type { ProviderIdentity } from '../../server/types'
import { MessageQueue } from '../messageQueue'

type Medium = ProviderIdentity['medium']

type MediumFixture = {
  medium: Medium
  channelId: string
  sender: string
  messageId: string
  providerWorkspaceId: string | null
}

// Synthetic ids in the shapes channel-reader forwards for each medium.
const MEDIA: MediumFixture[] = [
  {
    medium: 'slack',
    channelId: 'C0CHANNEL01',
    sender: 'U0PERSON001',
    messageId: '1764500000.000100',
    providerWorkspaceId: 'T0WORKSPACE1',
  },
  {
    medium: 'teams',
    channelId: '19:fixture-conversation@thread.tacv2',
    sender: '29:fixture-person-aad-id',
    messageId: '1764500000100',
    providerWorkspaceId: 'fixture-tenant-id',
  },
  {
    medium: 'telegram',
    channelId: '-1000000000001',
    sender: '100000001',
    messageId: '42',
    providerWorkspaceId: null,
  },
]

const LINKED_USER = 'linked-user-fixture-1'

type Target = NonNullable<ProviderIdentity['providerTarget']>

function target(name: string, namespace = 'channels'): Target {
  return {
    hostRef: 'test-host',
    communicationChannelNamespace: namespace,
    communicationChannelName: name,
  }
}

function delivery(
  fixture: MediumFixture,
  providerTarget: Record<string, unknown> | undefined,
  messageId = fixture.messageId
): IncomingMessage {
  return {
    content: 'what is the status?',
    channelType: fixture.medium,
    channelId: fixture.channelId,
    sender: fixture.sender,
    timestamp: new Date().toISOString(),
    messageId,
    hostRef: 'test-host',
    // Production external-channel messages are stamped before admission
    // (mcp-host/src/main.ts handleIncomingMessage), so the key takes the
    // linked-user branch.
    admittedLinkedUserId: LINKED_USER,
    providerIdentity: {
      medium: fixture.medium,
      providerUserId: fixture.sender,
      providerWorkspaceId: fixture.providerWorkspaceId,
      providerChannelId: fixture.channelId,
      providerEventId: `${fixture.medium}:fixture-event:${messageId}`,
      ...(providerTarget !== undefined ? { providerTarget: providerTarget as Target } : {}),
    },
  }
}

function baseKey(fixture: MediumFixture, messageId = fixture.messageId): string {
  return `${fixture.medium}:${fixture.channelId}:${fixture.sender}:${LINKED_USER}:${messageId}`
}

function wiredQueue() {
  const lifecycle = new TaskLifecycle()
  const queue = new MessageQueue()
  queue.setLifecycle(lifecycle)
  return { queue, lifecycle }
}

/** Admits each delivery as the Host route does; returns the run count. */
function runsFor(messages: IncomingMessage[]): { runs: number; outcomes: string[] } {
  const { queue } = wiredQueue()
  const outcomes = messages.map(message => {
    const outcome = queue.admit(queue.createTaskFromMessage(message))
    return outcome.admitted ? 'admitted' : outcome.reason
  })
  return { runs: outcomes.filter(o => o === 'admitted').length, outcomes }
}

describe.each(MEDIA)('Host delivery key with the receiving channel · $medium (S12)', fixture => {
  it('R100/R7: one person, one message, two receiving channels → two runs', () => {
    const toA = delivery(fixture, target('bot-a'))
    const toB = delivery(fixture, target('bot-b'))

    // Witness: each key names its own receiving channel.
    expect(MessageQueue.deliveryKeyOf(toA)).toBe(`channels/bot-a|${baseKey(fixture)}`)
    expect(MessageQueue.deliveryKeyOf(toB)).toBe(`channels/bot-b|${baseKey(fixture)}`)

    expect(runsFor([toA, toB])).toEqual({ runs: 2, outcomes: ['admitted', 'admitted'] })
  })

  it('the replay check before admission (hasAdmittedDelivery) answers per receiving channel', () => {
    const { queue } = wiredQueue()
    const toA = delivery(fixture, target('bot-a'))
    // Witness: A's delivery was admitted, so the index holds a live record.
    expect(queue.admit(queue.createTaskFromMessage(toA))).toEqual({ admitted: true })

    expect(queue.hasAdmittedDelivery(delivery(fixture, target('bot-a')))).toBe(true)
    expect(queue.hasAdmittedDelivery(delivery(fixture, target('bot-b')))).toBe(false)
  })

  it('the same channels in two namespaces → two runs', () => {
    const first = delivery(fixture, target('bot-a', 'team-one'))
    const second = delivery(fixture, target('bot-a', 'team-two'))
    expect(MessageQueue.deliveryKeyOf(first)).not.toBe(MessageQueue.deliveryKeyOf(second))
    expect(runsFor([first, second]).runs).toBe(2)
  })

  it('the same receiving channel twice → one run (the retry is suppressed)', () => {
    const first = delivery(fixture, target('bot-a'))
    const retry = delivery(fixture, target('bot-a'))
    expect(MessageQueue.deliveryKeyOf(retry)).toBe(MessageQueue.deliveryKeyOf(first))
    expect(runsFor([first, retry])).toEqual({
      runs: 1,
      outcomes: ['admitted', 'duplicate_delivery'],
    })
  })

  it.each<{ label: string; providerTarget: Record<string, unknown> | undefined }>([
    { label: 'no providerTarget', providerTarget: undefined },
    {
      label: 'no namespace',
      providerTarget: { hostRef: 'test-host', communicationChannelName: 'bot-a' },
    },
    {
      label: 'no name',
      providerTarget: { hostRef: 'test-host', communicationChannelNamespace: 'channels' },
    },
    { label: 'empty namespace', providerTarget: target('bot-a', '') },
    { label: 'blank name', providerTarget: target('  ') },
    {
      label: 'non-string name',
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 7,
      },
    },
  ])('R80: $label → the base key, as before the change', ({ providerTarget }) => {
    const message = delivery(fixture, providerTarget)
    expect(MessageQueue.deliveryKeyOf(message)).toBe(baseKey(fixture))
    expect(runsFor([message, delivery(fixture, providerTarget)]).runs).toBe(1)
  })
})

describe('Host delivery key · messages without a receiving channel (R80)', () => {
  it('a Control UI / rpc message keeps the base key', () => {
    const message: IncomingMessage = {
      content: 'hello',
      channelType: 'rpc',
      channelId: 'desktop',
      sender: 'user-1',
      timestamp: new Date().toISOString(),
      messageId: 'rpc-message-1',
      hostRef: 'test-host',
    }
    expect(MessageQueue.deliveryKeyOf(message)).toBe('rpc:desktop:user-1:rpc-message-1')
  })

  it('a cron task reads no receiving channel from its top-level providerTarget', () => {
    const { queue } = wiredQueue()
    const task = queue.createTaskFromCron('job-1', 'run the report', {
      channelType: 'slack',
      channelId: 'C0CHANNEL01',
      sender: 'U0PERSON001',
      providerTarget: target('bot-a'),
    })
    const message = task.sourceMessage
    if (!message) throw new Error('cron task without its origin message')
    // Witness: the cron message carries the target the key must not read.
    expect(message.providerTarget?.communicationChannelName).toBe('bot-a')
    expect(MessageQueue.deliveryKeyOf(message)).toBe(
      `slack:C0CHANNEL01:U0PERSON001:${message.messageId}`
    )
  })
})

describe('Host delivery key · Slack edit identity (S7, Host part)', () => {
  const slack = MEDIA[0]
  const editId = `${slack.messageId}:edited:1764500100.000200`

  it('R27: an edit (new messageId) runs although the original message already ran', () => {
    const original = delivery(slack, target('bot-a'))
    const edit = delivery(slack, target('bot-a'), editId)
    expect(MessageQueue.deliveryKeyOf(edit)).toBe(`channels/bot-a|${baseKey(slack, editId)}`)
    expect(runsFor([original, edit])).toEqual({ runs: 2, outcomes: ['admitted', 'admitted'] })
  })

  it('R33: a retry of the same edit makes no second run', () => {
    const edit = delivery(slack, target('bot-a'), editId)
    const retry = delivery(slack, target('bot-a'), editId)
    expect(runsFor([edit, retry])).toEqual({
      runs: 1,
      outcomes: ['admitted', 'duplicate_delivery'],
    })
  })
})
