/**
 * Names never change who a context read includes: for each outcome of the
 * account checks, the included messages and the count of the others are the
 * same whatever the name lookup answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ALLOWLISTED_BOT_ID, MEMBER_IDS, THIS_BOT_ID } from './fixtures/contextSendersAnswers'
import { namesReader } from './fixtures/slackNamesReader'
import {
  NAME_CLIENT,
  READ_CLIENT,
  ROOT_TS,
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

const CHECKED_ID = 'U0CHECKED01'
const TIMEOUT = Object.assign(new Error('A request error occurred: timeout'), {
  code: 'slack_webapi_request_error',
})
const RATE_LIMITED = Object.assign(new Error('A rate-limit has been reached'), {
  code: 'slack_webapi_rate_limited_error',
  retryAfter: 30,
})
const HTTP_500 = Object.assign(new Error('An HTTP protocol error occurred: statusCode = 500'), {
  code: 'slack_webapi_http_error',
  statusCode: 500,
})

/** Reference written without names: linked people and listed bots, and a checked full member. */
function expectedMessages(checkedIsIncluded: boolean) {
  return [
    [ROOT_TS, 'member', MEMBER_IDS[1]],
    [ts(1), 'this_bot', THIS_BOT_ID],
    [ts(2), 'external_bot', ALLOWLISTED_BOT_ID],
    ...(checkedIsIncluded ? [[ts(3), 'workspace_member', CHECKED_ID]] : []),
  ]
}

const NAME_ANSWERS: Array<[string, (id: string) => Promise<unknown>]> = [
  ['every name', async id => user(id)],
  ['one name for everybody', async id => user(id, 'Ana')],
  ['no name', async id => user(id, null)],
  [
    'user_not_found',
    async () => {
      throw platformError('user_not_found')
    },
  ],
  [
    'a rate limit',
    async () => {
      throw RATE_LIMITED
    },
  ],
]

beforeEach(() => {
  slackWorkspace.reset()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  slackWorkspace.messages = [
    { ts: ROOT_TS, user: MEMBER_IDS[1], text: `root for <@${CHECKED_ID}>` },
    { ts: ts(1), user: THIS_BOT_ID, bot_id: 'B0T', text: 'from this bot' },
    { ts: ts(2), user: ALLOWLISTED_BOT_ID, bot_id: 'B0EXT', text: 'from a listed bot' },
    { ts: ts(3), user: CHECKED_ID, text: 'from the checked person' },
    { ts: ts(4), text: 'from nobody' },
  ]
})

afterEach(() => vi.restoreAllMocks())

describe('names never change who is included', () => {
  it.each<[string, () => unknown, boolean]>([
    ['a full member', () => user(CHECKED_ID), true],
    ['a guest', () => user(CHECKED_ID, 'Gus', { is_restricted: true }), false],
    ['a single-channel guest', () => user(CHECKED_ID, 'Gus', { is_ultra_restricted: true }), false],
    ['another workspace', () => user(CHECKED_ID, 'Gus', { team_id: 'T0OTHERTEAM' }), false],
    ['a deleted user', () => user(CHECKED_ID, 'Gus', { deleted: true }), false],
    ['a bot', () => user(CHECKED_ID, 'Gus', { is_bot: true }), false],
    ['user_not_found', () => platformError('user_not_found'), false],
    ['user_not_visible', () => platformError('user_not_visible'), false],
    ['a timeout', () => TIMEOUT, false],
    ['a rate limit', () => RATE_LIMITED, false],
    ['a 5xx', () => HTTP_500, false],
  ])('account check: %s', async (_outcome, account, checkedIsIncluded) => {
    for (const [names, answer] of NAME_ANSWERS) {
      slackWorkspace.built = 0
      slackWorkspace.calls = []
      slackWorkspace.usersInfo = async (id, client) => {
        if (client !== READ_CLIENT) return answer(id)
        const outcome = account()
        if (outcome instanceof Error) throw outcome
        return outcome
      }
      const { deliver } = await namesReader()

      const context = (await deliver())!.channelContext!

      expect(slackWorkspace.asked('users.info', READ_CLIENT), names).toEqual([CHECKED_ID])
      expect(
        context.messages.map(message => [message.ts, message.author, message.authorId]),
        names
      ).toEqual(expectedMessages(checkedIsIncluded))
      expect(context.omittedOutside, names).toBe(checkedIsIncluded ? 1 : 2)
      expect(context.omittedEarlier, names).toBe(0)
      const labels = context.messages.map(message => message.authorName)
      expect(new Set(labels).size, names).toBe(labels.length)
    }
  })

  it.each([
    ['a missing scope', () => platformError('missing_scope')],
    ['an answer without a user object', () => ({ ok: true })],
  ])('account check: %s fails the read and asks no name', async (_outcome, account) => {
    slackWorkspace.usersInfo = async () => {
      const outcome = account()
      if (outcome instanceof Error) throw outcome
      return outcome
    }
    const { deliver, reader } = await namesReader()
    const reply = vi.spyOn(reader, 'sendReply')

    expect(await deliver()).toBeNull()

    expect(slackWorkspace.asked('users.info', READ_CLIENT)).toEqual([CHECKED_ID])
    expect(slackWorkspace.asked('users.info', NAME_CLIENT)).toEqual([])
    expect(reply).toHaveBeenCalledTimes(1)
  })
})
