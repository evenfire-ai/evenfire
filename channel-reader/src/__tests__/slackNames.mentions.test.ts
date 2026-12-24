/**
 * Slack's mention tokens in a text: which ones are found, the text each one is
 * replaced with, and what each one is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SlackAdapter } from '../channels/slack'
import {
  SLACK_MENTIONS_MAX,
  type SlackChannelNameFact,
  SlackDeliveryNames,
  type SlackMention,
  nameSlackDelivery,
  newSlackUserLookupBudget,
  slackMentionedIds,
} from '../slackNames'

const slack = vi.hoisted(() => ({
  channel: undefined as unknown,
  /** Answers of `users.info`, by id; an error is thrown. */
  users: new Map<string, unknown>(),
  /** The `user_id` of the `auth.test` answer. */
  selfUserId: undefined as string | undefined,
  asked: [] as string[],
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    return {
      auth: {
        test: async () => ({
          ok: true,
          user: 'bot',
          team_id: 'T0WORKSPACE',
          user_id: slack.selfUserId,
        }),
      },
      users: {
        info: async ({ user }: { user: string }) => {
          slack.asked.push(user)
          const answer = slack.users.get(user)
          if (answer === undefined) throw new Error(`users.info stub: no answer for ${user}`)
          if (answer instanceof Error) throw answer
          return { ok: true, user: answer }
        },
      },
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
const DIRECT_MESSAGE = 'D0DIRECT001'
const CHANNELS = new Map<string, SlackChannelNameFact>([
  [READ_CHANNEL, { name: 'planning', isPrivate: true, isGroupDirect: false }],
  ['C0PUBLIC001', { name: 'general', isPrivate: false, isGroupDirect: false }],
  ['C0PRIVATE01', { name: 'board-only', isPrivate: true, isGroupDirect: false }],
  ['C0HIDDEN001', { name: null, isPrivate: true, isGroupDirect: false }],
  ['C0NONAME001', { name: null, isPrivate: false, isGroupDirect: false }],
])

function replace(
  text: string,
  options: { conversationId?: string; channels?: Map<string, SlackChannelNameFact> } = {}
): string {
  const names = new SlackDeliveryNames(
    slackMentionedIds([text]).userIds,
    {
      users: USERS,
      userKinds: new Map(),
      channels: options.channels ?? CHANNELS,
      selfUserId: null,
    },
    options.conversationId ?? READ_CHANNEL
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
  ['here, channel and everyone', '<!here> <!channel> <!everyone>', '@here @channel @everyone'],
  ['here with a label, which is not shown', '<!here|@Bo> x', '@here x'],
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
  ['another command with a bang', '<!other> <!here2> <!Here> <!channel^x>'],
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

  it('the name of a private channel is shown only to a message sent in it', () => {
    expect(replace('<#C0READ00001>', { conversationId: READ_CHANNEL })).toBe('#planning')
    expect(replace('<#C0READ00001>', { conversationId: 'C0PUBLIC001' })).toBe('a private channel')
    expect(replace('<#C0READ00001>', { conversationId: DIRECT_MESSAGE })).toBe('a private channel')
  })

  it('the channel being read has no name of its own', () => {
    const text = `<#${READ_CHANNEL}>`
    const fact = (isPrivate: boolean) =>
      new Map([[READ_CHANNEL, { name: null, isPrivate, isGroupDirect: false }]])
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
    const names = new SlackDeliveryNames([], facts, DIRECT_MESSAGE)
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
      const names = new SlackDeliveryNames([], facts, DIRECT_MESSAGE)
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
      { senderId: 'USLACKBOT', authorIds: [], texts: [text], conversationId: DIRECT_MESSAGE },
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
    const shown = async (channelId: string, conversationId: string) => {
      const facts = await adapter.lookUpNames(
        { userIds: [], channelIds: [channelId] },
        newSlackUserLookupBudget()
      )
      return new SlackDeliveryNames([], facts, conversationId).replaceMentions(`<#${channelId}>`)
    }
    slack.asked.length = 0
    slack.channel = { name: 'board-only', ...PUBLIC_FLAGS, is_private: true }
    expect(await shown('C0PRIVATE01', 'C0PRIVATE01')).toBe('#board-only')
    expect(await shown('C0PRIVATE01', 'C0PUBLIC001')).toBe('a private channel')
    slack.channel = { name: 'general', ...PUBLIC_FLAGS }
    expect(await shown('C0PUBLIC001', DIRECT_MESSAGE)).toBe('#general')
    slack.channel = { name: 'general', ...PUBLIC_FLAGS, is_private: true }
    expect(await shown('C0PUBLIC001', DIRECT_MESSAGE)).toBe('#general')
    expect(slack.asked).toEqual(['C0PRIVATE01', 'C0PUBLIC001'])
    vi.setSystemTime(start + ttl - 1)
    expect(await shown('C0PUBLIC001', DIRECT_MESSAGE)).toBe('#general')
    expect(slack.asked).toEqual(['C0PRIVATE01', 'C0PUBLIC001'])
    vi.setSystemTime(start + ttl)
    expect(await shown('C0PUBLIC001', DIRECT_MESSAGE)).toBe('a private channel')
    expect(slack.asked).toEqual(['C0PRIVATE01', 'C0PUBLIC001', 'C0PUBLIC001'])
  })
})

describe('what each replaced mention is', () => {
  const SELF_ID = 'U0SELF00001'
  const notShown = (error: string) =>
    Object.assign(new Error(`An API error occurred: ${error}`), {
      code: 'slack_webapi_platform_error',
      data: { ok: false, error },
    })
  const account = (name: string, flags: Record<string, unknown>) => ({
    profile: { display_name: name },
    ...flags,
  })
  const ACCOUNTS: Array<[string, unknown]> = [
    ['U0PERSON001', account('Ana', { is_bot: false })],
    ['U0PERSON002', account('Bo', { is_bot: false })],
    ['U0PERSON003', account('Ana', { is_bot: false })],
    ['U0PERSONOPS', account('ops', { is_bot: false })],
    ['U0NONAME001', account('', { is_bot: false })],
    ['U0APP000001', account('Status', { is_bot: true })],
    [SELF_ID, account('Evenfire', { is_bot: true })],
    ['U0NOFLAG001', account('Cleo', {})],
    ['U0BADFLAG01', account('Dan', { is_bot: 'false' })],
    ['U0NULLFLAG1', account('Eve', { is_bot: null })],
    ['U0GONE00001', notShown('user_not_found')],
    ['U0HIDDEN001', notShown('user_not_visible')],
  ]

  beforeEach(() => {
    slack.asked.length = 0
    slack.users = new Map(ACCOUNTS)
    slack.selfUserId = SELF_ID
    slack.channel = { name: 'general', is_private: false }
  })

  /** The names of one delivery, asked through the real adapter. Slackbot is never looked up. */
  async function namesOf(texts: string[], conversationId = DIRECT_MESSAGE) {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
    return nameSlackDelivery(
      { senderId: 'USLACKBOT', authorIds: [], texts, conversationId },
      adapter.lookUpNames.bind(adapter),
      newSlackUserLookupBudget()
    )
  }

  const KINDS: Array<[string, string, string, SlackMention[]]> = [
    ['a person', '<@U0PERSON001>', '@Ana', [{ kind: 'person', text: '@Ana' }]],
    ['a bot', '<@U0APP000001>', '@Status', [{ kind: 'bot', text: '@Status' }]],
    ['this bot', `<@${SELF_ID}>`, '@Evenfire', [{ kind: 'self', text: '@Evenfire' }]],
    ['Slackbot', '<@USLACKBOT>', '@Slackbot', [{ kind: 'bot', text: '@Slackbot' }]],
    [
      'a person without a name',
      '<@U0NONAME001>',
      '@unnamed account',
      [{ kind: 'person', text: '@unnamed account' }],
    ],
    ['no is_bot in the answer', '<@U0NOFLAG001>', '@Cleo', [{ kind: 'unknown', text: '@Cleo' }]],
    ['is_bot a string', '<@U0BADFLAG01>', '@Dan', [{ kind: 'unknown', text: '@Dan' }]],
    ['is_bot null', '<@U0NULLFLAG1>', '@Eve', [{ kind: 'unknown', text: '@Eve' }]],
    [
      'accounts Slack does not show',
      '<@U0GONE00001> <@U0HIDDEN001>',
      '@unnamed account @unnamed account (2)',
      [
        { kind: 'unknown', text: '@unnamed account' },
        { kind: 'unknown', text: '@unnamed account (2)' },
      ],
    ],
    [
      'a public channel, by name and by label',
      '<#C0PUBLIC001> <#C0OTHER0001|random>',
      '#general #random',
      [
        { kind: 'channel', text: '#general' },
        { kind: 'channel', text: '#random' },
      ],
    ],
    [
      'two channels with one label',
      '<#C0PUBLIC001|x> <#C0OTHER0001|x>',
      '#x #x',
      [{ kind: 'channel', text: '#x' }],
    ],
    [
      'a labelled user group',
      '<!subteam^S0GROUP0001|@ops>',
      '@ops',
      [{ kind: 'user_group', text: '@ops' }],
    ],
    [
      'a user group without a label',
      '<!subteam^S0GROUP0001>',
      'a group',
      [{ kind: 'user_group', text: 'a group' }],
    ],
    ['a name typed as plain text', 'ask @Ana in #general', 'ask @Ana in #general', []],
    [
      'the same person twice, in the order of the text',
      '<@U0PERSON002> <@U0PERSON001> <@U0PERSON002|bo>',
      '@Bo @Ana @Bo',
      [
        { kind: 'person', text: '@Bo' },
        { kind: 'person', text: '@Ana' },
      ],
    ],
    [
      'two people with one name',
      '<@U0PERSON001> <@U0PERSON003>',
      '@Ana @Ana (2)',
      [
        { kind: 'person', text: '@Ana' },
        { kind: 'person', text: '@Ana (2)' },
      ],
    ],
    [
      'a person and a user group shown alike',
      '<@U0PERSONOPS> <!subteam^S0GROUP0001|@ops>',
      '@ops @ops',
      [
        { kind: 'person', text: '@ops' },
        { kind: 'user_group', text: '@ops' },
      ],
    ],
    [
      'a token nested in a label: only the inner one is replaced',
      '<@U0PERSON001|x <@U0PERSON002> y>',
      '<@U0PERSON001|x @Bo y>',
      [{ kind: 'person', text: '@Bo' }],
    ],
  ]

  it.each(KINDS)('%s', async (_name, text, shown, mentions) => {
    const names = await namesOf([text])
    expect(names.replaceMentions(text)).toBe(shown)
    expect(names.mentionsIn([text])).toEqual(mentions)
  })

  it.each(UNCHANGED)('%s is no mention', async (_name, text) => {
    // The mention beside it is listed: the list was made from this text.
    const withMention = `${text} <@U0PERSON002>`
    const names = await namesOf([withMention])
    expect(names.mentionsIn([withMention])).toEqual([{ kind: 'person', text: '@Bo' }])
  })

  it.each([
    ['a private channel', { name: 'board-only', is_private: true }, 'a private channel'],
    ['a public channel without a name', { is_private: false }, 'a channel'],
  ])('%s is a channel, listed with its name in its own read', async (_name, info, shown) => {
    slack.channel = info
    const text = '<#C0PUBLIC001>'
    const elsewhere = await namesOf([text])
    expect(slack.asked).toEqual(['C0PUBLIC001'])
    expect(elsewhere.replaceMentions(text)).toBe(shown)
    expect(elsewhere.mentionsIn([text])).toEqual([{ kind: 'channel', text: shown }])
    const own = await namesOf([text], 'C0PUBLIC001')
    expect(own.mentionsIn([text])).toEqual([
      { kind: 'channel', text: 'name' in info ? '#board-only' : shown },
    ])
  })

  it('an auth.test answer without a user id leaves this bot a bot', async () => {
    slack.selfUserId = undefined
    const text = `<@${SELF_ID}>`
    expect((await namesOf([text])).mentionsIn([text])).toEqual([{ kind: 'bot', text: '@Evenfire' }])
  })

  it('lists the first 50 of 60 people, over all the texts', async () => {
    const people = Array.from({ length: 60 }, (_, index) => `U0MANY${100 + index}`)
    for (const id of people) slack.users.set(id, account(`Name of ${id}`, { is_bot: false }))
    const texts = [
      people.slice(0, 30).map(id => `<@${id}>`),
      people.slice(20).map(id => `<@${id}>`),
    ].map(tokens => tokens.join(' '))
    const names = await namesOf(texts)
    expect(slack.asked).toEqual(people.slice(0, 50))
    expect(SLACK_MENTIONS_MAX).toBe(50)
    expect(names.mentionsIn(texts)).toEqual(
      people.slice(0, 50).map(id => ({ kind: 'person', text: `@Name of ${id}` }))
    )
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
