// The text a Teams message gives the agent, and who it names, read from its entities.
import { describe, expect, it, vi } from 'vitest'
import {
  normalizeTeamsDecision,
  normalizeTeamsEnrollment,
  normalizeTeamsMessage,
} from '../src/decisionHandler.js'
import { teamsCleanText, teamsNaming, teamsTextWithoutMentions } from '../src/teamsNaming.js'
import {
  TEAMS_ACTIVITY,
  TEAMS_QUOTE_TAG,
  teamsChannelPost,
  teamsGroupMessage,
  teamsGroupQuoteOfBot,
  teamsGroupQuoteOfPerson,
  teamsMention,
  teamsOtherBotMention,
  teamsOwnMention,
  teamsPersonMention,
  teamsPersonalMessage,
  teamsQuoteOfBot,
  teamsThreadReply,
  teamsThreadReplyNamingAPerson,
  teamsThreadReplyNamingAnotherBot,
} from './fixtures/teamsActivities.js'

const BOT = `<at>${TEAMS_ACTIVITY.botName}</at>`
const OTHER_BOT = `<at>${TEAMS_ACTIVITY.otherBotName}</at>`
const ANA = `<at>${TEAMS_ACTIVITY.personName}</at>`

describe('mentions by entity', () => {
  it.each([
    {
      name: 'the own mention goes and a person named in the sentence stays',
      text: `${BOT} ask ${ANA} for the report`,
      entities: [teamsOwnMention(), teamsPersonMention()],
      clean: 'ask @Ana for the report',
      without: 'ask for the report',
    },
    {
      name: 'the own mention is removed every time it appears',
      text: `${BOT} hello ${BOT} again`,
      entities: [teamsOwnMention(), teamsOwnMention()],
      clean: 'hello again',
      without: 'hello again',
    },
    {
      name: 'an own mention entity without a text removes one tag with its name',
      text: `${BOT} /approve ${BOT}`,
      entities: [{ ...teamsOwnMention(), text: undefined }],
      clean: `/approve @${TEAMS_ACTIVITY.botName}`,
      without: '/approve',
    },
    {
      name: 'an own mention whose text escapes the name differently is removed',
      text: '<at>R&amp;D Bot</at> /approve',
      entities: [
        {
          ...teamsOwnMention(),
          text: '<at>R&D Bot</at>',
          mentioned: { id: TEAMS_ACTIVITY.botId, name: 'R&D Bot' },
        },
      ],
      clean: '/approve',
      without: '/approve',
    },
    {
      name: 'an own mention without a text does not remove the tag of somebody else',
      text: `${ANA} /approve`,
      entities: [{ ...teamsOwnMention(), text: undefined }],
      clean: '@Ana /approve',
      without: '/approve',
    },
    {
      name: 'a person after the command is part of the text',
      text: `${BOT} /approve ${ANA}`,
      entities: [teamsOwnMention(), teamsPersonMention()],
      clean: '/approve @Ana',
      without: '/approve',
    },
    {
      name: 'another bot before the command is part of the text',
      text: `${BOT} ${OTHER_BOT} /approve`,
      entities: [teamsOwnMention(), teamsOtherBotMention()],
      clean: '@Fixture Other Bot /approve',
      without: '/approve',
    },
    {
      name: 'a tag without a mention entity is a name in the text',
      text: '<at>Somebody</at> hello',
      entities: [],
      clean: '@Somebody hello',
      without: 'hello',
    },
    {
      name: 'a non-breaking space entity and line breaks collapse to one space',
      text: `${BOT}&nbsp;first\n\n  second&NBSP;third `,
      entities: [teamsOwnMention()],
      clean: 'first second third',
      without: 'first second third',
    },
    {
      name: 'a mention whose tag is not in the text changes nothing',
      text: 'plain text',
      entities: [teamsPersonMention()],
      clean: 'plain text',
      without: 'plain text',
    },
    {
      name: 'a mention without a tag or a display name changes nothing',
      text: 'plain text',
      entities: [{ type: 'mention', mentioned: { id: TEAMS_ACTIVITY.personId } }],
      clean: 'plain text',
      without: 'plain text',
    },
    {
      name: 'a mention without a display name keeps the name of its tag',
      text: `${ANA} hello`,
      entities: [{ type: 'mention', mentioned: { id: TEAMS_ACTIVITY.personId }, text: ANA }],
      clean: '@Ana hello',
      without: 'hello',
    },
    {
      name: 'a tag made of a control character is not found inside a tag already replaced',
      text: `${ANA} hello`,
      entities: [
        teamsPersonMention(),
        { type: 'mention', mentioned: { id: TEAMS_ACTIVITY.personId }, text: '\u0000' },
      ],
      clean: '@Ana hello',
      without: 'hello',
    },
  ])('$name', ({ text, entities, clean, without }) => {
    const activity = teamsChannelPost({ text, entities })
    expect(teamsCleanText(activity)).toBe(clean)
    expect(teamsTextWithoutMentions(activity)).toBe(without)
  })

  describe('a person with the same display name as the bot', () => {
    const namesake = teamsMention(TEAMS_ACTIVITY.personId, TEAMS_ACTIVITY.botName)

    it.each([
      {
        name: 'the bot first',
        text: `${BOT} tell ${BOT} hello`,
        entities: [teamsOwnMention(), namesake],
        clean: 'tell @Fixture Bot hello',
      },
      {
        name: 'the person first',
        text: `${BOT} tell ${BOT} hello`,
        entities: [namesake, teamsOwnMention()],
        clean: '@Fixture Bot tell hello',
      },
      {
        name: 'after another mention, so the order of the entities continues from it',
        text: `${BOT} ${ANA} ${BOT} hello`,
        entities: [namesake, teamsPersonMention(), teamsOwnMention()],
        clean: '@Fixture Bot @Ana hello',
      },
      {
        name: 'with an earlier tag that no entity stands for, so the later one is the bot',
        text: `${BOT} ${ANA} ${BOT} hello`,
        entities: [teamsPersonMention(), teamsOwnMention()],
        clean: '@Fixture Bot @Ana hello',
      },
      {
        name: 'entities out of text order, so the search starts over at the first free tag',
        text: `${BOT} ${BOT} ${ANA} hello`,
        entities: [teamsPersonMention(), teamsOwnMention(), namesake],
        clean: '@Fixture Bot @Ana hello',
      },
    ])('$name', ({ text, entities, clean }) => {
      expect(teamsCleanText(teamsChannelPost({ text, entities }))).toBe(clean)
    })
  })

  it('refuses mention tags that together use every character', () => {
    const everyCharacter = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code))
    const activity = (text: string) =>
      teamsChannelPost({
        text: 'hello',
        entities: [{ type: 'mention', mentioned: { id: TEAMS_ACTIVITY.personId }, text }],
      })
    expect(() => teamsCleanText(activity(everyCharacter.join('')))).toThrow(
      'teams_mention_tags_use_every_character'
    )
    expect(teamsCleanText(activity(everyCharacter.slice(0, -1).join('')))).toBe('hello')
  })

  // The searches are counted, not timed, so the load of the machine does not matter.
  describe('many mentions out of text order', () => {
    const TAGS = 1600
    const half = TAGS / 2
    const quarter = TAGS / 4
    const at = (name: string): string => `<at>${name}</at> `
    const person = (name: string) => teamsMention(`29:${name}`, name)
    const words = (word: string, count: number): string[] => Array(count).fill(word)

    /** The text, and how many times `String.prototype.indexOf` ran to produce it. */
    function cleanTextAndSearches(
      text: string,
      entities: unknown[]
    ): { clean: string; searches: number } {
      const activity = teamsChannelPost({ text, entities })
      const spy = vi.spyOn(String.prototype, 'indexOf')
      try {
        const clean = teamsCleanText(activity)
        return { clean, searches: spy.mock.calls.length }
      } finally {
        spy.mockRestore()
      }
    }

    it('tags grouped in the text, entities in turn', () => {
      const { clean, searches } = cleanTextAndSearches(
        at('A').repeat(half) + at('B').repeat(half),
        Array.from({ length: TAGS }, (_, i) => person(i % 2 ? 'B' : 'A'))
      )
      expect(clean).toBe([...words('@A', half), ...words('@B', half)].join(' '))
      expect(searches).toBeLessThan(8 * TAGS)
    })

    it('a free tag behind the cursor, taken ones ahead', () => {
      // One Y, then every T of the second run, then Y and T in turn: each of those T is
      // found only from the start of the text, past the first run that is taken by then.
      const { clean, searches } = cleanTextAndSearches(
        at('T').repeat(quarter) + at('Y').repeat(quarter) + at('T').repeat(half),
        [
          person('Y'),
          ...Array.from({ length: half }, () => person('T')),
          ...Array.from({ length: quarter - 1 }, () => [person('Y'), person('T')]).flat(),
          person('T'),
        ]
      )
      expect(clean).toBe(
        [...words('@T', quarter), ...words('@Y', quarter), ...words('@T', half)].join(' ')
      )
      expect(searches).toBeLessThan(8 * TAGS)
    })
  })

  it('a display name is never read as a tag or as a quote', () => {
    const odd = teamsMention(TEAMS_ACTIVITY.personId, 'A <at>B</at>')
    expect(teamsCleanText(teamsChannelPost({ text: `${odd.text} hello`, entities: [odd] }))).toBe(
      '@A <at>B</at> hello'
    )
  })

  it('without a recipient id no mention is the own one, an id-less mention included', () => {
    const idless = { type: 'mention', mentioned: { name: 'Nobody' }, text: '<at>Nobody</at>' }
    const activity = teamsChannelPost({
      text: `${BOT} <at>Nobody</at> hello`,
      entities: [teamsOwnMention(), idless, teamsQuoteOfBot()],
      overrides: { recipient: undefined },
    })
    expect(teamsNaming(activity)).toEqual({
      kind: 'channel',
      ownMention: false,
      namesAnotherBot: true,
      quotesThisBot: false,
      named: false,
    })
    expect(teamsCleanText(activity)).toBe('@Fixture Bot @Nobody hello')
  })

  it('a long text of unclosed tags is read in linear time', () => {
    const text = '<at><quoted '.repeat(60_000)
    const started = performance.now()
    expect(teamsCleanText(teamsPersonalMessage({ text }))).toBe(text.trim())
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

describe('a quoted message', () => {
  it.each([
    ['a group chat', teamsGroupQuoteOfBot({ text: `${TEAMS_QUOTE_TAG}/approve` })],
    [
      'a personal chat',
      teamsPersonalMessage({ text: `${TEAMS_QUOTE_TAG}/approve`, entities: [teamsQuoteOfBot()] }),
    ],
    [
      'a channel, before the own mention',
      teamsThreadReply({
        text: `${TEAMS_QUOTE_TAG}${BOT} /approve`,
        entities: [teamsQuoteOfBot(), teamsOwnMention()],
      }),
    ],
  ])('leaves only the typed text in %s', (_where, activity) => {
    expect(teamsCleanText(activity)).toBe('/approve')
    expect(normalizeTeamsMessage(activity)?.content).toBe('/approve')
  })
})

describe('who a message names', () => {
  const none = { ownMention: false, namesAnotherBot: false, quotesThisBot: false, named: false }

  it.each([
    [
      'a channel post with the own mention',
      teamsChannelPost(),
      { kind: 'channel', ...none, ownMention: true, named: true },
    ],
    ['a channel reply without a mention', teamsThreadReply(), { kind: 'channel', ...none }],
    [
      'a channel reply naming another bot',
      teamsThreadReplyNamingAnotherBot(),
      { kind: 'channel', ...none, namesAnotherBot: true },
    ],
    [
      'a channel reply naming a person',
      teamsThreadReplyNamingAPerson(),
      { kind: 'channel', ...none },
    ],
    [
      'a group message with the own mention',
      teamsGroupMessage(),
      { kind: 'group', ...none, ownMention: true, named: true },
    ],
    [
      'a group quote of the bot',
      teamsGroupQuoteOfBot(),
      { kind: 'group', ...none, quotesThisBot: true, named: true },
    ],
    ['a group quote of a person', teamsGroupQuoteOfPerson(), { kind: 'group', ...none }],
    [
      'a group quote without a sender id',
      teamsGroupMessage({ entities: [{ type: 'quotedReply', quotedReply: {} }] }),
      { kind: 'group', ...none },
    ],
    [
      'a channel quote of the bot',
      teamsThreadReply({ entities: [teamsQuoteOfBot()] }),
      { kind: 'channel', ...none },
    ],
    [
      'the own mention next to another bot',
      teamsChannelPost({ entities: [teamsOtherBotMention(), teamsOwnMention()] }),
      {
        kind: 'channel',
        ownMention: true,
        namesAnotherBot: true,
        quotesThisBot: false,
        named: true,
      },
    ],
    [
      'a tag of the bot without a mention entity',
      teamsChannelPost({ entities: [] }),
      { kind: 'channel', ...none },
    ],
    ['a personal message', teamsPersonalMessage(), { kind: 'personal', ...none }],
    [
      'a conversation without a type',
      teamsGroupMessage({
        entities: [],
        overrides: { conversation: { id: TEAMS_ACTIVITY.groupChatId } },
      }),
      { kind: 'group', ...none },
    ],
  ])('%s', (_name, activity, expected) => {
    expect(teamsNaming(activity)).toEqual(expected)
  })
})

describe('the commands of the reader read the clean text', () => {
  it('a decision value with a person next to it is text and not a decision', () => {
    const value = 'approve:00000000-0000-4000-8000-0000000000a1'
    const withPerson = teamsChannelPost({
      text: `${BOT} ${value} ${ANA}`,
      entities: [teamsOwnMention(), teamsPersonMention()],
    })
    expect(normalizeTeamsDecision(withPerson)).toBeNull()
    expect(normalizeTeamsMessage(withPerson)?.content).toBe(`${value} @Ana`)
    // Witness: the value alone, behind the own mention, is a decision.
    expect(normalizeTeamsDecision(teamsChannelPost({ text: `${BOT} ${value}` }))).toMatchObject({
      decision: 'approve',
    })
  })

  it('a verify command behind a person is not an enrolment', () => {
    const behindAPerson = teamsPersonalMessage({
      text: `${ANA} verify 123456`,
      entities: [teamsPersonMention()],
    })
    expect(normalizeTeamsEnrollment(behindAPerson)).toBeNull()
    expect(teamsTextWithoutMentions(behindAPerson)).toBe('verify 123456')
    // Witness: behind the own mention, or quoting a message, it enrols.
    expect(
      normalizeTeamsEnrollment(teamsChannelPost({ text: `${BOT} verify 123456` }))
    ).toMatchObject({ nonce: '123456' })
    expect(
      normalizeTeamsEnrollment(
        teamsPersonalMessage({
          text: `${TEAMS_QUOTE_TAG}verify 123456`,
          entities: [teamsQuoteOfBot()],
        })
      )
    ).toMatchObject({ nonce: '123456' })
  })
})
