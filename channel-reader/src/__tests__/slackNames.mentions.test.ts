/**
 * Slack's mention tokens in a text: which ones are found, and the text each one
 * is replaced with.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SlackAdapter } from '../channels/slack'
import {
  type SlackChannelNameFact,
  SlackDeliveryNames,
  nameSlackDelivery,
  newSlackUserLookupBudget,
  slackMentionedIds,
} from '../slackNames'

const slack = vi.hoisted(() => ({ channel: undefined as unknown, asked: [] as string[] }))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    return {
      auth: { test: async () => ({ ok: true, user: 'bot', team_id: 'T0WORKSPACE' }) },
      conversations: {
        info: async ({ channel }: { channel: string }) => {
          slack.asked.push(channel)
          if (slack.channel instanceof Error) throw slack.channel
          return { ok: true, channel: slack.channel }
        },
      },
    }
  }),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const USERS = new Map<string, string | null>([
  ['U0PERSON001', 'Ana López'],
  ['U0PERSON002', 'Bo'],
  ['W0PERSON003', 'Cleo'],
  // What a name like `<@U0PERSON001>` is after normalization.
  ['U0TOKEN0001', '@U0PERSON001'],
  ['U0LIKEID001', 'U2ABC'],
  ['U0NONAME001', null],
])

const READ_CHANNEL = 'C0READ00001'
const CHANNELS = new Map<string, SlackChannelNameFact>([
  [READ_CHANNEL, { name: 'planning', isPrivate: true }],
  ['C0PUBLIC001', { name: 'general', isPrivate: false }],
  ['C0PRIVATE01', { name: 'board-only', isPrivate: true }],
  ['C0HIDDEN001', { name: null, isPrivate: true }],
  ['C0NONAME001', { name: null, isPrivate: false }],
])

function replace(
  text: string,
  options: { readChannelId?: string | null; channels?: Map<string, SlackChannelNameFact> } = {}
): string {
  const names = new SlackDeliveryNames(
    slackMentionedIds([text]).userIds,
    { users: USERS, channels: options.channels ?? CHANNELS },
    options.readChannelId === undefined ? READ_CHANNEL : options.readChannelId
  )
  return names.replaceMentions(text)
}

const REPLACED: Array<[string, string, string]> = [
  ['a person', 'ask <@U0PERSON001> now', 'ask @Ana López now'],
  ['a person with a label Slack put there', '<@U0PERSON001|old>', '@Ana López'],
  ['an enterprise id', '<@W0PERSON003>', '@Cleo'],
  ['the same person twice', '<@U0PERSON002> <@U0PERSON002>', '@Bo @Bo'],
  ['Slackbot', '<@USLACKBOT>', '@Slackbot'],
  ['a person without a name', '<@U0NONAME001>', '@unnamed account'],
  ['a person nobody answered about', '<@U0UNKNOWN01>', '@unnamed account'],
  ['a name shaped like a mention', '<@U0TOKEN0001>', '@@U0PERSON001'],
  ['a labelled channel', '<#C0PRIVATE01|general>', '#general'],
  ['a channel label with invisible characters', '<#C0PRIVATE01|gen\u200beral\n>', '#general'],
  ['a public channel', '<#C0PUBLIC001>', '#general'],
  ['a public channel with an empty label', '<#C0PUBLIC001|>', '#general'],
  ['the channel being read', '<#C0READ00001>', '#planning'],
  ['another private channel', '<#C0PRIVATE01|>', 'a private channel'],
  ['a channel Slack does not show', '<#C0HIDDEN001>', 'a private channel'],
  ['a public channel without a name', '<#C0NONAME001>', 'a channel'],
  ['a channel nobody answered about', '<#C0UNKNOWN01>', 'a channel'],
  ['a user group with a label', '<!subteam^S0GROUP0001|@ops>', '@ops'],
  ['a user group with a label without @', '<!subteam^S0GROUP0001|ops>', '@ops'],
  ['a user group without a label', '<!subteam^S0GROUP0001>', 'a group'],
  ['a user group with an empty label', '<!subteam^S0GROUP0001|@>', 'a group'],
  [
    'a token nested in a label: the outer code stays (known gap)',
    '<@U0PERSON001|x <@U0PERSON002> y>',
    '<@U0PERSON001|x @Bo y>',
  ],
  [
    'brackets around a token of a person named like an id (known gap)',
    '<<@U0LIKEID001>>',
    '<@U2ABC>',
  ],
]

const UNCHANGED: Array<[string, string]> = [
  ['here, channel and everyone', '<!here> <!channel> <!everyone>'],
  ['a date', '<!date^1392734382^Posted {date_num}|Posted 2014-02-18>'],
  ['a link', '<https://example.com/a?b=c|the page>'],
  ['a permalink with a channel id', '<https://example.slack.com/archives/C0PUBLIC001/p1>'],
  ['HTML entities', 'a &amp; b &lt;c&gt;'],
  // A person who types the characters of a token: Slack escapes the brackets.
  ['a typed token', '&lt;@U0PERSON001&gt;'],
  ['an id as plain text', 'U0PERSON001 in C0PUBLIC001'],
  ['an unclosed mention', 'hello <@U0PERSON001'],
  ['an unclosed label', 'hello <@U0PERSON001|ana'],
  ['a lower-case id', '<@u0person001>'],
  ['an id of 31 characters', `<@U${'A'.repeat(30)}>`],
  ['an opening without an id', '<@> <@|x> <#> <!subteam^>'],
  ['a user id in a channel token', '<#U0PERSON001>'],
]

describe('Slack mention tokens', () => {
  it.each(REPLACED)('%s', (_name, text, expected) => {
    expect(replace(text)).toBe(expected)
  })

  it.each(UNCHANGED)('%s stays as Slack sent it', (_name, text) => {
    // The mention beside it is replaced: the replacement ran on this text.
    expect(replace(`${text} <@U0PERSON002>`)).toBe(`${text} @Bo`)
    expect(slackMentionedIds([text])).toEqual({ userIds: [], channelIds: [] })
  })

  it('the name of a private channel is shown only in its own read', () => {
    expect(replace('<#C0READ00001>', { readChannelId: READ_CHANNEL })).toBe('#planning')
    expect(replace('<#C0READ00001>', { readChannelId: 'C0PUBLIC001' })).toBe('a private channel')
    expect(replace('<#C0READ00001>', { readChannelId: null })).toBe('a private channel')
  })

  it('the channel being read has no name of its own', () => {
    const text = `<#${READ_CHANNEL}>`
    const fact = (isPrivate: boolean) => new Map([[READ_CHANNEL, { name: null, isPrivate }]])
    expect(replace(text, { channels: fact(false) })).toBe('a channel')
    expect(replace(text, { channels: fact(true) })).toBe('a private channel')
  })

  it('an id of 30 characters is a token', () => {
    const id = `U${'A'.repeat(29)}`
    expect(slackMentionedIds([`<@${id}>`]).userIds).toEqual([id])
    expect(replace(`<@${id}>`)).toBe('@unnamed account')
  })

  it('finds each id once, in the order of the texts', () => {
    expect(
      slackMentionedIds([
        '<@U0PERSON002> <#C0PUBLIC001>',
        '<@U0PERSON001> <@U0PERSON002|bo> <#C0READ00001> <#C0PUBLIC001|general> <!subteam^S0GROUP0001>',
      ])
    ).toEqual({
      userIds: ['U0PERSON002', 'U0PERSON001'],
      channelIds: ['C0PUBLIC001', 'C0READ00001'],
    })
  })

  it('asks for a channel only when one of its tokens has no label to show', () => {
    expect(
      slackMentionedIds([
        '<#C0PRIVATE01|board-only> <#C0NONAME001|\u200b> <#C0PUBLIC001|general>',
        '<#C0HIDDEN001|> <#C0PUBLIC001>',
      ]).channelIds
    ).toEqual(['C0NONAME001', 'C0HIDDEN001', 'C0PUBLIC001'])
  })

  it('scans 10,000 unclosed openings in linear time', () => {
    const text = `${'<@U1|'.repeat(10_000)}<@U0PERSON002>`
    const startedAt = performance.now()
    const readable = replace(text)
    expect(performance.now() - startedAt).toBeLessThan(200)
    expect(readable.endsWith('<@U1|@Bo')).toBe(true)
  })
})

describe('what conversations.info says about a mentioned channel', () => {
  const PUBLIC_FLAGS = { is_private: false, is_group: false, is_im: false, is_mpim: false }

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['every flag false', PUBLIC_FLAGS, '#general'],
    ['only is_private, false', { is_private: false }, '#general'],
    ['is_private true', { ...PUBLIC_FLAGS, is_private: true }, 'a private channel'],
    ['is_private missing', { is_group: false }, 'a private channel'],
    ['is_private null', { is_private: null }, 'a private channel'],
    ['is_private a string', { is_private: 'false' }, 'a private channel'],
    ['is_group true', { ...PUBLIC_FLAGS, is_group: true }, 'a private channel'],
    ['is_im true', { ...PUBLIC_FLAGS, is_im: true }, 'a private channel'],
    ['is_mpim true', { ...PUBLIC_FLAGS, is_mpim: true }, 'a private channel'],
    ['is_group not a boolean', { ...PUBLIC_FLAGS, is_group: 0 }, 'a private channel'],
  ])('%s', async (_name, flags, expected) => {
    slack.asked.length = 0
    slack.channel = { id: 'C0PUBLIC001', name: 'general', ...flags }
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
    const facts = await adapter.lookUpNames(
      { userIds: [], channelIds: ['C0PUBLIC001'] },
      newSlackUserLookupBudget()
    )
    expect(slack.asked).toEqual(['C0PUBLIC001'])
    const names = new SlackDeliveryNames([], facts, null)
    expect(names.replaceMentions('see <#C0PUBLIC001>')).toBe(`see ${expected}`)
  })

  it('a channel Slack does not find is a private one, and its answer is kept', async () => {
    slack.asked.length = 0
    slack.channel = Object.assign(new Error('An API error occurred: channel_not_found'), {
      code: 'slack_webapi_platform_error',
      data: { ok: false, error: 'channel_not_found' },
    })
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
    for (let read = 0; read < 2; read += 1) {
      const facts = await adapter.lookUpNames(
        { userIds: [], channelIds: ['C0PUBLIC001'] },
        newSlackUserLookupBudget()
      )
      const names = new SlackDeliveryNames([], facts, null)
      expect(names.replaceMentions('<#C0PUBLIC001>')).toBe('a private channel')
    }
    expect(slack.asked).toEqual(['C0PUBLIC001'])
  })

  it('labelled channels take no call from a channel without a label', async () => {
    slack.asked.length = 0
    slack.channel = { id: 'C0PUBLIC001', name: 'general', ...PUBLIC_FLAGS }
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
    const rooms = Array.from({ length: 10 }, (_, n) => n)
    const text = `${rooms.map(n => `<#C0LABEL00${n}|room-${n}>`).join(' ')} <#C0PUBLIC001>`
    const names = await nameSlackDelivery(
      { senderId: 'USLACKBOT', authorIds: [], texts: [text], readChannelId: null },
      adapter.lookUpNames.bind(adapter),
      newSlackUserLookupBudget()
    )
    expect(slack.asked).toEqual(['C0PUBLIC001'])
    expect(names.replaceMentions(text)).toBe(`${rooms.map(n => `#room-${n}`).join(' ')} #general`)
  })

  it('a name kept from its own read stays private elsewhere, and shows for 24 h after it turns private', async () => {
    const start = 1_700_000_000_000
    const ttl = 24 * 60 * 60_000
    vi.useFakeTimers({ toFake: ['Date'], now: start })
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
    const shown = async (channelId: string, readChannelId: string | null) => {
      const facts = await adapter.lookUpNames(
        { userIds: [], channelIds: [channelId] },
        newSlackUserLookupBudget()
      )
      return new SlackDeliveryNames([], facts, readChannelId).replaceMentions(`<#${channelId}>`)
    }
    slack.asked.length = 0
    slack.channel = { name: 'board-only', ...PUBLIC_FLAGS, is_private: true }
    expect(await shown('C0PRIVATE01', 'C0PRIVATE01')).toBe('#board-only')
    expect(await shown('C0PRIVATE01', 'C0PUBLIC001')).toBe('a private channel')
    slack.channel = { name: 'general', ...PUBLIC_FLAGS }
    expect(await shown('C0PUBLIC001', null)).toBe('#general')
    slack.channel = { name: 'general', ...PUBLIC_FLAGS, is_private: true }
    expect(await shown('C0PUBLIC001', null)).toBe('#general')
    expect(slack.asked).toEqual(['C0PRIVATE01', 'C0PUBLIC001'])
    vi.setSystemTime(start + ttl - 1)
    expect(await shown('C0PUBLIC001', null)).toBe('#general')
    expect(slack.asked).toEqual(['C0PRIVATE01', 'C0PUBLIC001'])
    vi.setSystemTime(start + ttl)
    expect(await shown('C0PUBLIC001', null)).toBe('a private channel')
    expect(slack.asked).toEqual(['C0PRIVATE01', 'C0PUBLIC001', 'C0PUBLIC001'])
  })
})

type MentionCase = { name: string; text: string; mentionedUserIds: string[] }

const SHARED = JSON.parse(
  readFileSync(path.join(__dirname, '../../../tests/contracts/slack-mention-cases.json'), 'utf8')
) as MentionCase[]

/**
 * The rows where a second token opens inside a label. The approval reader lets
 * a label hold `<` and finds both ids; here only the inner token is one, and the
 * outer code stays in the text.
 */
const NESTED_IN_LABEL: Record<string, string[]> = {
  "a label closed by a later mention's >": ['U0BOTB00002'],
  'a mention nested in a closed label': ['U0BOTB00002'],
  'an open label, then a plain mention of another id that closes it': ['U0BOTB00002'],
}

describe("the approval reader's shared mention table", () => {
  it('has every row the exceptions name', () => {
    expect(SHARED.length).toBeGreaterThan(30)
    expect(SHARED.map(row => row.name)).toEqual(
      expect.arrayContaining(Object.keys(NESTED_IN_LABEL))
    )
  })

  it.each(SHARED)('$name', ({ name, text, mentionedUserIds }) => {
    expect(slackMentionedIds([text]).userIds).toEqual(NESTED_IN_LABEL[name] ?? mentionedUserIds)
  })
})
