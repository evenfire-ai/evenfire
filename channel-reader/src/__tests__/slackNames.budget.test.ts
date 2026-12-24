/**
 * How many `users.info` and `conversations.info` calls one delivery makes, and
 * how long the names it learned are kept.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY, SlackAdapter } from '../channels/slack'
import { MEMBER_IDS, THIS_BOT_ID, contextSendersAnswer } from './fixtures/contextSendersAnswers'
import { namesReader } from './fixtures/slackNamesReader'
import {
  CHANNEL_ID,
  NAME_CLIENT,
  READ_CLIENT,
  ROOT_TS,
  channel,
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

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const SENDER_ID = MEMBER_IDS[0]
/** A top-level message without a mention: no read. */
const PLAIN = { mentionedTargetBot: false, threadTs: null }

function ids(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `U0${prefix}${1000 + index}`)
}

const mention = (userIds: readonly string[]) => userIds.map(id => `<@${id}>`).join(' ')

/** A thread whose replies come from `senders`, the last one newest. */
function threadOf(senders: readonly string[]): void {
  slackWorkspace.messages = [
    { ts: ROOT_TS, user: MEMBER_IDS[1], text: 'root' },
    ...senders.map((id, index) => ({ ts: ts(index + 1), user: id, text: `from reply ${index}` })),
  ]
}

const checks = () => slackWorkspace.asked('users.info', READ_CLIENT)
const nameCalls = () => slackWorkspace.asked('users.info', NAME_CLIENT)

beforeEach(() => {
  slackWorkspace.reset()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00.000Z') })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the calls of one delivery', () => {
  it('60 unlinked people use the 50 calls: no name is asked, linked people stay unnamed', async () => {
    const people = ids('UNLINKED', 60)
    threadOf(people)
    const { deliver } = await namesReader()

    const message = (await deliver())!

    expect(checks()).toEqual([...people].reverse().slice(0, 50))
    expect(nameCalls()).toEqual([])
    expect(message.senderName).toBe('unnamed account')
    const [root, ...replies] = message.channelContext!.messages
    expect(root!.authorName).toBe('unnamed account (2)')
    expect(replies.map(reply => reply.authorName)).toEqual(
      people.slice(10).map(id => `Name of ${id}`)
    )
  })

  it.each([
    ['a mention', true],
    ['a reply without a mention', false],
  ])('%s: 20 account checks leave exactly 30 name calls', async (_name, mentionedTargetBot) => {
    const people = ids('UNLINKED', 20)
    threadOf(people)
    const mentioned = ids('MENTIONED', 60)
    const { deliver } = await namesReader()

    const message = (await deliver({ content: mention(mentioned), mentionedTargetBot }))!

    expect(checks()).toHaveLength(20)
    // The sender, then the mentions of the message in their order, which leave no
    // call for the root's author. The people the account checks answered are not
    // asked again.
    expect(nameCalls()).toEqual([SENDER_ID, ...mentioned.slice(0, 29)])
    // An account that was not asked about is not called a person.
    expect(message.mentions!.map(entry => entry.kind)).toEqual([
      ...Array.from({ length: 29 }, () => 'person'),
      ...Array.from({ length: 21 }, () => 'unknown'),
    ])
    const [root, ...replies] = message.channelContext!.messages
    expect(root!.authorName).toBe('unnamed account')
    expect(message.mentions![29]!.text).toBe('@unnamed account (2)')
    expect(replies).toHaveLength(20)
    expect(replies.every(m => m.authorName.startsWith('Name of '))).toBe(true)
  })

  it('60 linked authors do not take the call of a person the message mentions', async () => {
    const authors = ids('LINKED', 60)
    threadOf(authors)
    slackWorkspace.messages.at(-1)!.text = 'ask <@U0INREADTEXT>'
    const { deliver } = await namesReader(senders =>
      contextSendersAnswer(senders, {
        members: [...MEMBER_IDS, ...authors],
        thisBot: THIS_BOT_ID,
        evenfireBots: [],
        readableExternalBots: [],
      })
    )

    const message = (await deliver({ content: 'ask <@U0GUS00001> to check' }))!

    expect(checks()).toEqual([])
    // The sender, the message's mention, the root's author, then the newest
    // authors. A person only a read text mentions comes after every author.
    expect(nameCalls()).toEqual([
      SENDER_ID,
      'U0GUS00001',
      MEMBER_IDS[1],
      ...[...authors].reverse().slice(0, 47),
    ])
    expect(message.readableContent).toBe('ask @Name of U0GUS00001 to check')
    expect(message.mentions).toEqual([{ kind: 'person', text: '@Name of U0GUS00001' }])
    expect(message.channelContext!.messages.at(-1)!.text).toMatch(/^ask @unnamed account/)
  })

  it('the order of the calls does not decide who is numbered: authors come before mentions', async () => {
    slackWorkspace.usersInfo = async id => user(id, 'Ana')
    threadOf([MEMBER_IDS[2]])
    const { deliver } = await namesReader()

    const message = (await deliver({ content: 'ask <@U0GUS00001>' }))!

    expect(nameCalls().slice(0, 2)).toEqual([SENDER_ID, 'U0GUS00001'])
    expect(message.senderName).toBe('Ana')
    expect(message.channelContext!.messages.map(m => m.authorName)).toEqual(['Ana (2)', 'Ana (3)'])
    expect(message.readableContent).toBe('ask @Ana (4)')
  })

  it('50 people who are checked again on every read leave no call for names', async () => {
    const people = ids('UNLINKED', 50)
    threadOf(people)
    const { deliver } = await namesReader()
    for (const read of [1, 2]) {
      const message = (await deliver())!
      expect(checks()).toHaveLength(50 * read)
      expect(nameCalls()).toEqual([])
      expect(message.senderName).toBe('unnamed account')
      vi.setSystemTime(Date.now() + 10 * MINUTE + 1)
    }
  })

  it('asks at most 10 channels, its own first, and at most 8 calls of a method are in flight', async () => {
    const inFlight = { users: 0, channels: 0 }
    const most = { users: 0, channels: 0 }
    const held = async <T>(method: 'users' | 'channels', answer: T): Promise<T> => {
      inFlight[method] += 1
      most[method] = Math.max(most[method], inFlight[method])
      await new Promise(resolve => setImmediate(resolve))
      inFlight[method] -= 1
      return answer
    }
    slackWorkspace.usersInfo = id => held('users', user(id))
    slackWorkspace.channelsInfo = id => held('channels', channel(id, 'general'))
    const channels = Array.from({ length: 12 }, (_, index) => `C0PUBLIC${100 + index}`)
    const { deliver } = await namesReader()

    const message = (await deliver({
      ...PLAIN,
      content: `${channels.map(id => `<#${id}>`).join(' ')} ${mention(ids('MENTIONED', 30))}`,
    }))!

    expect(slackWorkspace.asked('conversations.info')).toEqual([
      CHANNEL_ID,
      ...channels.slice(0, 9),
    ])
    expect(message.channelConversation).toEqual({ kind: 'channel', name: 'general' })
    expect(
      message.readableContent!.startsWith(`${'#general '.repeat(9)}a channel a channel a channel `)
    ).toBe(true)
    expect(nameCalls()).toHaveLength(31)
    expect(most).toEqual({
      users: SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY,
      channels: SLACK_CONTEXT_USER_LOOKUP_CONCURRENCY,
    })
  })

  it('a name call Slack refuses for its rate limit does not spend the budget of the next read', async () => {
    slackWorkspace.usersInfo = async (id, client) => {
      if (client === NAME_CLIENT) {
        throw Object.assign(new Error('A rate-limit has been reached'), {
          code: 'slack_webapi_rate_limited_error',
        })
      }
      return user(id)
    }
    const { deliver } = await namesReader()
    expect((await deliver(PLAIN))!.senderName).toBe('unnamed account')
    expect(nameCalls()).toEqual([SENDER_ID])

    threadOf(['U0UNLINKED1'])
    const read = (await deliver())!
    expect(checks()).toEqual(['U0UNLINKED1'])
    expect(read.channelContext!.messages.map(m => m.author)).toEqual(['member', 'workspace_member'])
  })
})

describe('the names a connection keeps', () => {
  it('a second delivery with the same people and channels makes no name call', async () => {
    threadOf(['U0UNLINKED1', MEMBER_IDS[2]])
    const { deliver } = await namesReader()
    const content = '<@U0PERSON001> <#C0PUBLIC001>'
    const first = (await deliver({ content }))!
    const calls = slackWorkspace.calls.length
    expect(calls).toBe(1 + 4 + 2)

    const second = (await deliver({ content }))!

    expect(slackWorkspace.calls).toHaveLength(calls)
    expect(second.senderName).toBe(first.senderName)
    expect(second.readableContent).toBe('@Name of U0PERSON001 #name-of-C0PUBLIC001')
    expect(second.channelContext).toEqual(first.channelContext)
    expect(second.channelConversation).toEqual({ kind: 'channel', name: `name-of-${CHANNEL_ID}` })
  })

  it.each([
    ['a name', 24 * HOUR, 'Ana'],
    ['an answer without a name', 10 * MINUTE, null],
  ])('%s is kept for its time and then asked again', async (_name, ttl, displayName) => {
    slackWorkspace.usersInfo = async id => user(id, displayName)
    const { deliver } = await namesReader()
    const label = displayName ?? 'unnamed account'
    expect((await deliver(PLAIN))!.senderName).toBe(label)
    vi.setSystemTime(Date.now() + ttl - 1)
    expect((await deliver(PLAIN))!.senderName).toBe(label)
    expect(nameCalls()).toEqual([SENDER_ID])
    vi.setSystemTime(Date.now() + 1)
    expect((await deliver(PLAIN))!.senderName).toBe(label)
    expect(nameCalls()).toEqual([SENDER_ID, SENDER_ID])
  })

  it('a renamed person keeps the old name until the next account check', async () => {
    threadOf(['U0UNLINKED1'])
    let name = 'Old name'
    slackWorkspace.usersInfo = async id => user(id, id === 'U0UNLINKED1' ? name : `Name of ${id}`)
    const { deliver } = await namesReader()
    const shown = async () => (await deliver())!.channelContext!.messages[1]!.authorName
    expect(await shown()).toBe('Old name')
    name = 'New name'
    expect(await shown()).toBe('Old name')
    expect(checks()).toHaveLength(1)
    // Account answers are kept 10 minutes; the fresh one carries the new name.
    vi.setSystemTime(Date.now() + 10 * MINUTE + 1)
    expect(await shown()).toBe('New name')
    expect(checks()).toHaveLength(2)
    expect(nameCalls()).not.toContain('U0UNLINKED1')
  })

  it('a later account check replaces the kept kind of an account with its name', async () => {
    const id = 'U0UNLINKED1'
    threadOf([id])
    let answer = user(id, 'Status', { is_bot: undefined })
    slackWorkspace.usersInfo = async asked => (asked === id ? answer : user(asked))
    const { deliver } = await namesReader()
    const mentions = async () => (await deliver({ ...PLAIN, content: mention([id]) }))!.mentions
    expect(await mentions()).toEqual([{ kind: 'unknown', text: '@Status' }])
    answer = user(id, 'Status app', { is_bot: true })
    expect(await mentions()).toEqual([{ kind: 'unknown', text: '@Status' }])

    await deliver()
    expect(checks()).toEqual([id])

    expect(await mentions()).toEqual([{ kind: 'bot', text: '@Status app' }])
    expect(nameCalls().filter(asked => asked === id)).toHaveLength(1)
  })

  it('the oldest of 5,001 names leaves, and is asked again', async () => {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
    const ask = (userIds: string[]) =>
      adapter.lookUpNames({ userIds, channelIds: [] }, { remaining: 10_000, stopped: false })
    const people = ids('MANY', 5001)
    expect((await ask(people)).users.size).toBe(5001)
    expect(nameCalls()).toEqual(people)

    const again = await ask([people[1]!, people[5000]!])
    expect(again.users.size).toBe(2)
    expect(nameCalls()).toHaveLength(5001)

    expect((await ask([people[0]!])).users.get(people[0]!)).toBe(`Name of ${people[0]}`)
    expect(nameCalls()).toEqual([...people, people[0]])
  })
})
