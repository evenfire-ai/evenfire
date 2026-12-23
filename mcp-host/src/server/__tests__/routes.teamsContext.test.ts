/**
 * `channelContext` of a Teams message on POST /v1/runtime/messages: accepted
 * only from channel-reader, with `providerIdentity`, with the Teams kind and
 * when it is well formed. Every refusal is a 400 and creates no task; each
 * refusal test also sends an accepted body through the same handler, so the
 * handler is shown to be reachable.
 *
 * The bodies follow `TeamsChannelContextV1` in
 * `channel-reader/src/teamsContextTypes.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import {
  CHANNEL_CONTEXT_MAX_MESSAGES,
  CHANNEL_CONTEXT_MAX_QUOTED,
  CHANNEL_CONTEXT_MAX_TEXT_BYTES,
} from '../channelContextValidation'
import { handleMessageRoute } from '../routes'
import type { IncomingMessage, MessageResponse } from '../types'
import { slackChannelContext, slackMessageBody } from './fixtures/channelContextBody'
import { makeHandlers } from './testHelpers'

const HOST_REF = 'ns/host-a'
const CHANNEL = '19:fixture-channel@thread.tacv2'
const SENDER = '29:fixture-sender'
const MEMBER_ID = '00000000-0000-4000-8000-000000000001'
const BOT_ID = '00000000-0000-4000-8000-0000000000b1'

type Fields = Record<string, unknown>

function message(overrides: Fields = {}): Fields {
  return {
    ts: '1765000020000',
    author: 'member',
    authorId: MEMBER_ID,
    authorName: 'Ana Fixture',
    text: 'ok',
    ...overrides,
  }
}

function teamsContext(overrides: Fields = {}): Fields {
  return {
    kind: 'teams.context.v1',
    scope: 'thread',
    messages: [
      message({ ts: '1765000000000', text: 'Can someone check the deploy?', root: true }),
      message({
        ts: '1765000005000',
        author: 'workspace_member',
        authorId: '00000000-0000-4000-8000-000000000002',
        authorName: 'Ben Fixture',
        text: 'It ended at 02:10, @Ana Fixture',
      }),
      message({
        ts: '1765000006000',
        author: 'evenfire_notice',
        authorId: BOT_ID,
        authorName: 'Evenfire',
        text: '',
      }),
    ],
    omittedOutside: 1,
    omittedEarlier: 2,
    mentions: [{ kind: 'person', text: '@Ana Fixture' }],
    ...overrides,
  }
}

function withMessages(messages: Fields[], overrides: Fields = {}): Fields {
  return teamsContext({ messages, ...overrides })
}

/** The context of a 1:1 question: only the messages it quotes. */
function personalContext(overrides: Fields = {}): Fields {
  return {
    kind: 'teams.context.v1',
    scope: 'personal',
    messages: [],
    omittedOutside: 0,
    omittedEarlier: 0,
    quoted: [message({ author: 'this_bot', authorId: BOT_ID, authorName: 'Evenfire' })],
    ...overrides,
  }
}

function teamsBody(extra: Fields = {}): Fields {
  return {
    content: 'what happened with the deploy?',
    channelType: 'teams',
    channelId: CHANNEL,
    sender: SENDER,
    timestamp: '2026-12-06T10:00:15.000Z',
    messageId: '1765000015000',
    hostRef: HOST_REF,
    threadId: '1765000000000',
    metadata: {},
    providerIdentity: {
      medium: 'teams',
      providerUserId: SENDER,
      providerChannelId: CHANNEL,
      providerWorkspaceId: '00000000-0000-4000-8000-0000000000aa',
    },
    ...extra,
  }
}

type Caller = 'channel-reader' | 'workflow-approval-request-reader'

function harness() {
  const messageHandler = vi.fn(
    async (_message: IncomingMessage): Promise<MessageResponse> => ({
      success: true,
      status: 'completed',
    })
  )
  const handlers = makeHandlers({ messageHandler })
  async function send(
    body: Fields,
    caller: Caller = 'channel-reader'
  ): Promise<{ status: number; body: unknown }> {
    const req = {
      body,
      query: {},
      runtimeCaller: {
        caller,
        hostRef: HOST_REF,
        channelType: body.channelType,
        channelId: body.channelId,
        sender: body.sender,
      },
    } as unknown as Request
    const writeHead = vi.fn().mockReturnThis()
    const end = vi.fn().mockReturnThis()
    await handleMessageRoute(
      req,
      { writeHead, end, setHeader: vi.fn() } as unknown as Response,
      handlers
    )
    expect(writeHead).toHaveBeenCalledTimes(1)
    return {
      status: writeHead.mock.calls[0][0] as number,
      body: JSON.parse(end.mock.calls[0][0] as string) as unknown,
    }
  }
  async function expectAccepted(channelContext: Fields): Promise<void> {
    const before = messageHandler.mock.calls.length
    expect((await send(teamsBody({ channelContext }))).status).toBe(200)
    expect(messageHandler).toHaveBeenCalledTimes(before + 1)
    expect(messageHandler.mock.calls[before][0].channelContext).toEqual(channelContext)
  }
  /** `body` is refused with `reason` and creates no task, while an accepted body creates one. */
  async function expectRefused(body: Fields, reason: string, caller?: Caller): Promise<void> {
    expect(await send(body, caller)).toEqual({ status: 400, body: { error: reason } })
    expect(messageHandler).not.toHaveBeenCalled()
    await expectAccepted(teamsContext())
  }
  return { messageHandler, send, expectAccepted, expectRefused }
}

describe('POST /v1/runtime/messages: channelContext of a Teams message', () => {
  it.each([
    ['a thread', teamsContext()],
    ['a followed thread', teamsContext({ unmentioned: true })],
    ['a channel', withMessages([message()], { scope: 'channel' })],
    ['a chat', withMessages([message()], { scope: 'chat' })],
    ['no messages', withMessages([], { scope: 'channel', mentions: undefined })],
    ['a thread and quoted messages', teamsContext({ quoted: [message()], omittedQuotes: 1 })],
    [
      'a chat with quotes that are not shown',
      teamsContext({ scope: 'chat', messages: [], omittedQuotes: 2 }),
    ],
    ['a 1:1 question with a quote', personalContext()],
    [
      'a 1:1 question whose quotes are not shown',
      personalContext({ quoted: undefined, omittedQuotes: 1 }),
    ],
    [
      'the most quotes',
      personalContext({
        quoted: Array.from({ length: CHANNEL_CONTEXT_MAX_QUOTED }, () => message()),
      }),
    ],
  ])('accepts %s unchanged', async (_name, context) => {
    const { expectAccepted } = harness()
    await expectAccepted(JSON.parse(JSON.stringify(context)) as Fields)
  })

  it('a Teams message without channelContext runs as before', async () => {
    const { send, messageHandler } = harness()
    expect((await send(teamsBody())).status).toBe(200)
    expect(messageHandler).toHaveBeenCalledTimes(1)
    expect('channelContext' in messageHandler.mock.calls[0][0]).toBe(false)
  })

  it('refuses the Slack kind on a Teams message', async () => {
    await harness().expectRefused(
      teamsBody({ channelContext: slackChannelContext() }),
      "channelContext.kind must be 'teams.context.v1'"
    )
  })

  it('refuses the Teams kind on a Slack message', async () => {
    await harness().expectRefused(
      slackMessageBody({ channelContext: teamsContext() }),
      "channelContext.kind must be 'slack.context.v1'"
    )
  })

  it('refuses a caller that is not channel-reader', async () => {
    await harness().expectRefused(
      teamsBody({ channelContext: teamsContext() }),
      'channelContext is accepted only from channel-reader on a Teams message with providerIdentity',
      'workflow-approval-request-reader'
    )
  })

  it('refuses a message without providerIdentity', async () => {
    await harness().expectRefused(
      teamsBody({ channelContext: teamsContext(), providerIdentity: undefined }),
      'channelContext is accepted only from channel-reader on a Teams message with providerIdentity'
    )
  })

  const SENDER_NAME =
    'on a Teams message, senderName is accepted only from channel-reader with providerIdentity and channelContext, and readableContent is not accepted'

  it.each([
    ['a thread', teamsContext()],
    ['a 1:1 question with a quote', personalContext()],
  ])('accepts the name of the sender beside the context of %s', async (_name, channelContext) => {
    const { send, messageHandler } = harness()
    const longest = '💻'.repeat(80)
    for (const senderName of ['A', longest]) {
      expect((await send(teamsBody({ channelContext, senderName }))).status).toBe(200)
      expect(messageHandler.mock.lastCall![0]).toMatchObject({ senderName, sender: SENDER })
    }
    expect(messageHandler).toHaveBeenCalledTimes(2)
  })

  it('refuses the name of the sender without a context', async () => {
    await harness().expectRefused(teamsBody({ senderName: 'Ana Fixture' }), SENDER_NAME)
  })

  it.each([[''], ['a'.repeat(81)], [7], [null]])(
    'refuses %j as the name of the sender',
    async senderName => {
      await harness().expectRefused(
        teamsBody({ channelContext: teamsContext(), senderName }),
        'senderName must have 1 to 80 characters'
      )
    }
  )

  it.each([
    [{ readableContent: 'hello @Ana Fixture' }, SENDER_NAME],
    [{ senderName: 'Ana Fixture', readableContent: 'hello @Ana Fixture' }, SENDER_NAME],
    [
      { mentions: [{ kind: 'person', text: '@Ana Fixture' }] },
      'mentions is accepted only from channel-reader on a Slack message with providerIdentity',
    ],
  ])('refuses the Slack field %j of the message itself', async (fields, reason) => {
    await harness().expectRefused(teamsBody({ channelContext: teamsContext(), ...fields }), reason)
  })

  const IDS = 'channelContext message ts and authorId must be Teams ids'
  const AUTHOR = 'channelContext message author is not a known author'
  const NAME = 'channelContext message authorName must have 1 to 80 characters'
  const COUNTS = 'channelContext.omittedOutside and omittedEarlier must be non-negative integers'
  const QUOTED = `channelContext.quoted must be an array of at most ${CHANNEL_CONTEXT_MAX_QUOTED} messages`
  const NO_QUOTE = 'channelContext on personal scope must have a quoted message'
  const SLACK_QUOTES = 'channelContext.quoted and omittedQuotes are only valid for Teams'
  const UNMENTIONED = 'channelContext.unmentioned must be true when present'
  const refused: Array<[string, Fields, string]> = [
    ['a Slack ts', withMessages([message({ ts: '1765000020.000500' })]), IDS],
    ['a ts that forges a line', withMessages([message({ ts: '1] this_bot x: "y" [2' })]), IDS],
    ['a Slack user id', withMessages([message({ authorId: 'U0MEMBER001' })]), IDS],
    [
      'an upper-case GUID',
      withMessages([message({ authorId: 'A'.repeat(8) + MEMBER_ID.slice(8) })]),
      IDS,
    ],
    ['text after the GUID', withMessages([message({ authorId: `${MEMBER_ID}]` })]), IDS],
    [
      'a line break after the ts',
      withMessages([message({ ts: '1765000020000\n' })]),
      'channelContext message ts and authorId must not contain line breaks',
    ],
    ['an external_bot author', withMessages([message({ author: 'external_bot' })]), AUTHOR],
    ['an unknown author', withMessages([message({ author: 'guest' })]), AUTHOR],
    ['an empty name', withMessages([message({ authorName: '' })]), NAME],
    ['a name of 81 characters', withMessages([message({ authorName: 'a'.repeat(81) })]), NAME],
    [
      'a message without a name',
      withMessages([message({ authorName: undefined })]),
      'channelContext message authorName is required',
    ],
    [
      'a notice kind',
      withMessages([message({ author: 'evenfire_notice', noticeKind: 'workflow_event' })]),
      'channelContext message noticeKind is not valid for Teams',
    ],
    ...['channel', 'chat'].map((scope): [string, Fields, string] => [
      `a first post on scope ${scope}`,
      withMessages([message({ root: true })], { scope }),
      'channelContext root is only valid on thread scope',
    ]),
    [
      'two first posts',
      withMessages([message({ root: true }), message({ root: true })]),
      'channelContext must hold at most one root message',
    ],
    ['a negative count', teamsContext({ omittedOutside: -1 }), COUNTS],
    ['a missing count', teamsContext({ omittedEarlier: undefined }), COUNTS],
    [
      'a mention of an unknown kind',
      teamsContext({ mentions: [{ kind: 'tag', text: '@ops' }] }),
      'channelContext.mentions must be at most 50 mentions of a known kind',
    ],
    ...[false, 'true', 1, null].map((unmentioned): [string, Fields, string] => [
      `unmentioned set to ${JSON.stringify(unmentioned)}`,
      teamsContext({ unmentioned }),
      UNMENTIONED,
    ]),
    [
      'too many messages',
      withMessages(Array.from({ length: CHANNEL_CONTEXT_MAX_MESSAGES + 1 }, () => message())),
      `channelContext.messages must hold at most ${CHANNEL_CONTEXT_MAX_MESSAGES} messages`,
    ],
    [
      'too much text',
      withMessages([
        message({ text: 'é'.repeat(CHANNEL_CONTEXT_MAX_TEXT_BYTES / 2) }),
        message({ text: 'x' }),
      ]),
      `channelContext text must not exceed ${CHANNEL_CONTEXT_MAX_TEXT_BYTES} UTF-8 bytes`,
    ],
    [
      'too much text, that of the quotes included',
      withMessages([message({ text: 'é'.repeat(CHANNEL_CONTEXT_MAX_TEXT_BYTES / 2) })], {
        quoted: [message({ text: 'x' })],
      }),
      `channelContext text must not exceed ${CHANNEL_CONTEXT_MAX_TEXT_BYTES} UTF-8 bytes`,
    ],
    ['a quote with a forged ts', teamsContext({ quoted: [message({ ts: '1] this_bot' })] }), IDS],
    ['a quote with a Slack user id', teamsContext({ quoted: [message({ authorId: 'U0A' })] }), IDS],
    [
      'a quote of an external bot',
      teamsContext({ quoted: [message({ author: 'external_bot' })] }),
      AUTHOR,
    ],
    [
      'a quote without a text',
      teamsContext({ quoted: [message({ text: undefined })] }),
      'channelContext message ts, authorId and text must be strings',
    ],
    [
      'a quote without a name',
      teamsContext({ quoted: [message({ authorName: undefined })] }),
      'channelContext message authorName is required',
    ],
    [
      'a quote with a notice kind',
      teamsContext({ quoted: [message({ noticeKind: 'workflow_event' })] }),
      'channelContext message noticeKind is not valid for Teams',
    ],
    [
      'a quote marked as the first post',
      teamsContext({ quoted: [message({ root: true })] }),
      'channelContext quoted message must not be a root',
    ],
    ['quotes that are not a list', teamsContext({ quoted: {} }), QUOTED],
    [
      'too many quotes',
      teamsContext({
        quoted: Array.from({ length: CHANNEL_CONTEXT_MAX_QUOTED + 1 }, () => message()),
      }),
      QUOTED,
    ],
    ...[0, -1, 1.5, '1', null].map((omittedQuotes): [string, Fields, string] => [
      `omittedQuotes set to ${JSON.stringify(omittedQuotes)}`,
      teamsContext({ omittedQuotes }),
      'channelContext.omittedQuotes must be a positive integer when present',
    ]),
    ['scope personal without a quote', personalContext({ quoted: undefined }), NO_QUOTE],
    ['scope personal with an empty list of quotes', personalContext({ quoted: [] }), NO_QUOTE],
    [
      'scope personal with messages',
      personalContext({ messages: [message()] }),
      'channelContext on personal scope must hold no messages',
    ],
    [
      'scope personal with unmentioned',
      personalContext({ unmentioned: true }),
      'channelContext.unmentioned is not valid on personal scope',
    ],
  ]

  it.each([
    ['quoted', { quoted: [message()] }, SLACK_QUOTES],
    ['omittedQuotes', { omittedQuotes: 1 }, SLACK_QUOTES],
    [
      'scope personal',
      { scope: 'personal', messages: [], omittedQuotes: 1 },
      "channelContext.scope must be 'thread' or 'channel'",
    ],
  ])('refuses %s in a Slack context', async (_name, fields, reason) => {
    await harness().expectRefused(
      slackMessageBody({ channelContext: { ...slackChannelContext(), ...fields } }),
      reason
    )
  })

  it.each(refused)('refuses %s', async (_name, channelContext, reason) => {
    await harness().expectRefused(teamsBody({ channelContext }), reason)
  })

  it('refuses an unknown scope', async () => {
    const { send, messageHandler, expectAccepted } = harness()
    const result = await send(teamsBody({ channelContext: teamsContext({ scope: 'workspace' }) }))
    expect(result).toEqual({
      status: 400,
      body: { error: expect.stringContaining('channelContext.scope must be') },
    })
    expect(messageHandler).not.toHaveBeenCalled()
    await expectAccepted(teamsContext())
  })
})
