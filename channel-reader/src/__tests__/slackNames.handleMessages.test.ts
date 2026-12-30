/**
 * What ChannelReader forwards for a Slack message: the sender's label, the text
 * with names and what each mention is, beside the unchanged `sender` and
 * `content`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { namesReader } from './fixtures/slackNamesReader'
import {
  CHANNEL_ID,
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

const SENDER_ID = 'U0MEMBER001'
const DIRECT_MESSAGE = {
  providerUserId: SENDER_ID,
  providerChannelId: 'D0DIRECT001',
  threadTs: null,
  mentionedTargetBot: false,
}

beforeEach(() => {
  slackWorkspace.reset()
  slackWorkspace.usersInfo = async id =>
    user(id, { [SENDER_ID]: 'Ana López', U0PERSON002: 'Bo' }[id] ?? `Name of ${id}`)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => vi.restoreAllMocks())

describe('the names of a forwarded Slack message', () => {
  it.each([false, true])(
    'a direct message is delivered with names (mentions the bot: %s)',
    async mentionedTargetBot => {
      const { deliver, contextSenders } = await namesReader()
      const content = 'ask <@U0PERSON002> in <#C0PUBLIC001>, not &lt;@U0PERSON002&gt;'

      const message = (await deliver({ ...DIRECT_MESSAGE, mentionedTargetBot, content }))!

      expect(message.sender).toBe(SENDER_ID)
      expect(message.content).toBe(content)
      expect(message.senderName).toBe('Ana López')
      expect(message.readableContent).toBe(
        'ask @Bo in #name-of-C0PUBLIC001, not &lt;@U0PERSON002&gt;'
      )
      expect(message.mentions).toEqual([
        { kind: 'person', text: '@Bo' },
        { kind: 'channel', text: '#name-of-C0PUBLIC001' },
      ])
      expect(message).not.toHaveProperty('channelContext')
      expect(slackWorkspace.asked('users.info')).toEqual([SENDER_ID, 'U0PERSON002'])
      expect(contextSenders).not.toHaveBeenCalled()
    }
  )

  it.each(['here', 'channel', 'everyone'])(
    '<!%s> is shown as people see it and is no one on the list',
    async code => {
      const { deliver } = await namesReader()

      const alone = (await deliver({ ...DIRECT_MESSAGE, content: `<!${code}> hello` }))!
      expect(alone.content).toBe(`<!${code}> hello`)
      expect(alone.readableContent).toBe(`@${code} hello`)
      expect(alone).not.toHaveProperty('mentions')

      const beside = (await deliver({
        ...DIRECT_MESSAGE,
        content: `<!${code}> ask <@U0PERSON002>`,
      }))!
      expect(beside.readableContent).toBe(`@${code} ask @Bo`)
      expect(beside.mentions).toEqual([{ kind: 'person', text: '@Bo' }])
      expect(slackWorkspace.asked('users.info')).toEqual([SENDER_ID, 'U0PERSON002'])
    }
  )

  it('a text without mentions is sent once', async () => {
    const { deliver } = await namesReader()
    const message = (await deliver({ ...DIRECT_MESSAGE, content: 'hello, U0PERSON002' }))!
    expect(message.senderName).toBe('Ana López')
    expect(message.content).toBe('hello, U0PERSON002')
    expect(message).not.toHaveProperty('readableContent')
    expect(message).not.toHaveProperty('mentions')
  })

  it('a top-level channel message that does not mention the bot has names and no context', async () => {
    slackWorkspace.channelsInfo = async id => channel(id, 'board-only', true)
    const { deliver } = await namesReader()
    const message = (await deliver({
      mentionedTargetBot: false,
      threadTs: null,
      content: 'see <#C0PRIVATE01> from <#C0FIXTURE>',
    }))!
    expect(message.senderName).toBe('Ana López')
    expect(message.readableContent).toBe('see a private channel from #board-only')
    expect(message.mentions).toEqual([
      { kind: 'channel', text: 'a private channel' },
      { kind: 'channel', text: '#board-only' },
    ])
    expect(message).not.toHaveProperty('channelContext')
  })

  const conversation = (flags: Record<string, unknown>) => async (id: string) => {
    const answer = channel(id, 'room')
    return { ...answer, channel: { ...answer.channel, ...flags } }
  }
  it.each([
    ['a public channel', conversation({}), { kind: 'channel', name: 'room' }],
    ['a private channel', conversation({ is_private: true }), { kind: 'channel', name: 'room' }],
    [
      'a group direct message, without the name Slack gives it',
      conversation({ name: 'mpdm-ana--bo--evenfire-1', is_private: true, is_mpim: true }),
      { kind: 'group_direct' },
    ],
  ])('says that a message was sent in %s', async (_name, channelsInfo, expected) => {
    slackWorkspace.channelsInfo = channelsInfo
    const { deliver } = await namesReader()
    for (const mentionedTargetBot of [false, true]) {
      const message = (await deliver({ mentionedTargetBot, content: 'hello' }))!
      expect(message.channelConversation).toEqual(expected)
      expect(JSON.stringify(message.channelConversation)).not.toContain('mpdm')
    }
    expect(slackWorkspace.asked('conversations.info')).toEqual([CHANNEL_ID])
  })

  it.each([
    ['has no name', conversation({ name: undefined })],
    ['is not found', () => Promise.reject(platformError('channel_not_found'))],
    ['is not answered about', () => Promise.reject(platformError('missing_scope'))],
  ])('says nothing about a channel that %s', async (_name, channelsInfo) => {
    slackWorkspace.channelsInfo = channelsInfo
    const { deliver } = await namesReader()
    const message = (await deliver({ mentionedTargetBot: false, content: 'hello' }))!
    expect(message.senderName).toBe('Ana López')
    expect(message).not.toHaveProperty('channelConversation')
    expect(slackWorkspace.asked('conversations.info')).toEqual([CHANNEL_ID])
  })

  it('a 1:1 direct message is known without a call', async () => {
    const { deliver } = await namesReader()
    const message = (await deliver({ ...DIRECT_MESSAGE, content: 'hello' }))!
    expect(message.channelConversation).toEqual({ kind: 'direct' })
    expect(slackWorkspace.asked('users.info')).toEqual([SENDER_ID])
    expect(slackWorkspace.asked('conversations.info')).toEqual([])
  })

  it('60 mentions make 50 users.info calls, the sender first', async () => {
    const ids = Array.from({ length: 60 }, (_, index) => `U0MANY${100 + index}`)
    const { deliver } = await namesReader()

    const message = (await deliver({
      ...DIRECT_MESSAGE,
      content: ids.map(id => `<@${id}>`).join(' '),
    }))!

    expect(slackWorkspace.asked('users.info', NAME_CLIENT)).toEqual([
      SENDER_ID,
      ...ids.slice(0, 49),
    ])
    expect(slackWorkspace.asked('users.info', READ_CLIENT)).toEqual([])
    const shown = message.readableContent!.split(' @')
    expect(shown[0]).toBe('@Name of U0MANY100')
    expect(shown[48]).toBe('Name of U0MANY148')
    expect(shown[49]).toBe('unnamed account')
    expect(shown[59]).toBe('unnamed account (11)')
  })
})
