/**
 * A name lookup that fails leaves people unnamed and changes nothing else: the
 * message is forwarded with the same people and the same texts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MEMBER_IDS, THIS_BOT_ID } from './fixtures/contextSendersAnswers'
import { namesReader } from './fixtures/slackNamesReader'
import {
  CHANNEL_ID,
  NAME_CLIENT,
  READ_CLIENT,
  ROOT_TS,
  channel,
  nameWarnings,
  platformError,
  slackWorkspace,
  ts,
  user,
} from './fixtures/slackNamesWorkspace'

vi.mock('@slack/web-api', async () => {
  const { namesWebClient } = await import('./fixtures/slackNamesWorkspace')
  return { WebClient: vi.fn().mockImplementation(namesWebClient) }
})

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const UNLINKED_ID = 'U0UNLINKED1'
/** 20 people, more than are asked at once. */
const MENTIONED = Array.from({ length: 20 }, (_, index) => `U0MENTION${10 + index}`)
/** With the channel of the message itself, the 10 that are asked at most. */
const CHANNELS = Array.from({ length: 9 }, (_, index) => `C0MENTION${10 + index}`)
const CONTENT = [...MENTIONED.map(id => `<@${id}>`), ...CHANNELS.map(id => `<#${id}>`)].join(' ')
/** The sender, two authors with no account answer, and the mentions. */
const IDS_TO_ASK = 3 + MENTIONED.length

function webApiError(message: string, code: string, more: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { code, ...more })
}

const FAILURES: Array<[string, () => unknown, string]> = [
  [
    'a rate limit',
    () => webApiError('A rate-limit has been reached', 'slack_webapi_rate_limited_error'),
    'slack_webapi_rate_limited_error',
  ],
  [
    'a timeout',
    () => webApiError('A request error occurred: timeout', 'slack_webapi_request_error'),
    'slack_webapi_request_error',
  ],
  [
    'a 5xx',
    () =>
      webApiError('An HTTP protocol error occurred: statusCode = 503', 'slack_webapi_http_error', {
        statusCode: 503,
      }),
    'slack_webapi_http_error',
  ],
  ['a missing scope', () => platformError('missing_scope'), 'missing_scope'],
]

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  slackWorkspace.reset()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  slackWorkspace.messages = [
    { ts: ROOT_TS, user: MEMBER_IDS[1], text: `root for <@${UNLINKED_ID}>` },
    { ts: ts(1), user: THIS_BOT_ID, bot_id: 'B0T', text: 'from this bot' },
    { ts: ts(2), user: UNLINKED_ID, text: 'from an unlinked person' },
  ]
})

afterEach(() => vi.restoreAllMocks())

/** Name calls answer with `failure`; account checks answer as usual. */
function failNames(method: 'users' | 'channels', failure: () => unknown): void {
  const answer = async () => {
    const outcome = failure()
    if (outcome instanceof Error) throw outcome
    return outcome
  }
  if (method === 'users') {
    slackWorkspace.usersInfo = async (id, client) => (client === NAME_CLIENT ? answer() : user(id))
  } else {
    slackWorkspace.channelsInfo = answer
  }
}

const unnamed = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    index === 0 ? 'unnamed account' : `unnamed account (${index + 1})`
  )

describe('a failed name lookup', () => {
  it.each([
    ...FAILURES,
    ['an answer without a user object', () => ({ ok: true }), 'users_info_shape_invalid'],
    ['a user that is a list', () => ({ ok: true, user: [] }), 'users_info_shape_invalid'],
  ] as typeof FAILURES)('%s stops names and nothing else', async (_name, failure, code) => {
    failNames('users', failure)
    const { deliver, reader } = await namesReader()
    const reply = vi.spyOn(reader, 'sendReply')

    const message = (await deliver({ content: CONTENT }))!

    // Eight calls were in flight when the first failure arrived; none after it.
    expect(slackWorkspace.asked('users.info', NAME_CLIENT)).toHaveLength(8)
    expect(message.content).toBe(CONTENT)
    // Label order: sender, root, newest first, then the mentions. The unlinked
    // person's name came with the account check.
    const labels = unnamed(IDS_TO_ASK)
    expect(message.senderName).toBe(labels[0])
    expect(message.readableContent).toBe(
      [...labels.slice(3).map(label => `@${label}`), ...CHANNELS.map(id => `#name-of-${id}`)].join(
        ' '
      )
    )
    // Nobody answered about the mentioned accounts, so none is called a person.
    expect(message.mentions).toEqual([
      ...labels.slice(3).map(label => ({ kind: 'unknown', text: `@${label}` })),
      ...CHANNELS.map(id => ({ kind: 'channel', text: `#name-of-${id}` })),
    ])
    expect(message.channelContext).toEqual({
      kind: 'slack.context.v1',
      scope: 'thread',
      messages: [
        {
          ts: ROOT_TS,
          author: 'member',
          authorId: MEMBER_IDS[1],
          authorName: labels[1],
          text: `root for @Name of ${UNLINKED_ID}`,
          root: true,
        },
        {
          ts: ts(1),
          author: 'this_bot',
          authorId: THIS_BOT_ID,
          authorName: labels[2],
          text: 'from this bot',
        },
        {
          ts: ts(2),
          author: 'workspace_member',
          authorId: UNLINKED_ID,
          authorName: `Name of ${UNLINKED_ID}`,
          text: 'from an unlinked person',
        },
      ],
      omittedOutside: 0,
      omittedEarlier: 0,
      mentions: [{ kind: 'person', text: `@Name of ${UNLINKED_ID}` }],
    })
    // No failure notice: a failed read would send one.
    expect(reply).not.toHaveBeenCalled()
    const lines = nameWarnings(warn as never)
    expect(lines).toEqual([
      {
        level: 'warn',
        msg: 'slack_name_lookup_incomplete',
        asked: 8 + 1 + CHANNELS.length,
        unanswered: 8,
        notAsked: IDS_TO_ASK - 8,
        deadline: false,
        usersPaused: false,
        errorCodes: code,
      },
    ])
    expect(JSON.stringify(lines)).not.toMatch(/U0|C0|Name of|root for/)
  })

  it.each([
    ...FAILURES,
    [
      'an answer without a channel object',
      () => ({ ok: true }),
      'conversations_info_shape_invalid',
    ],
  ] as typeof FAILURES)('%s on a channel leaves people named', async (_name, failure, code) => {
    failNames('channels', failure)
    const { deliver } = await namesReader()

    const message = (await deliver({ content: CONTENT }))!

    expect(slackWorkspace.asked('conversations.info')).toHaveLength(8)
    expect(slackWorkspace.asked('conversations.info')[0]).toBe(CHANNEL_ID)
    expect(message).not.toHaveProperty('channelConversation')
    expect(message.senderName).toBe(`Name of ${MEMBER_IDS[0]}`)
    expect(message.readableContent).toBe(
      [...MENTIONED.map(id => `@Name of ${id}`), ...CHANNELS.map(() => 'a channel')].join(' ')
    )
    expect(nameWarnings(warn as never)).toEqual([
      expect.objectContaining({ unanswered: 8, notAsked: 2, deadline: false, errorCodes: code }),
    ])
  })

  it.each(['user_not_found', 'user_not_visible'])(
    '%s is an answer: the other calls go on and it is kept',
    async error => {
      const hidden = MENTIONED[0]!
      slackWorkspace.usersInfo = async id => {
        if (id === hidden) throw platformError(error)
        return user(id)
      }
      const { deliver } = await namesReader()
      const expected = ['@unnamed account', ...MENTIONED.slice(1).map(id => `@Name of ${id}`)]
      const content = MENTIONED.map(id => `<@${id}>`).join(' ')

      for (const _delivery of [1, 2]) {
        const message = (await deliver({ content }))!
        expect(message.readableContent).toBe(expected.join(' '))
        expect(message.mentions).toEqual(
          expected.map((text, index) => ({ kind: index === 0 ? 'unknown' : 'person', text }))
        )
      }

      expect(slackWorkspace.asked('users.info').filter(id => id === hidden)).toHaveLength(1)
      expect(nameWarnings(warn as never)).toEqual([])
    }
  )

  it.each(['user_not_found', 'user_not_visible'])(
    '%s on the account check of a read is kept as unknown, never as a person',
    async error => {
      slackWorkspace.usersInfo = async id => {
        if (id === UNLINKED_ID) throw platformError(error)
        return user(id)
      }
      const { deliver } = await namesReader()

      const message = (await deliver({ content: `<@${UNLINKED_ID}> <@${MENTIONED[0]}>` }))!

      // Asked once, by the account check; the names use that answer.
      expect(slackWorkspace.asked('users.info', READ_CLIENT)).toContain(UNLINKED_ID)
      expect(slackWorkspace.asked('users.info', NAME_CLIENT)).not.toContain(UNLINKED_ID)
      expect(message.mentions).toEqual([
        { kind: 'unknown', text: '@unnamed account' },
        { kind: 'person', text: `@Name of ${MENTIONED[0]}` },
      ])
      expect(message.channelContext!.mentions).toEqual([
        { kind: 'unknown', text: '@unnamed account' },
      ])
    }
  )

  it('an account check Slack did not answer leaves the names to the kept ones', async () => {
    const { deliver } = await namesReader()
    await deliver({ mentionedTargetBot: false, threadTs: null, content: 'first' })
    const asked = slackWorkspace.asked('users.info', NAME_CLIENT)
    expect(asked).toEqual([MEMBER_IDS[0]])
    slackWorkspace.usersInfo = async () => {
      throw FAILURES[0]![1]()
    }
    slackWorkspace.channelsInfo = async id => channel(id, 'general')

    const message = (await deliver({ content: `<@${MENTIONED[0]}> <#${CHANNELS[0]}>` }))!

    expect(slackWorkspace.asked('users.info', READ_CLIENT)).toEqual([UNLINKED_ID])
    expect(slackWorkspace.asked('users.info', NAME_CLIENT)).toEqual(asked)
    expect(message.senderName).toBe(`Name of ${MEMBER_IDS[0]}`)
    expect(message.readableContent).toMatch(/^@unnamed account \(\d\) #general$/)
    expect(message.channelContext!.messages.map(m => m.author)).toEqual(['member', 'this_bot'])
    expect(message.channelContext!.omittedOutside).toBe(1)
  })
})
