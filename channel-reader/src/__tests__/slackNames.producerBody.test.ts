/**
 * The name fields of one mention in a thread and what each mention is, as the
 * real SlackAdapter, context read, ChannelReader and RPCClient put them on the
 * wire to mcp-host.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RPCClient } from '../rpcClient'
import { RECORDED_NAMED_DELIVERY } from './fixtures/channelContextBody'
import {
  ALLOWLISTED_BOT_ID,
  MEMBER_IDS,
  NON_MEMBER_ID,
  THIS_BOT_ID,
} from './fixtures/contextSendersAnswers'
import { namesReader } from './fixtures/slackNamesReader'
import {
  NAME_CLIENT,
  READ_CLIENT,
  channel,
  platformError,
  slackWorkspace,
  user,
} from './fixtures/slackNamesWorkspace'

vi.mock('@slack/web-api', async () => {
  const { namesWebClient } = await import('./fixtures/slackNamesWorkspace')
  return { WebClient: vi.fn().mockImplementation(namesWebClient) }
})

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const CHANNEL_ID = 'C0CONTEXT'
const PUBLIC_ID = 'C0GENERAL01'
const PRIVATE_ID = 'C0BOARD0001'
const FULL_MEMBER_ID = 'U0FULLMEM01'
const GONE_ID = 'U0GONE00001'

beforeEach(() => {
  slackWorkspace.reset()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('a thread read carries every author by name', async () => {
  const displayNames: Record<string, string> = {
    [MEMBER_IDS[0]]: 'Ana',
    [MEMBER_IDS[1]]: 'Bo',
    [MEMBER_IDS[2]]: 'Ana',
    [FULL_MEMBER_ID]: 'Ana',
    [NON_MEMBER_ID]: 'Gus',
    [THIS_BOT_ID]: 'Evenfire',
  }
  slackWorkspace.usersInfo = async id => {
    if (id === GONE_ID) throw platformError('user_not_found')
    const name = displayNames[id]
    if (!name) throw new Error(`users.info stub: unexpected lookup of ${id}`)
    return user(id, name, id === NON_MEMBER_ID ? { is_restricted: true } : {})
  }
  slackWorkspace.channelsInfo = async id =>
    ({
      [CHANNEL_ID]: channel(CHANNEL_ID, 'deploys', true),
      [PUBLIC_ID]: channel(PUBLIC_ID, 'general'),
      [PRIVATE_ID]: channel(PRIVATE_ID, 'board-only', true),
    })[id]
  slackWorkspace.messages = [
    {
      ts: '1765000000.000100',
      user: MEMBER_IDS[0],
      text: `<@${MEMBER_IDS[1]}> can you check the deploy? See <#${PUBLIC_ID}> and <#${PRIVATE_ID}>, cc <!subteam^S0GROUP0001|@ops>`,
    },
    { ts: '1765000005.000200', user: THIS_BOT_ID, bot_id: 'B0T', text: `I asked <@${GONE_ID}>.` },
    { ts: '1765000010.000300', user: MEMBER_IDS[1] },
    {
      ts: '1765000011.000330',
      user: FULL_MEMBER_ID,
      text: `It is here: <https://example.slack.com/archives/${CHANNEL_ID}/p1765000005000200>`,
    },
    {
      ts: '1765000011.000340',
      user: NON_MEMBER_ID,
      text: `outsider text with <@${ALLOWLISTED_BOT_ID}>`,
    },
  ]
  slackWorkspace.selfUserId = THIS_BOT_ID
  const { deliver, contextSenders } = await namesReader()

  const message = await deliver({
    content: RECORDED_NAMED_DELIVERY.content,
    providerUserId: MEMBER_IDS[2],
    providerChannelId: CHANNEL_ID,
    providerMessageTs: '1765000015.000400',
    threadTs: '1765000000.000100',
  })
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response(JSON.stringify({ success: true, status: 'completed', response: 'ok' }))
  )
  vi.stubGlobal('fetch', fetchMock)
  await new RPCClient('http://mcp-host.test').sendMessage(message!)

  expect(contextSenders).toHaveBeenCalledTimes(1)
  // Account checks on the read client; names on their own, and only for the ids
  // the account checks did not answer: the sender, the message's own mentions,
  // the authors, then the mentions of the texts read. The excluded message is
  // not scanned.
  expect(slackWorkspace.asked('users.info', READ_CLIENT).sort()).toEqual(
    [FULL_MEMBER_ID, NON_MEMBER_ID].sort()
  )
  expect(slackWorkspace.asked('users.info', NAME_CLIENT)).toEqual([
    MEMBER_IDS[2],
    THIS_BOT_ID,
    MEMBER_IDS[0],
    MEMBER_IDS[1],
    GONE_ID,
  ])
  expect(slackWorkspace.asked('conversations.info')).toEqual([CHANNEL_ID, PUBLIC_ID, PRIVATE_ID])

  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
  expect(url).toBe('http://mcp-host.test/v1/runtime/messages')
  const {
    channelConversation,
    sender,
    senderName,
    content,
    readableContent,
    mentions,
    channelContext,
  } = JSON.parse(String(init.body)) as Record<string, unknown>
  expect({
    sender,
    senderName,
    content,
    readableContent,
    mentions,
    channelConversation,
    channelContext,
  }).toStrictEqual(RECORDED_NAMED_DELIVERY)
  const shown = JSON.stringify([
    senderName,
    readableContent,
    RECORDED_NAMED_DELIVERY.channelContext.messages.map(entry => [entry.authorName, entry.text]),
  ])
  expect(shown).toContain(`/archives/${CHANNEL_ID}/`)
  expect(shown).not.toMatch(/<[@#!]/)
  expect(shown).not.toMatch(/U0[A-Z0-9]{5,}/)
})
