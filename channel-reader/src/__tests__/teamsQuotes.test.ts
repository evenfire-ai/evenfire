/**
 * The messages that a Teams question quotes: which are shown with their text,
 * which are only counted, and in a 1:1 chat without any read.
 */
import { describe, expect, it, vi } from 'vitest'
import { readTeamsContext, teamsPersonalContext } from '../teamsContextRead'
import type {
  TeamsChannelContextV1,
  TeamsContextSendersRequest,
  TeamsGraphMessage,
  TeamsQuestionQuote,
} from '../teamsContextTypes'
import { teamsQuotesFromHandoff } from '../teamsQuestion'
import {
  type GraphJson,
  TEAMS_GRAPH,
  graphApp,
  graphMessage,
  graphQuoteAttachment,
  graphUser,
} from './fixtures/teamsGraph'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
})

const PERSON = graphUser(TEAMS_GRAPH.personId, TEAMS_GRAPH.personName)
const SENDER = graphUser(TEAMS_GRAPH.senderId, TEAMS_GRAPH.senderName)
const GUEST = graphUser(TEAMS_GRAPH.guestId, TEAMS_GRAPH.guestName)
const OTHER_BOT = graphApp(TEAMS_GRAPH.otherAppId, TEAMS_GRAPH.otherAppName)
const id = (offset: number): string => String(Number(TEAMS_GRAPH.questionId) + offset)

const ofBot = (messageId: string, text?: string): TeamsQuestionQuote => ({
  messageId,
  author: 'this_bot',
  name: TEAMS_GRAPH.appName,
  ...(text === undefined ? {} : { text }),
})
const ofSender = (messageId: string, text: string): TeamsQuestionQuote => ({
  messageId,
  author: 'sender',
  name: TEAMS_GRAPH.senderName,
  text,
})
const ofOther = (messageId: string): TeamsQuestionQuote => ({ messageId, author: 'other' })

/** The question as Graph lists it, with the quotes given. */
const question = (attachments: GraphJson[]): TeamsGraphMessage =>
  graphMessage(TEAMS_GRAPH.questionId, SENDER, '<p>question text</p>', { attachments })

/** Reads a thread where the guest is nobody's member. `entries` go oldest first. */
async function read(
  quotes: TeamsQuestionQuote[],
  entries: TeamsGraphMessage[],
  overrides: { senderDirectoryId?: string | null; root?: TeamsGraphMessage } = {}
): Promise<{ context: TeamsChannelContextV1; checks: TeamsContextSendersRequest[] }> {
  const checks: TeamsContextSendersRequest[] = []
  const root =
    overrides.root ?? graphMessage(TEAMS_GRAPH.threadRootId, OTHER_BOT, '<p>first post</p>')
  const { senderDirectoryId = TEAMS_GRAPH.senderId } = overrides
  const result = await readTeamsContext(
    {
      target: {
        scope: 'thread',
        teamGroupId: TEAMS_GRAPH.teamGroupId,
        channelId: TEAMS_GRAPH.channelId,
        rootId: TEAMS_GRAPH.threadRootId,
      },
      messageId: TEAMS_GRAPH.questionId,
      maxMessages: 200,
      providerTarget: {
        channelType: 'teams',
      } as unknown as TeamsContextSendersRequest['providerTarget'],
      providerWorkspaceId: TEAMS_GRAPH.tenantId,
      unmentioned: false,
      quotes,
      senderDirectoryId,
    },
    {
      appId: TEAMS_GRAPH.appId,
      readEntries: async () => ({ root, entries: [...entries].reverse(), hasMore: false }),
      organizationMembers: async () => new Set(),
      remainingMs: () => 30_000,
      assertConnected: () => {},
    },
    async request => {
      checks.push(request)
      return {
        ok: true,
        answer: {
          members: request.userIds.filter(userId => userId !== TEAMS_GRAPH.guestId),
          thisBot: null,
          evenfireBots: request.applicationIds,
        },
      }
    }
  )
  if (!result.ok) throw result.error
  return { context: result.channelContext, checks }
}

describe('quotes of a question in a shared conversation', () => {
  it('shows a quote of this bot and of the person who asks when Graph does not list the question', async () => {
    const { context } = await read(
      [ofBot(id(-9), 'bot said'), ofSender(id(-8), 'I said')],
      [graphMessage(id(-1), PERSON, '<p>hello</p>')]
    )
    expect(context.quoted).toEqual([
      {
        ts: id(-9),
        author: 'this_bot',
        authorId: TEAMS_GRAPH.appId,
        authorName: TEAMS_GRAPH.appName,
        text: 'bot said',
      },
      {
        ts: id(-8),
        author: 'member',
        authorId: TEAMS_GRAPH.senderId,
        authorName: TEAMS_GRAPH.senderName,
        text: 'I said',
      },
    ])
    expect(context).not.toHaveProperty('omittedQuotes')
    expect(context.messages.map(message => message.text)).toEqual(['first post', 'hello'])
  })

  it('shows a quote of an included person or bot from the question that Graph lists', async () => {
    const { context, checks } = await read(
      [ofOther(id(-9)), ofOther(id(-8))],
      [
        graphMessage(id(-1), SENDER, '<p>hello</p>'),
        question([
          graphQuoteAttachment(id(-9), PERSON, 'person preview'),
          graphQuoteAttachment(id(-8), OTHER_BOT, 'other bot preview'),
        ]),
      ]
    )
    expect(
      context.quoted?.map(({ ts, author, authorName, text }) => [ts, author, authorName, text])
    ).toEqual([
      [id(-9), 'member', TEAMS_GRAPH.personName, 'person preview'],
      [id(-8), 'evenfire_bot', TEAMS_GRAPH.otherAppName, 'other bot preview'],
    ])
    expect(context).not.toHaveProperty('omittedQuotes')
    // The question itself is not one of the messages.
    expect(context.messages.map(message => message.ts)).toEqual([TEAMS_GRAPH.threadRootId, id(-1)])
    expect(checks[0]!.userIds).toEqual([TEAMS_GRAPH.personId, TEAMS_GRAPH.senderId])
  })

  it('asks about the quoted author right after the author of the first post', async () => {
    const { checks } = await read(
      [ofOther(id(-9))],
      [
        graphMessage(id(-1), SENDER, '<p>hello</p>'),
        question([graphQuoteAttachment(id(-9), GUEST, 'guest preview')]),
      ],
      { root: graphMessage(TEAMS_GRAPH.threadRootId, PERSON, '<p>first post</p>') }
    )
    expect(checks.map(check => check.userIds)).toEqual([
      [TEAMS_GRAPH.personId, TEAMS_GRAPH.guestId, TEAMS_GRAPH.senderId],
    ])
  })

  it('counts a quote of an author who is not included, and nothing of it leaves', async () => {
    const { context } = await read(
      [ofOther(id(-9)), ofBot(id(-8), 'bot said')],
      [question([graphQuoteAttachment(id(-9), GUEST, 'guest preview')])]
    )
    expect(context.quoted?.map(quote => quote.text)).toEqual(['bot said'])
    expect(context.omittedQuotes).toBe(1)
    expect(JSON.stringify(context)).not.toMatch(
      new RegExp(['guest preview', TEAMS_GRAPH.guestName, TEAMS_GRAPH.guestId].join('|'))
    )
  })

  it('counts a quote of anybody else that the question in Graph does not name', async () => {
    const quotes = [ofBot(id(-7), 'bot said'), ofOther(id(-9))]
    const unlisted = await read(quotes, [])
    const unnamed = await read(quotes, [
      question([graphQuoteAttachment(id(-8), PERSON, 'another preview')]),
    ])
    for (const { context } of [unlisted, unnamed]) {
      expect(context.quoted?.map(quote => quote.text)).toEqual(['bot said'])
      expect(context.omittedQuotes).toBe(1)
      expect(JSON.stringify(context)).not.toContain('another preview')
    }
  })

  it('counts a quote without a digit id, a text or the id of its author', async () => {
    const { context } = await read(
      [
        ofBot('', 'no id'),
        ofBot('12a', 'bad id'),
        ofBot(id(-9)),
        ofSender(id(-8), 'I said'),
        ofBot(id(-7), 'bot said'),
      ],
      [],
      { senderDirectoryId: null }
    )
    expect(context.quoted?.map(quote => quote.text)).toEqual(['bot said'])
    expect(context.omittedQuotes).toBe(4)
  })

  it('shows a message quoted twice once, and counts the messages past 50', async () => {
    const many = Array.from({ length: 53 }, (_, index) => ofBot(String(index + 1), `t${index}`))
    const { context } = await read([many[0]!, ...many], [])
    expect(context.quoted).toHaveLength(50)
    expect(context.quoted!.slice(0, 2).map(quote => quote.ts)).toEqual(['1', '2'])
    expect(context.omittedQuotes).toBe(3)
  })

  it('counts the text of the quotes before that of the first post and the messages', async () => {
    const message = graphMessage(id(-1), PERSON, `<p>${'m'.repeat(100_000)}</p>`)
    const root = graphMessage(TEAMS_GRAPH.threadRootId, PERSON, `<p>${'r'.repeat(100_000)}</p>`)
    const fits = await read([ofBot(id(-9), 'q'.repeat(56_000))], [message], { root })
    expect(fits.context.messages).toHaveLength(2)
    const over = await read([ofBot(id(-9), 'q'.repeat(56_001))], [message], { root })
    expect(over.context.messages.map(({ ts }) => ts)).toEqual([TEAMS_GRAPH.threadRootId])
    expect(over.context).toMatchObject({ omittedEarlier: 1 })
    expect(over.context.quoted).toHaveLength(1)
  })
})

describe('quotes of a 1:1 question', () => {
  const input = { appId: TEAMS_GRAPH.appId, senderDirectoryId: TEAMS_GRAPH.senderId }

  it('shows this bot and the person, and only counts anybody else', () => {
    expect(
      teamsPersonalContext({
        ...input,
        quotes: [ofBot(id(-3), 'bot said'), ofOther(id(-2)), ofSender(id(-1), 'I said')],
      })
    ).toEqual({
      senderName: TEAMS_GRAPH.senderName,
      channelContext: {
        kind: 'teams.context.v1',
        scope: 'personal',
        messages: [],
        omittedOutside: 0,
        omittedEarlier: 0,
        quoted: [
          {
            ts: id(-3),
            author: 'this_bot',
            authorId: TEAMS_GRAPH.appId,
            authorName: TEAMS_GRAPH.appName,
            text: 'bot said',
          },
          {
            ts: id(-1),
            author: 'member',
            authorId: TEAMS_GRAPH.senderId,
            authorName: TEAMS_GRAPH.senderName,
            text: 'I said',
          },
        ],
        omittedQuotes: 1,
      },
    })
  })

  it('counts a quote whose author has no known id', () => {
    const result = teamsPersonalContext({
      quotes: [ofBot(id(-2), 'bot said'), ofSender(id(-1), 'I said')],
      appId: null,
      senderDirectoryId: null,
    })
    expect(result).toMatchObject({
      senderName: null,
      channelContext: { scope: 'personal', omittedQuotes: 2 },
    })
    expect(result!.channelContext).not.toHaveProperty('quoted')
  })

  it('is absent without a quote', () => {
    expect(teamsPersonalContext({ ...input, quotes: [] })).toBeNull()
  })
})

describe('a hand-off without the field', () => {
  it('has no quotes, and neither has one whose field is not a list', () => {
    for (const value of [undefined, null, 'text', { messageId: '1' }]) {
      expect(teamsQuotesFromHandoff(value)).toEqual([])
    }
  })

  it('keeps an entry with a wrong shape as a quote that can only be counted', () => {
    const quote = { messageId: '1700000000010', author: 'sender', name: 'Ana', text: 'yes' }
    const unknown = { messageId: '', author: 'other' }

    expect(
      teamsQuotesFromHandoff([
        quote,
        null,
        'text',
        { ...quote, messageId: 7 },
        { ...quote, author: 'somebody' },
        { ...quote, name: 7, text: null },
      ])
    ).toEqual([
      quote,
      unknown,
      unknown,
      unknown,
      unknown,
      { messageId: quote.messageId, author: quote.author },
    ])
  })
})
