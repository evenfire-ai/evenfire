/**
 * `senderName`, `readableContent`, `channelContext.messages[].authorName`,
 * `channelConversation` and the two `mentions` lists on POST /v1/runtime/messages: accepted only from channel-reader on a Slack
 * message with `providerIdentity`, with the names channel-reader builds, and
 * absent from the body of a channel-reader that does not send them.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  CHANNEL_CONTEXT_FRAMING_SENTENCE,
  renderChannelContextBlock,
} from '../../agent/channelContext'
import { handleMessageRoute } from '../routes'
import type { ChannelMention, IncomingMessage, MessageResponse, RuntimeCallerKind } from '../types'
import {
  SLACK_CONTEXT_HOST_REF,
  slackChannelContext,
  slackMessageBody,
} from './fixtures/channelContextBody'
import {
  RECORDED_NAMED_DELIVERY,
  namedSlackChannelContext,
  namedSlackMessageBody,
} from './fixtures/readableNamesBody'
import { makeHandlers } from './testHelpers'

const sharedNames = (
  JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '../../../../tests/contracts/slack-readable-names.json'),
      'utf8'
    )
  ) as { names: Array<{ case: string; name: string | null }> }
).names.filter((entry): entry is { case: string; name: string } => entry.name !== null)

function harness() {
  const messageHandler = vi.fn(
    async (_message: IncomingMessage): Promise<MessageResponse> => ({
      success: true,
      status: 'completed',
    })
  )
  const handlers = makeHandlers({ messageHandler })
  async function send(
    body: Record<string, unknown>,
    caller: RuntimeCallerKind = 'channel-reader'
  ): Promise<{ status: number; body: unknown }> {
    const req = {
      body,
      query: {},
      runtimeCaller: {
        caller,
        hostRef: SLACK_CONTEXT_HOST_REF,
        ...(caller === 'rpc-proxy'
          ? { userId: 'edge-user' }
          : { channelType: body.channelType, channelId: body.channelId, sender: body.sender }),
      },
    } as unknown as Request
    const writeHead = vi.fn().mockReturnThis()
    const end = vi.fn().mockReturnThis()
    const res = { writeHead, end, setHeader: vi.fn() } as unknown as Response
    await handleMessageRoute(req, res, handlers)
    expect(writeHead).toHaveBeenCalledTimes(1)
    const raw = end.mock.calls[0]?.[0]
    return {
      status: writeHead.mock.calls[0][0] as number,
      body: typeof raw === 'string' && raw.length > 0 ? JSON.parse(raw) : null,
    }
  }
  return { messageHandler, send }
}

const MENTION_KINDS = ['person', 'bot', 'self', 'channel', 'user_group', 'unknown'] as const

function mentionsOf(count: number): ChannelMention[] {
  return Array.from({ length: count }, (_unused, index) => {
    const kind = MENTION_KINDS[index % MENTION_KINDS.length]
    return { kind, text: `${kind === 'channel' ? '#' : '@'}name ${index}` }
  })
}

function withContextMentions(mentions: unknown): Record<string, unknown> {
  return namedSlackMessageBody({ channelContext: { ...slackChannelContext(), mentions } })
}

describe('POST /v1/runtime/messages: names built by channel-reader are accepted', () => {
  it('the named body reaches the task with every field unchanged', async () => {
    const { messageHandler, send } = harness()
    expect((await send(namedSlackMessageBody())).status).toBe(200)
    expect(messageHandler).toHaveBeenCalledTimes(1)
    const received = messageHandler.mock.calls[0][0]
    expect(received.sender).toBe(RECORDED_NAMED_DELIVERY.sender)
    expect(received.senderName).toBe(RECORDED_NAMED_DELIVERY.senderName)
    expect(received.content).toBe(RECORDED_NAMED_DELIVERY.content)
    expect(received.readableContent).toBe(RECORDED_NAMED_DELIVERY.readableContent)
    expect(received.mentions).toEqual(RECORDED_NAMED_DELIVERY.mentions)
    expect(received.channelConversation).toEqual({ kind: 'channel', name: 'deploys' })
    expect(received.channelContext).toEqual(namedSlackChannelContext())
    expect(received.channelContext?.mentions).toHaveLength(5)
  })

  it('both bodies are the ones channel-reader records on the wire', async () => {
    const producer = (await import(
      path.join(
        __dirname,
        '../../../../channel-reader/src/__tests__/fixtures/channelContextBody.ts'
      )
    )) as {
      RECORDED_NAMED_DELIVERY: unknown
      RECORDED_CHANNEL_CONTEXT: { messages: Array<Record<string, unknown>> }
    }
    expect(producer.RECORDED_NAMED_DELIVERY).toEqual(RECORDED_NAMED_DELIVERY)

    // The body without names is the producer's other recording, less the names.
    const { messages, ...context } = producer.RECORDED_CHANNEL_CONTEXT
    expect(messages.every(message => typeof message.authorName === 'string')).toBe(true)
    expect(slackChannelContext()).toEqual({
      ...context,
      messages: messages.map(({ authorName: _name, ...message }) => message),
    })
  })

  it('the shared table holds names', () => {
    expect(sharedNames.length).toBeGreaterThan(10)
  })

  it.each(sharedNames)('as senderName and authorName: $case', async ({ name }) => {
    const { messageHandler, send } = harness()
    const context = slackChannelContext()
    const result = await send(
      namedSlackMessageBody({
        senderName: name,
        channelContext: {
          ...context,
          messages: context.messages.map(message => ({ ...message, authorName: name })),
        },
      })
    )
    expect(result.status).toBe(200)
    expect(messageHandler).toHaveBeenCalledTimes(1)
    expect(messageHandler.mock.calls[0][0].senderName).toBe(name)
  })

  it.each([
    { kind: 'direct' },
    { kind: 'group_direct' },
    { kind: 'channel', name: '💻'.repeat(80) },
  ])('a conversation of kind $kind', async channelConversation => {
    const { messageHandler, send } = harness()
    expect((await send(plainBody({ channelConversation }))).status).toBe(200)
    expect(messageHandler.mock.calls[0][0].channelConversation).toEqual(channelConversation)
  })

  it('a name of 80 code points outside the basic plane is accepted', async () => {
    const { messageHandler, send } = harness()
    expect((await send(namedSlackMessageBody({ senderName: '💻'.repeat(80) }))).status).toBe(200)
    expect(messageHandler).toHaveBeenCalledTimes(1)
  })

  it('mentions of every kind, 50 in each list, and an empty list', async () => {
    const { messageHandler, send } = harness()
    const full = mentionsOf(50)
    expect(new Set(full.map(entry => entry.kind)).size).toBe(6)
    full[0].text = `@${'💻'.repeat(80)}`
    for (const mentions of [full, []]) {
      const body = withContextMentions(mentions)
      expect((await send({ ...body, mentions })).status).toBe(200)
      const received = messageHandler.mock.lastCall![0]
      expect(received.mentions).toEqual(mentions)
      expect(received.channelContext?.mentions).toEqual(mentions)
    }
    expect(messageHandler).toHaveBeenCalledTimes(2)
  })
})

function withAuthorName(authorName: unknown): Record<string, unknown> {
  const context = slackChannelContext()
  return namedSlackMessageBody({
    channelContext: {
      ...context,
      messages: context.messages.map((message, index) =>
        index === 1 ? { ...message, authorName } : message
      ),
    },
  })
}

const only =
  'senderName and readableContent are accepted only from channel-reader on a Slack message with providerIdentity'
const senderNameShape = 'senderName must have 1 to 80 characters'
const authorNameShape = 'channelContext message authorName must have 1 to 80 characters'
const readableShape = 'readableContent must be a non-blank string beside a non-blank content'
const onlyMentions =
  'mentions is accepted only from channel-reader on a Slack message with providerIdentity'
const mentionsShape = 'mentions must be at most 50 mentions of a known kind'

const onlyConversation =
  'channelConversation is accepted only from channel-reader on a Slack message with providerIdentity'
const conversationShape =
  'channelConversation must be a direct message, a group direct message or a channel with its name'

const brokenConversations: Array<[string, unknown]> = [
  ['that is null', null],
  ['that is a string', 'direct'],
  ['that is a list', [{ kind: 'direct' }]],
  ['without a kind', { name: 'general' }],
  ['of a kind outside the set', { kind: 'thread' }],
  ['of a channel without a name', { kind: 'channel' }],
  ['of a channel with an empty name', { kind: 'channel', name: '' }],
  ['of a channel with a numeric name', { kind: 'channel', name: 7 }],
  ['of a channel with a name of 81 code points', { kind: 'channel', name: '💻'.repeat(81) }],
  ['of a channel with another key', { kind: 'channel', name: 'general', id: 'C0PUBLIC001' }],
  ['of a direct message with a name', { kind: 'direct', name: 'Ana' }],
  ['of a group direct message with a name', { kind: 'group_direct', name: 'mpdm-ana--bo-1' }],
]

const brokenMentions: Array<[string, unknown]> = [
  ['that is null', null],
  ['that is not an array', { kind: 'person', text: '@Ana' }],
  ['of 51 entries', mentionsOf(51)],
  ['with an entry that is not an object', ['@Ana']],
  ['with a kind outside the set', [{ kind: 'evenfire_agent', text: '@Ana' }]],
  ['with a text that is not a string', [{ kind: 'person', text: 7 }]],
  ['with a text without a name', [{ kind: 'person', text: '@' }]],
  ['with a name of 81 code points', [{ kind: 'person', text: `@${'💻'.repeat(81)}` }]],
  // The entry before the broken one is good: every entry is checked.
  ['whose last entry is broken', [...mentionsOf(2), { kind: 'person', text: '' }]],
]

function plainBody(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...slackMessageBody(), ...overrides }
}

const refusals: Array<[string, Record<string, unknown>, RuntimeCallerKind, string]> = [
  [
    'senderName from rpc-proxy',
    plainBody({ channelType: 'rpc', providerIdentity: undefined, senderName: 'Ana' }),
    'rpc-proxy',
    'senderName and readableContent are not allowed on rpc channel',
  ],
  [
    'readableContent from rpc-proxy',
    plainBody({ channelType: 'rpc', providerIdentity: undefined, readableContent: 'hi' }),
    'rpc-proxy',
    'senderName and readableContent are not allowed on rpc channel',
  ],
  [
    'senderName from the approval reader',
    plainBody({ senderName: 'Ana' }),
    'workflow-approval-request-reader',
    only,
  ],
  [
    'readableContent from the approval reader',
    plainBody({ readableContent: 'hi' }),
    'workflow-approval-request-reader',
    only,
  ],
  [
    'senderName without providerIdentity',
    plainBody({ senderName: 'Ana', providerIdentity: undefined }),
    'channel-reader',
    only,
  ],
  [
    'readableContent without providerIdentity',
    plainBody({ readableContent: 'hi', providerIdentity: undefined }),
    'channel-reader',
    only,
  ],
  [
    'senderName on a Teams message',
    plainBody({
      senderName: 'Ana',
      channelType: 'teams',
      providerIdentity: { medium: 'teams', providerUserId: 'U0SENDER' },
    }),
    'channel-reader',
    only,
  ],
  ['a numeric senderName', plainBody({ senderName: 7 }), 'channel-reader', senderNameShape],
  ['a null senderName', plainBody({ senderName: null }), 'channel-reader', senderNameShape],
  ['an empty senderName', plainBody({ senderName: '' }), 'channel-reader', senderNameShape],
  [
    'a senderName of 81 code points',
    plainBody({ senderName: 'a'.repeat(81) }),
    'channel-reader',
    senderNameShape,
  ],
  [
    'a senderName of 81 code points outside the basic plane',
    plainBody({ senderName: '💻'.repeat(81) }),
    'channel-reader',
    senderNameShape,
  ],
  ['a numeric authorName', withAuthorName(7), 'channel-reader', authorNameShape],
  ['an empty authorName', withAuthorName(''), 'channel-reader', authorNameShape],
  [
    'an authorName of 81 code points',
    withAuthorName('a'.repeat(81)),
    'channel-reader',
    authorNameShape,
  ],
  [
    'a readableContent that is not a string',
    plainBody({ readableContent: ['hi'] }),
    'channel-reader',
    readableShape,
  ],
  [
    'a blank readableContent',
    plainBody({ readableContent: ' \n' }),
    'channel-reader',
    readableShape,
  ],
  [
    'readableContent beside a blank content',
    plainBody({ readableContent: 'hi', content: ' ' }),
    'channel-reader',
    readableShape,
  ],
  [
    'mentions from rpc-proxy',
    plainBody({ channelType: 'rpc', providerIdentity: undefined, mentions: mentionsOf(1) }),
    'rpc-proxy',
    'mentions is not allowed on rpc channel',
  ],
  [
    'mentions from the approval reader',
    plainBody({ mentions: mentionsOf(1) }),
    'workflow-approval-request-reader',
    onlyMentions,
  ],
  [
    'mentions without providerIdentity',
    plainBody({ mentions: mentionsOf(1), providerIdentity: undefined }),
    'channel-reader',
    onlyMentions,
  ],
  [
    'mentions on a Teams message',
    plainBody({
      mentions: mentionsOf(1),
      channelType: 'teams',
      providerIdentity: { medium: 'teams', providerUserId: 'U0SENDER' },
    }),
    'channel-reader',
    onlyMentions,
  ],
  [
    'channelConversation from rpc-proxy',
    plainBody({
      channelType: 'rpc',
      providerIdentity: undefined,
      channelConversation: { kind: 'direct' },
    }),
    'rpc-proxy',
    'channelConversation is not allowed on rpc channel',
  ],
  [
    'channelConversation from the approval reader',
    plainBody({ channelConversation: { kind: 'direct' } }),
    'workflow-approval-request-reader',
    onlyConversation,
  ],
  [
    'channelConversation without providerIdentity',
    plainBody({ channelConversation: { kind: 'direct' }, providerIdentity: undefined }),
    'channel-reader',
    onlyConversation,
  ],
  [
    'channelConversation on a Teams message',
    plainBody({
      channelConversation: { kind: 'direct' },
      channelType: 'teams',
      providerIdentity: { medium: 'teams', providerUserId: 'U0SENDER' },
    }),
    'channel-reader',
    onlyConversation,
  ],
  ...brokenConversations.map(([defect, channelConversation]): (typeof refusals)[number] => [
    `a channelConversation ${defect}`,
    plainBody({ channelConversation }),
    'channel-reader',
    conversationShape,
  ]),
  ...brokenMentions.flatMap(([defect, mentions]): typeof refusals => [
    [`a mentions list ${defect}`, plainBody({ mentions }), 'channel-reader', mentionsShape],
    [
      `a channelContext.mentions list ${defect}`,
      withContextMentions(mentions),
      'channel-reader',
      `channelContext.${mentionsShape}`,
    ],
  ]),
]

describe('POST /v1/runtime/messages: refusals', () => {
  it.each(refusals)(
    '%s is refused with 400 and creates no task',
    async (_name, body, caller, reason) => {
      const { messageHandler, send } = harness()
      expect(await send(body, caller)).toEqual({ status: 400, body: { error: reason } })
      expect(messageHandler).not.toHaveBeenCalled()
      // The same handler runs for the accepted body.
      expect((await send(namedSlackMessageBody())).status).toBe(200)
      expect(messageHandler).toHaveBeenCalledTimes(1)
    }
  )
})

describe('POST /v1/runtime/messages: old producer body', () => {
  it.each(['channel-reader', 'workflow-approval-request-reader'] as const)(
    'a body without the new fields from %s runs as before',
    async caller => {
      const { messageHandler, send } = harness()
      expect((await send(slackMessageBody(), caller)).status).toBe(200)
      expect(messageHandler).toHaveBeenCalledTimes(1)
      const received = messageHandler.mock.calls[0][0]
      expect(received).not.toHaveProperty('senderName')
      expect(received).not.toHaveProperty('readableContent')
      expect(received).not.toHaveProperty('mentions')
      expect(received).not.toHaveProperty('channelConversation')
    }
  )

  it('its context renders the base lines, with the ids', async () => {
    const { messageHandler, send } = harness()
    const body = slackMessageBody({ channelContext: slackChannelContext() })
    expect((await send(body)).status).toBe(200)
    const block = renderChannelContextBlock(
      messageHandler.mock.calls[0][0].channelContext!,
      1_000_000,
      []
    )
    expect(block).toContain(CHANNEL_CONTEXT_FRAMING_SENTENCE)
    expect(block).toContain('[1765000010.000300] external_bot U0EXTBOT001: "Build 42 passed."')
  })
})
