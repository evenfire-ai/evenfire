/**
 * What ChannelReader forwards for a Slack message: the sender's label, the text
 * with names and what each mention is, beside the unchanged `sender` and
 * `content`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { namesReader } from './fixtures/slackNamesReader'
import {
  NAME_CLIENT,
  READ_CLIENT,
  channel,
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

  it('a text without mentions is sent once', async () => {
    const { deliver } = await namesReader()
    const message = (await deliver({ ...DIRECT_MESSAGE, content: 'hello, U0PERSON002' }))!
    expect(message.senderName).toBe('Ana López')
    expect(message.content).toBe('hello, U0PERSON002')
    expect(message).not.toHaveProperty('readableContent')
    expect(message).not.toHaveProperty('mentions')
  })

  it('a channel message that does not mention the bot has names and no context', async () => {
    slackWorkspace.channelsInfo = async id => channel(id, 'board-only', true)
    const { deliver } = await namesReader()
    const message = (await deliver({
      mentionedTargetBot: false,
      content: 'see <#C0FIXTURE>',
    }))!
    expect(message.senderName).toBe('Ana López')
    expect(message.readableContent).toBe('see a private channel')
    expect(message.mentions).toEqual([{ kind: 'channel', text: 'a private channel' }])
    expect(message).not.toHaveProperty('channelContext')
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
