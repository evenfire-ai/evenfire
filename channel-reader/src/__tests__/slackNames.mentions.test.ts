/**
 * Slack's mention tokens in a text: which ones are found, and the text each one
 * is replaced with.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { type SlackChannelNameFact, SlackDeliveryNames, slackMentionedIds } from '../slackNames'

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
  ['a person without a name', '<@U0NONAME001>', '@unnamed person'],
  ['a person nobody answered about', '<@U0UNKNOWN01>', '@unnamed person'],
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
    expect(replace(`<@${id}>`)).toBe('@unnamed person')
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

  it('scans 10,000 unclosed openings in linear time', () => {
    const text = `${'<@U1|'.repeat(10_000)}<@U0PERSON002>`
    const startedAt = performance.now()
    const readable = replace(text)
    expect(performance.now() - startedAt).toBeLessThan(200)
    expect(readable.endsWith('<@U1|@Bo')).toBe(true)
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
