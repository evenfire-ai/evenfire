/**
 * The character stop of a context read counts the text as it is sent, with its
 * mentions replaced, and a text that grows past the limit is cut. The mentions
 * of a message it leaves out are not listed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SLACK_CONTEXT_MAX_TEXT_CHARS } from '../slackContextRead'
import { MEMBER_IDS } from './fixtures/contextSendersAnswers'
import { namesReader } from './fixtures/slackNamesReader'
import { ROOT_TS, slackWorkspace, ts, user } from './fixtures/slackNamesWorkspace'

vi.mock('@slack/web-api', async () => {
  const { namesWebClient } = await import('./fixtures/slackNamesWorkspace')
  return { WebClient: vi.fn().mockImplementation(namesWebClient) }
})

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const MENTIONED_ID = 'U0MENTIONED'
const TOKEN = `<@${MENTIONED_ID}>`
/** 80 code points, 160 UTF-16 units, 320 bytes. */
const LONG_NAME = '😀'.repeat(80)
const LONE_SURROGATE = /\p{Cs}/u
/** Bytes of text mcp-host takes in one context. */
const HOST_MAX_TEXT_BYTES = 1_100_000

beforeEach(() => {
  slackWorkspace.reset()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => vi.restoreAllMocks())

function mentionedAs(name: string): void {
  slackWorkspace.usersInfo = async id => user(id, id === MENTIONED_ID ? name : `Name ${id}`)
}

function textBytes(messages: Array<{ text: string }>): number {
  return messages.reduce((sum, message) => sum + Buffer.byteLength(message.text), 0)
}

describe('the character stop', () => {
  it('texts that fit before replacement and not after: the oldest are left out and counted', async () => {
    mentionedAs(LONG_NAME)
    // 1,000 mentions: 13,000 characters as sent by Slack, 161,000 as shown.
    const text = TOKEN.repeat(1000)
    slackWorkspace.messages = [
      { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'root' },
      { ts: ts(1), user: MEMBER_IDS[1], text: `oldest ${text}` },
      { ts: ts(2), user: MEMBER_IDS[1], text: `older ${text}` },
      { ts: ts(3), user: MEMBER_IDS[1], text: `newest ${text}` },
    ]
    expect(3 * text.length).toBeLessThan(SLACK_CONTEXT_MAX_TEXT_CHARS)
    const { deliver } = await namesReader()

    const context = (await deliver())!.channelContext!

    expect(context.messages.map(message => message.ts)).toEqual([ROOT_TS, ts(3)])
    expect(context.messages[1]!.text === `newest ${`@${LONG_NAME}`.repeat(1000)}`).toBe(true)
    expect(context.omittedEarlier).toBe(2)
    expect(textBytes(context.messages)).toBeLessThan(HOST_MAX_TEXT_BYTES)
  })

  it('lists the mentions of the kept messages: the root, then newest first', async () => {
    mentionedAs(LONG_NAME)
    slackWorkspace.messages = [
      { ts: ROOT_TS, user: MEMBER_IDS[0], text: '<@U0PERSON001>' },
      { ts: ts(1), user: MEMBER_IDS[1], text: `<@U0PERSON004> ${TOKEN.repeat(2000)}` },
      { ts: ts(2), user: MEMBER_IDS[1], text: '<@U0PERSON003> <@U0PERSON002>' },
      { ts: ts(3), user: MEMBER_IDS[1], text: '<@U0PERSON002> <@U0PERSON001>' },
    ]
    const { deliver } = await namesReader()

    const context = (await deliver())!.channelContext!

    expect(context.messages.map(message => message.ts)).toEqual([ROOT_TS, ts(2), ts(3)])
    expect(context.omittedEarlier).toBe(1)
    expect(context.mentions).toEqual(
      [1, 2, 3].map(number => ({ kind: 'person', text: `@Name U0PERSON00${number}` }))
    )
  })

  it('texts that fit only after replacement are all kept', async () => {
    mentionedAs('Bo')
    const text = TOKEN.repeat(10_000)
    slackWorkspace.messages = [
      { ts: ROOT_TS, user: MEMBER_IDS[0], text: 'root' },
      ...[1, 2, 3].map(index => ({ ts: ts(index), user: MEMBER_IDS[1], text })),
    ]
    expect(3 * text.length).toBeGreaterThan(SLACK_CONTEXT_MAX_TEXT_CHARS)
    const { deliver } = await namesReader()

    const context = (await deliver())!.channelContext!

    expect(context.messages.slice(1).map(message => message.text === '@Bo'.repeat(10_000))).toEqual(
      [true, true, true]
    )
    expect(context.omittedEarlier).toBe(0)
  })

  it('a root whose mentions grow past the limit is cut between characters', async () => {
    mentionedAs(LONG_NAME)
    slackWorkspace.messages = [
      { ts: ROOT_TS, user: MEMBER_IDS[0], text: TOKEN.repeat(3427) },
      { ts: ts(1), user: MEMBER_IDS[1], text: 'a reply' },
    ]
    const { deliver } = await namesReader()

    const context = (await deliver())!.channelContext!

    const [root] = context.messages
    expect(root!.text.length).toBeLessThanOrEqual(SLACK_CONTEXT_MAX_TEXT_CHARS)
    expect(root!.text.length).toBeGreaterThan(SLACK_CONTEXT_MAX_TEXT_CHARS - 3)
    expect(root!.text.endsWith('😀 [cut]')).toBe(true)
    expect(LONE_SURROGATE.test(root!.text)).toBe(false)
    expect(context.messages.length + context.omittedEarlier).toBe(2)
    expect(textBytes(context.messages)).toBeLessThan(HOST_MAX_TEXT_BYTES)
  })

  it('an own text whose mentions grow past the limit is cut; its content is complete', async () => {
    mentionedAs(LONG_NAME)
    const content = `x${TOKEN.repeat(20_000)}`
    const { deliver } = await namesReader()

    const message = (await deliver({ content }))!

    expect(message.content === content).toBe(true)
    expect(message.readableContent!.length).toBeLessThanOrEqual(SLACK_CONTEXT_MAX_TEXT_CHARS)
    expect(message.readableContent!.endsWith(' [cut]')).toBe(true)
    expect(LONE_SURROGATE.test(message.readableContent!)).toBe(false)
  })

  it('a text over the limit that its names make shorter is not cut', async () => {
    mentionedAs('Bo')
    const plain = 'y'.repeat(SLACK_CONTEXT_MAX_TEXT_CHARS + 10)
    const { deliver } = await namesReader()

    const message = (await deliver({ content: `${TOKEN}${plain}` }))!

    expect(message.readableContent === `@Bo${plain}`).toBe(true)
  })
})
