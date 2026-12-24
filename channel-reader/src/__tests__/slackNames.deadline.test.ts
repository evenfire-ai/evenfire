/**
 * A message waits at most 3 s for names. Answers that come later are kept for
 * the next message, and late failures are handled.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SlackAdapter } from '../channels/slack'
import { newSlackUserLookupBudget } from '../slackNames'
import { namesReader } from './fixtures/slackNamesReader'
import { CHANNEL_ID, nameWarnings, slackWorkspace, user } from './fixtures/slackNamesWorkspace'

vi.mock('@slack/web-api', async () => {
  const { namesWebClient } = await import('./fixtures/slackNamesWorkspace')
  return { WebClient: vi.fn().mockImplementation(namesWebClient) }
})

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const SENDER_ID = 'U0MEMBER001'
const MENTIONED = Array.from({ length: 20 }, (_, index) => `U0MENTION${10 + index}`)
const PLAIN = {
  mentionedTargetBot: false,
  threadTs: null,
  content: MENTIONED.map(id => `<@${id}>`).join(' '),
}

type Held = { id: string; answer: (value: unknown) => void; fail: (error: Error) => void }
let held: Held[]
let warn: ReturnType<typeof vi.spyOn>
let unhandled: unknown[]
const onUnhandled = (reason: unknown) => unhandled.push(reason)

/** Lets every settled promise run its reactions. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await new Promise(resolve => setImmediate(resolve))
}

beforeEach(() => {
  slackWorkspace.reset()
  held = []
  slackWorkspace.usersInfo = id =>
    new Promise((answer, fail) => {
      held.push({ id, answer, fail })
    })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  unhandled = []
  process.on('unhandledRejection', onUnhandled)
})

afterEach(() => {
  process.off('unhandledRejection', onUnhandled)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('a message is forwarded at 3,000 ms with the names it has, and no call starts later', async () => {
  const { handOff, forwarded } = await namesReader()
  await handOff(PLAIN)
  await settle()
  expect(held.map(call => call.id)).toEqual([SENDER_ID, ...MENTIONED.slice(0, 7)])
  held[0]!.answer(user(SENDER_ID, 'Ana'))
  await settle()
  expect(held).toHaveLength(9)

  await vi.advanceTimersByTimeAsync(2_999)
  await settle()
  expect(forwarded).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1)
  await settle()

  expect(forwarded).toHaveLength(1)
  expect(forwarded[0]!.senderName).toBe('Ana')
  expect(forwarded[0]!.readableContent!.startsWith('@unnamed account @unnamed account (2) ')).toBe(
    true
  )
  // The calls in flight and the ones never made leave the kinds unknown.
  expect(forwarded[0]!.mentions!.map(entry => entry.kind)).toEqual(MENTIONED.map(() => 'unknown'))
  expect(nameWarnings(warn as never)).toEqual([
    {
      level: 'warn',
      msg: 'slack_name_lookup_incomplete',
      // The channel of the message is the one other call, and it was answered.
      asked: 10,
      unanswered: 8,
      notAsked: 12,
      deadline: true,
      usersPaused: false,
      errorCodes: '',
    },
  ])

  // Seven late answers and one late failure: none starts another call, none
  // changes the message, and the failure is handled.
  for (const call of held.slice(1, 8)) call.answer(user(call.id))
  held[8]!.fail(new Error('A request error occurred: timeout'))
  await settle()
  expect(held).toHaveLength(9)
  expect(forwarded).toHaveLength(1)
  expect(unhandled).toEqual([])

  // The late answers name the next message without a call.
  await handOff({
    ...PLAIN,
    content: MENTIONED.slice(0, 7)
      .map(id => `<@${id}>`)
      .join(' '),
  })
  await settle()
  expect(held).toHaveLength(9)
  expect(forwarded[1]!.senderName).toBe('Ana')
  expect(forwarded[1]!.readableContent).toBe(
    MENTIONED.slice(0, 7)
      .map(id => `@Name of ${id}`)
      .join(' ')
  )
  expect(forwarded[1]!.mentions).toEqual(
    MENTIONED.slice(0, 7).map(id => ({ kind: 'person', text: `@Name of ${id}` }))
  )
})

it('a call refused after the deadline still makes the next names wait', async () => {
  const { handOff, forwarded } = await namesReader()
  await handOff({ ...PLAIN, content: 'hello' })
  await settle()
  await vi.advanceTimersByTimeAsync(3_000)
  await settle()
  expect(forwarded).toHaveLength(1)
  held[0]!.fail(
    Object.assign(new Error('A rate-limit has been reached'), {
      code: 'slack_webapi_rate_limited_error',
      retryAfter: 30,
    })
  )
  await settle()

  await handOff({ ...PLAIN, content: 'hello again' })
  await settle()
  expect(forwarded).toHaveLength(2)
  expect(held).toHaveLength(1)

  await vi.advanceTimersByTimeAsync(30_000)
  await handOff({ ...PLAIN, content: 'and again' })
  await settle()
  expect(held).toHaveLength(2)
})

it('a channel Slack does not answer about in time is not said', async () => {
  slackWorkspace.usersInfo = async id => user(id, 'Ana')
  slackWorkspace.channelsInfo = () => new Promise(() => undefined)
  const { handOff, forwarded } = await namesReader()
  await handOff({ ...PLAIN, content: 'hello' })
  await settle()
  expect(slackWorkspace.asked('conversations.info')).toEqual([CHANNEL_ID])
  expect(forwarded).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(3_000)
  await settle()
  expect(forwarded.map(message => message.senderName)).toEqual(['Ana'])
  expect(forwarded[0]).not.toHaveProperty('channelConversation')
})

it('a lookup that ends early leaves no timer behind', async () => {
  const { handOff, forwarded } = await namesReader()
  const timersBefore = vi.getTimerCount()
  await handOff({ ...PLAIN, content: 'hello' })
  await settle()
  expect(held.map(call => call.id)).toEqual([SENDER_ID])
  held[0]!.answer(user(SENDER_ID, 'Ana'))
  await settle()
  expect(forwarded.map(message => message.senderName)).toEqual(['Ana'])
  expect(vi.getTimerCount()).toBe(timersBefore)
})

it('a reconnect during a lookup starts no more calls and uses no answer of the old connection', async () => {
  const adapter = new SlackAdapter()
  await adapter.connect({ slackBotToken: 'xoxb-fixture' })
  const budget = newSlackUserLookupBudget()
  const lookup = adapter.lookUpNames({ userIds: MENTIONED, channelIds: [] }, budget)
  await settle()
  expect(held).toHaveLength(8)

  await adapter.connect({ slackBotToken: 'xoxb-fixture' })
  for (const call of held) call.answer(user(call.id))
  await settle()
  expect((await lookup).users.size).toBe(0)
  expect(held).toHaveLength(8)
  expect(budget).toEqual({ remaining: 42, stopped: false })

  // Nothing was kept: the new connection asks about the same person again.
  const next = adapter.lookUpNames(
    { userIds: [MENTIONED[0]!], channelIds: [] },
    newSlackUserLookupBudget()
  )
  await settle()
  expect(held).toHaveLength(9)
  held[8]!.answer(user(MENTIONED[0]!, 'Ana'))
  expect((await next).users).toEqual(new Map([[MENTIONED[0], 'Ana']]))
})
