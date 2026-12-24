/**
 * After Slack refuses a `users.info` call for its rate limit, name lookups wait
 * the time Slack gave, for every delivery, and the account checks of a read do
 * not wait: a sender without an answer is left out of the read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MEMBER_IDS } from './fixtures/contextSendersAnswers'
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

const SENDER_ID = MEMBER_IDS[0]
/** A top-level message without a mention: no read. */
const PLAIN = { mentionedTargetBot: false, threadTs: null }
const mention = (...ids: string[]) => ({ ...PLAIN, content: ids.map(id => `<@${id}>`).join(' ') })
const nameCalls = () => slackWorkspace.asked('users.info', NAME_CLIENT)
const checks = () => slackWorkspace.asked('users.info', READ_CLIENT)
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

/** What the WebClient throws for an HTTP 429 when `rejectRateLimitedCalls` is on. */
function rateLimited(retryAfter?: unknown): Error {
  return Object.assign(new Error('A rate-limit has been reached'), {
    code: 'slack_webapi_rate_limited_error',
    ...(retryAfter === undefined ? {} : { retryAfter }),
  })
}

let warn: ReturnType<typeof vi.spyOn>

/** The calls of `client` for `ids` fail with `error`; every other call is answered. */
function refuse(client: number, error: () => Error, ...ids: string[]): void {
  slackWorkspace.usersInfo = async (id, caller) => {
    if (caller === client && ids.includes(id)) throw error()
    return user(id)
  }
}

const answerAll = () => {
  slackWorkspace.usersInfo = async id => user(id)
}

beforeEach(() => {
  slackWorkspace.reset()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00.000Z') })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a refused name lookup', () => {
  it('stops the names of other messages for the time Slack gave, then they are asked again', async () => {
    const { deliver } = await namesReader()
    await deliver(PLAIN)
    expect(nameCalls()).toEqual([SENDER_ID])
    refuse(NAME_CLIENT, () => rateLimited(30), 'U0PERSON001')
    await deliver(mention('U0PERSON001'))
    expect(nameCalls()).toEqual([SENDER_ID, 'U0PERSON001'])
    answerAll()

    later(29_999)
    const during = (await deliver(mention('U0PERSON002')))!

    expect(nameCalls()).toHaveLength(2)
    // The kept name of the sender is shown; the person not asked for is not called a person.
    expect(during.senderName).toBe(`Name of ${SENDER_ID}`)
    expect(during.readableContent).toBe('@unnamed account')
    expect(during.mentions).toEqual([{ kind: 'unknown', text: '@unnamed account' }])
    expect(nameWarnings(warn as never)).toEqual([
      expect.objectContaining({ asked: 1, usersPaused: false }),
      {
        level: 'warn',
        msg: 'slack_name_lookup_incomplete',
        asked: 0,
        unanswered: 0,
        notAsked: 1,
        deadline: false,
        usersPaused: true,
        errorCodes: '',
      },
    ])

    later(1)
    const after = (await deliver(mention('U0PERSON002')))!

    expect(nameCalls()).toEqual([SENDER_ID, 'U0PERSON001', 'U0PERSON002'])
    expect(after.readableContent).toBe('@Name of U0PERSON002')
  })

  it('does not stop the account checks of a read, nor leave anyone out of it', async () => {
    const { deliver } = await namesReader()
    refuse(NAME_CLIENT, () => rateLimited(30), 'U0PERSON001')
    await deliver(mention('U0PERSON001'))
    answerAll()
    slackWorkspace.messages = [
      { ts: ROOT_TS, user: MEMBER_IDS[1], text: 'root' },
      { ts: ts(1), user: 'U0UNLINKED1', text: 'from an unlinked person' },
    ]
    const asked = nameCalls().length

    const message = (await deliver())!

    expect(checks()).toEqual(['U0UNLINKED1'])
    expect(nameCalls()).toHaveLength(asked)
    expect(message.channelContext!.omittedOutside).toBe(0)
    // The account check brought that person's name; the linked author waits.
    expect(message.channelContext!.messages.map(entry => entry.authorName)).toEqual([
      'unnamed account',
      'Name of U0UNLINKED1',
    ])
  })

  it('a message whose names are all kept logs nothing during the pause', async () => {
    const { deliver } = await namesReader()
    await deliver(mention('U0PERSON002'))
    refuse(NAME_CLIENT, () => rateLimited(30), 'U0PERSON001')
    await deliver(mention('U0PERSON001'))
    const lines = nameWarnings(warn as never).length
    expect(lines).toBe(1)

    const message = (await deliver(mention('U0PERSON002')))!

    expect(message.readableContent).toBe('@Name of U0PERSON002')
    expect(nameWarnings(warn as never)).toHaveLength(lines)
  })

  it('does not stop the channels', async () => {
    const { deliver } = await namesReader()
    refuse(NAME_CLIENT, () => rateLimited(30), 'U0PERSON001')
    await deliver(mention('U0PERSON001'))

    const message = (await deliver({ ...PLAIN, content: 'see <#C0OTHER0001>' }))!

    expect(message.readableContent).toBe('see #name-of-C0OTHER0001')
    expect(slackWorkspace.asked('conversations.info')).toEqual([CHANNEL_ID, 'C0OTHER0001'])
  })
})

it('a refused account check pauses the names of other messages', async () => {
  slackWorkspace.messages = [
    { ts: ROOT_TS, user: MEMBER_IDS[1], text: 'root' },
    { ts: ts(1), user: 'U0UNLINKED1', text: 'from an unlinked person' },
  ]
  refuse(READ_CLIENT, () => rateLimited(30), 'U0UNLINKED1')
  const { deliver } = await namesReader()
  const read = (await deliver())!
  expect(checks()).toEqual(['U0UNLINKED1'])
  expect(read.channelContext!.omittedOutside).toBe(1)
  expect(nameCalls()).toEqual([])

  await deliver(mention('U0PERSON001'))
  expect(nameCalls()).toEqual([])

  later(30_000)
  await deliver(mention('U0PERSON001'))
  expect(nameCalls()).toEqual([SENDER_ID, 'U0PERSON001'])
})

it.each([
  ['a refusal without a time', () => rateLimited()],
  ['a refusal with 0', () => rateLimited(0)],
  ['a refusal with a negative time', () => rateLimited(-5)],
  ['a refusal with a time that is not finite', () => rateLimited(Infinity)],
  ['a refusal with a text', () => rateLimited('30')],
  ['a rate limit in the body', () => platformError('ratelimited')],
  [
    'a timeout that carries a time',
    () =>
      Object.assign(new Error('timeout'), { code: 'slack_webapi_request_error', retryAfter: 30 }),
  ],
])('%s does not pause the next message', async (_name, failure) => {
  const { deliver } = await namesReader()
  refuse(NAME_CLIENT, failure, 'U0PERSON001')
  await deliver(mention('U0PERSON001'))
  expect(nameWarnings(warn as never)).toHaveLength(1)

  await deliver(mention('U0PERSON002'))

  expect(nameCalls()).toEqual([SENDER_ID, 'U0PERSON001', 'U0PERSON002'])
})

it('a refused channel lookup pauses no person and no channel', async () => {
  slackWorkspace.channelsInfo = async id => {
    if (id === 'C0OTHER0001') throw rateLimited(30)
    return channel(id, `name-of-${id}`)
  }
  const { deliver } = await namesReader()
  await deliver({ ...PLAIN, content: 'see <#C0OTHER0001>' })
  expect(nameWarnings(warn as never)).toHaveLength(1)

  const message = (await deliver({ ...PLAIN, content: '<@U0PERSON001> in <#C0OTHER0002>' }))!

  expect(message.readableContent).toBe('@Name of U0PERSON001 in #name-of-C0OTHER0002')
})
