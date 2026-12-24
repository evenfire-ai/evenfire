/**
 * How the body of a Teams message reads as plain text: its lines, mentions,
 * quotes, cards and names, and how much text one context may carry.
 */
import { describe, expect, it } from 'vitest'
import { readTeamsContext } from '../teamsContextRead'
import type {
  TeamsChannelContextV1,
  TeamsContextSendersRequest,
  TeamsGraphMessage,
} from '../teamsContextTypes'
import { teamsHtmlToText } from '../teamsMessageText'
import {
  type GraphJson,
  TEAMS_GRAPH,
  graphApp,
  graphCardAttachment,
  graphMention,
  graphMentionedApp,
  graphMentionedConversation,
  graphMentionedUser,
  graphMessage,
  graphQuoteAttachment,
  graphUser,
} from './fixtures/teamsGraph'

const PERSON = graphUser(TEAMS_GRAPH.personId, TEAMS_GRAPH.personName)
const SENDER = graphUser(TEAMS_GRAPH.senderId, TEAMS_GRAPH.senderName)
const GUEST = graphUser(TEAMS_GRAPH.guestId, TEAMS_GRAPH.guestName)
const BOT = graphApp(TEAMS_GRAPH.appId, TEAMS_GRAPH.appName)
const OTHER_BOT = graphApp(TEAMS_GRAPH.otherAppId, TEAMS_GRAPH.otherAppName)
const id = (offset: number): string => String(Number(TEAMS_GRAPH.questionId) + offset)
const guid = (index: number): string =>
  `00000000-0000-4000-9000-${index.toString(16).padStart(12, '0')}`

/** Reads a chat whose people are all linked, except the guest. `entries` go oldest first. */
async function contextOf(
  entries: TeamsGraphMessage[],
  root: TeamsGraphMessage | null = null
): Promise<TeamsChannelContextV1> {
  const result = await readTeamsContext(
    {
      target: root
        ? {
            scope: 'thread',
            teamGroupId: TEAMS_GRAPH.teamGroupId,
            channelId: TEAMS_GRAPH.channelId,
            rootId: root.id,
          }
        : { scope: 'chat', chatId: TEAMS_GRAPH.chatId },
      messageId: TEAMS_GRAPH.questionId,
      maxMessages: 200,
      providerTarget: {
        channelType: 'teams',
      } as unknown as TeamsContextSendersRequest['providerTarget'],
      providerWorkspaceId: TEAMS_GRAPH.tenantId,
      unmentioned: false,
      quotes: [],
      senderDirectoryId: TEAMS_GRAPH.senderId,
    },
    {
      appId: TEAMS_GRAPH.appId,
      readEntries: async () => ({ root, entries: [...entries].reverse(), hasMore: false }),
      organizationMembers: async () => new Set(),
      remainingMs: () => 30_000,
      assertConnected: () => {},
    },
    async request => ({
      ok: true,
      answer: {
        members: request.userIds.filter(userId => userId !== TEAMS_GRAPH.guestId),
        thisBot: request.applicationIds.includes(TEAMS_GRAPH.appId) ? TEAMS_GRAPH.appId : null,
        evenfireBots: request.applicationIds.filter(appId => appId === TEAMS_GRAPH.otherAppId),
      },
    })
  )
  if (!result.ok) throw result.error
  return result.channelContext
}

async function textOf(html: string, overrides: GraphJson = {}): Promise<string> {
  const context = await contextOf([graphMessage(id(-1), PERSON, html, overrides)])
  return context.messages[0]!.text
}

describe('text of a message', () => {
  it.each([
    ['<p>one</p><p>two</p>', 'one\ntwo'],
    ['<div><div>one<br>two<br/>three</div></div>', 'one\ntwo\nthree'],
    ['<p>a</p><ul><li>b</li><li><b>c</b> d</li></ul>e', 'a\nb\nc d\ne'],
    [
      'a &amp;&lt;b&gt; &quot;c&quot; &#233;&#xE9;&eacute; &amp;lt; &unknown; &',
      'a &<b> "c" ééé &lt; &unknown; &',
    ],
    // In HTML an angle bracket that belongs to the text is an entity. It stays in the text.
    ['<p>see &lt;https://example.com/page&gt; please</p>', 'see <https://example.com/page> please'],
    ['<p><strong>mail</strong> &lt;ana@example.com&gt; now</p>', 'mail <ana@example.com> now'],
    ['&#0;&#xD800;&#x110000;x', '\ufffd\ufffd\ufffdx'],
    ['1 < 2 <b>and', '1 < 2 and'],
    ['<p title="a > b">shown</p>', 'shown'],
    ['good <emoji id="smile" alt="🙂" title="Smile"></emoji>', 'good 🙂'],
    ['<b><i>x</b></i></p>y', 'x\ny'],
    ['kept <a href="never closed>lost</a> lost', 'kept'],
  ])('reads %s', async (html, text) => {
    expect(await textOf(html)).toBe(text)
  })

  const PAGE = 'https://example.com/page'
  it.each([
    [
      'see <a href="https://example.com/?a=1&amp;b=2">the page</a>, please',
      'see the page (https://example.com/?a=1&b=2), please',
    ],
    [`<a href="${PAGE}/" title="${PAGE}/">${PAGE}</a>`, PAGE],
    [`<a href="${PAGE}">example.com/page</a> now`, 'example.com/page now'],
    [`see <a href="${PAGE}">${PAGE}</a> now`, `see ${PAGE} now`],
    [
      `<a href="${PAGE}"><b>https://example.com/other</b></a>`,
      `https://example.com/other (${PAGE})`,
    ],
    [`a<a href="${PAGE}"><img src="x"></a>b`, `a (${PAGE})b`],
    ['<a>no address</a>', 'no address'],
    ['<a href="mailto:ana@example.com">mail</a> <a href="javascript:x">run</a>', 'mail run'],
    [
      `<a href="${PAGE}">one <a href="http://example.com/two">two</a> after`,
      `one (${PAGE})two (http://example.com/two) after`,
    ],
    [`<p>open <a href="${PAGE}">never closed`, `open never closed (${PAGE})`],
  ])('shows the address of a link when its text is not that address: %s', async (html, text) => {
    expect(await textOf(html)).toBe(text)
  })

  it('starts with the title of a post, also of the first post and of one without a body', async () => {
    // Graph gives a post without a title `subject: null`, as every fixture message has it.
    const context = await contextOf(
      [
        graphMessage(id(-3), PERSON, '<p>hello</p>', { subject: 'Release plan' }),
        graphMessage(id(-2), BOT, '', { subject: ' Two\n lines\u00a0"quoted" ' }),
        graphMessage(id(-1), PERSON, '', {
          subject: 'Plain',
          body: { contentType: 'text', content: 'text body' },
        }),
      ],
      graphMessage(TEAMS_GRAPH.threadRootId, PERSON, '<p>first post</p>', { subject: 'Topic' })
    )
    expect(context.messages.map(message => message.text)).toEqual([
      '[title: "Topic"]\nfirst post',
      '[title: "Release plan"]\nhello',
      '[title: "Two lines "quoted""]',
      '[title: "Plain"]\ntext body',
    ])
  })

  it.each([[null], [undefined], [''], [' \n\t '], [7], [{ content: 'x' }]])(
    'has no title line when the subject is %j',
    async subject => {
      expect(await textOf('<p>hello</p>', { subject })).toBe('hello')
    }
  )

  it('counts the title in the characters a context may carry', async () => {
    const entry = (messageId: string, subject: string): TeamsGraphMessage =>
      graphMessage(messageId, PERSON, `<p>${'m'.repeat(100_000)}</p>`, { subject })
    const kept = async (subject: string): Promise<number> =>
      (await contextOf([entry(id(-2), ''), entry(id(-1), subject)])).messages.length
    expect(await kept('short')).toBe(2)
    expect(await kept('t'.repeat(60_000))).toBe(1)
  })

  it('takes a plain text body as it is, and a body without content as empty', async () => {
    expect(await textOf('', { body: { contentType: 'text', content: '<b>1 &amp; 2</b>' } })).toBe(
      '<b>1 &amp; 2</b>'
    )
    expect(await textOf('', { body: null })).toBe('')
  })

  it('shows each mention with its name, and says once what it is', async () => {
    const html =
      '<p><at id="0">Bot</at> <at id="1">Other</at> <at id="2">Ana</at> <at id="3">General</at> ' +
      '<at id="4">Team</at> <at id="5">Tag</at> <at id="6">Odd</at> <at id="7">Gone</at> <at id="2">Ana</at></p>'
    const context = await contextOf([
      graphMessage(id(-1), SENDER, html, {
        mentions: [
          graphMention(0, 'Bot', graphMentionedApp(TEAMS_GRAPH.appId, TEAMS_GRAPH.appName)),
          graphMention(1, 'Other', graphMentionedApp(TEAMS_GRAPH.foreignAppId, 'Other')),
          graphMention(2, 'Ana', graphMentionedUser(TEAMS_GRAPH.personId, 'Ana')),
          graphMention(3, 'General', graphMentionedConversation('General', 'channel')),
          graphMention(4, 'Team', graphMentionedConversation('Team', 'team')),
          { id: 5, mentionText: 'Tag', mentioned: { tag: { id: 'fixture', displayName: 'Tag' } } },
          { id: 6, mentionText: 'Odd', mentioned: { device: { id: 'fixture' } } },
        ],
      }),
    ])
    expect(context.messages[0]!.text).toBe(
      '@Fixture Bot @Other @Ana @General @Team @Tag @Odd @Gone @Ana'
    )
    expect(context.mentions).toEqual([
      { kind: 'self', text: '@Fixture Bot' },
      { kind: 'bot', text: '@Other' },
      { kind: 'person', text: '@Ana' },
      { kind: 'channel', text: '@General' },
      { kind: 'user_group', text: '@Team' },
      { kind: 'user_group', text: '@Tag' },
      { kind: 'unknown', text: '@Odd' },
      { kind: 'unknown', text: '@Gone' },
    ])
  })

  it('lists the mentions of the first post first, then from the newest message', async () => {
    const naming = (messageId: string, index: number): TeamsGraphMessage =>
      graphMessage(messageId, SENDER, '<at id="0">x</at>', {
        mentions: [graphMention(0, 'x', graphMentionedUser(guid(index), `Person ${index}`))],
      })
    const replies = Array.from({ length: 60 }, (_, index) => naming(id(index - 60), index))
    const context = await contextOf(replies, naming(TEAMS_GRAPH.threadRootId, 99))
    expect(context.mentions).toHaveLength(50)
    expect(context.mentions!.slice(0, 2).map(mention => mention.text)).toEqual([
      '@Person 99',
      '@Person 59',
    ])
  })

  it('shows the quote of an included author, once, and hides any other', async () => {
    const quote = (target: string): string => `<attachment id="${target}"></attachment>`
    const context = await contextOf([
      graphMessage(id(-3), PERSON, `${quote('1')}<p>first</p>${quote('1')}`, {
        attachments: [graphQuoteAttachment('1', BOT, 'the "answer" <b>')],
      }),
      graphMessage(id(-2), PERSON, `${quote('2')}<p>second</p>`, {
        attachments: [graphQuoteAttachment('2', GUEST, 'guest preview')],
      }),
      graphMessage(id(-1), PERSON, `${quote('3')}<p>third</p>${quote('4')}${quote('5')}`, {
        attachments: [
          { ...graphQuoteAttachment('3', BOT, 'x'), content: '{"messageId":' },
          { id: '4', contentType: 'reference', name: 'fixture.txt', content: null },
        ],
      }),
    ])
    expect(context.messages.map(message => message.text)).toEqual([
      '[quote of Fixture Bot: "the "answer" <b>"]\nfirst',
      '[quote not shown]\nsecond',
      '[quote not shown]\nthird',
    ])
    expect(JSON.stringify(context)).not.toMatch(/guest preview|Fixture Guest/)
  })

  it('marks a card as a notice only when an Evenfire app posted it', async () => {
    const card = { attachments: [graphCardAttachment('card')] }
    const html = '<attachment id="card"></attachment>'
    const context = await contextOf([
      graphMessage(id(-4), BOT, html, card),
      graphMessage(id(-3), OTHER_BOT, `<p>body</p>${html}`, card),
      graphMessage(id(-2), PERSON, `<p>person</p>${html}`, card),
      graphMessage(id(-1), graphApp(TEAMS_GRAPH.foreignAppId, 'Foreign'), html, card),
    ])
    expect(context.messages.map(({ author, text }) => [author, text])).toEqual([
      ['evenfire_notice', ''],
      ['evenfire_notice', 'body'],
      ['member', 'person'],
    ])
    expect(context.omittedOutside).toBe(1)
  })

  it('gives every author a label of its own, normalized', async () => {
    const names = ['Same', 'Same', '', 'x'.repeat(200), 'a\n\u202e<b>\tc']
    const context = await contextOf(
      names.map((name, index) =>
        graphMessage(id(index - names.length), graphUser(guid(index), name), '<p>x</p>')
      )
    )
    // Labels are given from the newest message to the oldest.
    expect(context.messages.map(message => message.authorName)).toEqual([
      'Same (2)',
      'Same',
      'unnamed account',
      'x'.repeat(80),
      'a b c',
    ])
  })

  it('keeps the first post and the newest messages within 256,000 characters', async () => {
    const long = (messageId: string, letter: string): TeamsGraphMessage =>
      graphMessage(messageId, PERSON, `<p>${letter.repeat(100_000)}</p>`)
    const context = await contextOf(
      [graphMessage(id(-4), PERSON, 'short'), long(id(-3), 'a'), long(id(-2), 'b')],
      long(TEAMS_GRAPH.threadRootId, 'r')
    )
    expect(context.messages.map(message => message.text[0])).toEqual(['r', 'b'])
    expect(context).toMatchObject({ omittedEarlier: 2, omittedOutside: 0 })
  })
})

describe('a body of unclosed tags', () => {
  const parts = { mention: () => '@x', attachment: () => '' }

  it('does not touch the text of the message beside it', async () => {
    const context = await contextOf([
      graphMessage(id(-2), PERSON, '<p>neighbour</p>'),
      graphMessage(id(-1), PERSON, `start ${'<a '.repeat(34_000)}`),
    ])
    expect(context.messages.map(message => message.text)).toEqual(['neighbour', 'start'])
  })

  // Sixteen times the length takes about 16 times as long in a linear pass and
  // 256 times in a quadratic one; 100 leaves room for a busy machine.
  it.each([
    '<a ',
    '<a b="',
    '<a href="http://a">b',
    '<',
    '<at id="0">',
    '<p',
    '<p>',
    '&',
    '&#1',
    '</at',
    '<a b=c ',
  ])('takes time in proportion to its length for %s', unit => {
    const fastest = (length: number): number => {
      const html = unit.repeat(Math.ceil(length / unit.length))
      let best = Number.POSITIVE_INFINITY
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const start = performance.now()
        expect(typeof teamsHtmlToText(html, parts)).toBe('string')
        best = Math.min(best, performance.now() - start)
      }
      return best
    }
    // The first run only warms the code up.
    fastest(6_250)
    expect(fastest(100_000) / fastest(6_250)).toBeLessThan(100)
  })
})
