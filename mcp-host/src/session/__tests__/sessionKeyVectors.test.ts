/**
 * The session grouping of resolveCanonicalSessionKey against the pairs in
 * tests/contracts/mcp-host-session-key-vectors.json. channel-reader groups the
 * same pairs with mcpHostSessionOf (channel-reader/src/main.ts) to retire the
 * pending approvals of a session, and its test reads the same file.
 *
 * Each vector gives the Message fields channel-reader sends, with the
 * CommunicationChannel target as `providerTarget` (the message's
 * providerIdentity.providerTarget). This test mirrors MessageHandler's
 * message-to-key mapping instead of driving MessageHandler: both key sites in
 * mcp-host/src/messageHandler.ts call resolveCanonicalSessionKey with the
 * message. Only the grouping is compared, never the key strings.
 *
 * The second block (T45, X25) pins the key strings of the per-CommunicationChannel
 * session channel id, mcp-host only.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolveTaskSessionKey } from '../../agent/taskExecutor'
import type { Task } from '../../queue/types'
import { type SessionProviderTarget, parseSessionKey, resolveCanonicalSessionKey } from '../types'

type SessionFields = {
  sender: string
  channelType: string
  channelId: string
  threadId?: string
  providerTarget?: SessionProviderTarget
}

type SessionKeyVectors = {
  pairs: Array<{
    label: string
    a: SessionFields
    b: SessionFields
    sameSession: boolean
    contractOnly?: string
  }>
}

const SESSION_KEY_VECTORS = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../../tests/contracts/mcp-host-session-key-vectors.json'),
    'utf8'
  )
) as SessionKeyVectors

/** The session key MessageHandler builds for a message with these fields. */
function sessionKeyOf(msg: SessionFields): string {
  return resolveCanonicalSessionKey({
    sender: msg.sender,
    channelType: msg.channelType,
    channelId: msg.channelId,
    threadId: msg.threadId,
    ...(msg.providerTarget ? { providerIdentity: { providerTarget: msg.providerTarget } } : {}),
  })
}

describe('resolveCanonicalSessionKey groups the shared vectors as they say', () => {
  it('has the pairs to check', () => {
    expect(SESSION_KEY_VECTORS.pairs.length).toBeGreaterThanOrEqual(9)
    expect(SESSION_KEY_VECTORS.pairs.some(pair => pair.sameSession)).toBe(true)
    expect(SESSION_KEY_VECTORS.pairs.some(pair => !pair.sameSession)).toBe(true)
    // X25: the CommunicationChannel pairs are present.
    expect(SESSION_KEY_VECTORS.pairs.filter(pair => pair.a.providerTarget).length).toBe(3)
  })

  it.each(SESSION_KEY_VECTORS.pairs.map(pair => [pair.label, pair] as const))(
    '%s',
    (_label, pair) => {
      expect(sessionKeyOf(pair.a) === sessionKeyOf(pair.b)).toBe(pair.sameSession)
    }
  )

  it('puts the two sides of a pair through two CommunicationChannels in two sessions only because of the target', () => {
    const twoChannelPairs = SESSION_KEY_VECTORS.pairs.filter(
      pair =>
        pair.a.providerTarget &&
        pair.b.providerTarget &&
        pair.a.providerTarget.communicationChannelName !==
          pair.b.providerTarget.communicationChannelName
    )
    expect(twoChannelPairs.length).toBeGreaterThan(0)
    for (const pair of twoChannelPairs) {
      expect(pair.sameSession).toBe(false)
      expect(new Set([sessionKeyOf(pair.a), sessionKeyOf(pair.b)]).size).toBe(2)
      // The same two messages without a target share one session.
      const { providerTarget: _targetA, ...withoutTargetA } = pair.a
      const { providerTarget: _targetB, ...withoutTargetB } = pair.b
      expect(new Set([sessionKeyOf(withoutTargetA), sessionKeyOf(withoutTargetB)]).size).toBe(1)
    }
  })
})

const CC_A = {
  hostRef: 'ns/host-a',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'cc-a',
}
const CC_B = { ...CC_A, communicationChannelName: 'cc-b' }

function viaCc(
  fields: { sender: string; channelType: string; channelId: string; threadId?: string },
  providerTarget: SessionProviderTarget | null | undefined
): string {
  return resolveCanonicalSessionKey({ ...fields, providerIdentity: { providerTarget } })
}

describe('T45 (X25): per-CommunicationChannel session keys', () => {
  it.each([
    [
      'slack, no thread, CC A',
      viaCc({ sender: 'U1', channelType: 'slack', channelId: 'C1' }, CC_A),
      'U1:slack:C1|cc=channels/cc-a:default',
      { userId: 'U1', channelType: 'slack', channelId: 'C1|cc=channels/cc-a', threadId: undefined },
    ],
    [
      'slack, thread set, CC A',
      viaCc({ sender: 'U1', channelType: 'slack', channelId: 'C1', threadId: '1700.1' }, CC_A),
      'U1:slack:C1|cc=channels/cc-a:1700.1',
      { userId: 'U1', channelType: 'slack', channelId: 'C1|cc=channels/cc-a', threadId: '1700.1' },
    ],
    [
      'slack, no thread, CC B',
      viaCc({ sender: 'U1', channelType: 'slack', channelId: 'C1' }, CC_B),
      'U1:slack:C1|cc=channels/cc-b:default',
      { userId: 'U1', channelType: 'slack', channelId: 'C1|cc=channels/cc-b', threadId: undefined },
    ],
    [
      'telegram, thread set, CC A',
      viaCc(
        { sender: '123456', channelType: 'telegram', channelId: '-1009001', threadId: '4242' },
        CC_A
      ),
      '123456:telegram:-1009001|cc=channels/cc-a:4242',
      {
        userId: '123456',
        channelType: 'telegram',
        channelId: '-1009001|cc=channels/cc-a',
        threadId: '4242',
      },
    ],
    [
      'teams, 29: sender, messageid stripped before the suffix, CC A',
      viaCc(
        {
          sender: '29:aad-1',
          channelType: 'teams',
          channelId: '19:room@thread.tacv2;messageid=111',
        },
        CC_A
      ),
      '29:aad-1:teams:19:room@thread.tacv2|cc=channels/cc-a:default',
      {
        userId: '29:aad-1',
        channelType: 'teams',
        channelId: '19:room@thread.tacv2|cc=channels/cc-a',
        threadId: undefined,
      },
    ],
    [
      'teams, thread set, CC B',
      viaCc(
        {
          sender: '29:aad-1',
          channelType: 'teams',
          channelId: '19:room@thread.tacv2;messageid=111',
          threadId: '170001',
        },
        CC_B
      ),
      '29:aad-1:teams:19:room@thread.tacv2|cc=channels/cc-b:170001',
      {
        userId: '29:aad-1',
        channelType: 'teams',
        channelId: '19:room@thread.tacv2|cc=channels/cc-b',
        threadId: '170001',
      },
    ],
  ])('%s', (_label, key, expectedKey, parsed) => {
    expect(key).toBe(expectedKey)
    expect(parseSessionKey(key)).toEqual(parsed)
  })

  it('two CCs of one conversation give two keys; two message ids of one Teams room and CC give one', () => {
    const slack = { sender: 'U1', channelType: 'slack', channelId: 'C1' }
    expect(new Set([viaCc(slack, CC_A), viaCc(slack, CC_B)]).size).toBe(2)
    expect(new Set([viaCc(slack, CC_A), viaCc(slack, CC_A)]).size).toBe(1)
    const teams = (messageId: string) => ({
      sender: '29:aad-1',
      channelType: 'teams',
      channelId: `19:room@thread.tacv2;messageid=${messageId}`,
    })
    expect(new Set([viaCc(teams('111'), CC_A), viaCc(teams('222'), CC_A)]).size).toBe(1)
    expect(new Set([viaCc(teams('111'), CC_A), viaCc(teams('222'), CC_B)]).size).toBe(2)
  })

  it.each([
    [
      'providerIdentity absent',
      resolveCanonicalSessionKey({
        sender: '123456',
        channelType: 'telegram',
        channelId: '-1009001',
      }),
      '123456:telegram:-1009001:default',
    ],
    [
      'providerTarget null',
      viaCc({ sender: '123456', channelType: 'telegram', channelId: '-1009001' }, null),
      '123456:telegram:-1009001:default',
    ],
    [
      'empty hostRef',
      viaCc(
        { sender: '123456', channelType: 'telegram', channelId: '-1009001' },
        { ...CC_A, hostRef: '' }
      ),
      '123456:telegram:-1009001:default',
    ],
    [
      'empty namespace',
      viaCc(
        { sender: 'U1', channelType: 'slack', channelId: 'C1' },
        { ...CC_A, communicationChannelNamespace: '' }
      ),
      'U1:slack:C1:default',
    ],
    [
      'empty name',
      viaCc(
        { sender: '29:aad-1', channelType: 'teams', channelId: '19:room@thread.tacv2;messageid=9' },
        { ...CC_A, communicationChannelName: '' }
      ),
      '29:aad-1:teams:19:room@thread.tacv2:default',
    ],
    [
      'email with a complete target',
      viaCc({ sender: 'alice@example.com', channelType: 'email', channelId: 'inbox-1' }, CC_A),
      'alice@example.com:email:inbox-1:default',
    ],
    [
      'rpc with a complete target',
      viaCc({ sender: 'u1', channelType: 'rpc', channelId: 'agent-1', threadId: 'chat-1' }, CC_A),
      'u1:rpc:agent-1:chat-1',
    ],
  ])('R142: %s keeps the base key', (_label, key, expectedKey) => {
    expect(key).toBe(expectedKey)
    expect(key).not.toContain('|cc=')
  })

  it('owner decision 2026-12-05: a channel message with a top-level providerTarget and no providerIdentity keeps the base key', () => {
    const message = {
      content: 'hi',
      channelType: 'slack',
      channelId: 'C1',
      sender: 'U1',
      timestamp: '2026-12-05T10:00:00.000Z',
      messageId: 'm-top-level-target',
      hostRef: 'ns/host-a',
      providerTarget: CC_A,
    }
    // Witness: the same message through providerIdentity gets the per-CC key.
    expect(viaCc(message, CC_A)).toBe('U1:slack:C1|cc=channels/cc-a:default')
    expect(resolveCanonicalSessionKey(message)).toBe('U1:slack:C1:default')
    const task = {
      id: 't-top-level-target',
      source: 'channel',
      sourceMessage: message,
      priority: 'normal',
      status: 'pending',
      conversationHistory: [],
      createdAt: new Date('2026-12-05T10:00:00.000Z'),
    } as Task
    expect(resolveTaskSessionKey(task)).toBe('U1:slack:C1:default')
  })
})
