/**
 * The Teams context read inside the message flow: a hand-off goes in, and the
 * requests to Microsoft, the body mcp-host gets and the texts posted in Teams come
 * out. Everything but HTTP is the real code (`testSupport/teamsReadHarness.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TeamsMessageHandoff } from '../handoffServer'
import {
  type TeamsReadHarness,
  graphConversation,
  teamsQuestion,
  teamsReadHarness,
} from '../testSupport/teamsReadHarness'
import {
  TEAMS_GRAPH,
  graphApp,
  graphError,
  graphMessage,
  graphPage,
  graphUser,
} from './fixtures/teamsGraph'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
  // Not the default, and more messages than any test here lists but the one about the limit.
  process.env.CLERUM_TEAMS_CONTEXT_MAX_MESSAGES = '3'
})

const ana = graphUser(TEAMS_GRAPH.personId, TEAMS_GRAPH.personName)
const asker = graphUser(TEAMS_GRAPH.senderId, TEAMS_GRAPH.senderName)
const thisBot = graphApp(TEAMS_GRAPH.appId, TEAMS_GRAPH.appName)
const QUESTION = graphMessage(TEAMS_GRAPH.questionId, asker, '<p>what did we decide?</p>')
const ROOT = graphMessage(TEAMS_GRAPH.threadRootId, ana, '<p>Shall we ship B?</p>')
const ENTRIES = [
  QUESTION,
  graphMessage('1700000000020', thisBot, '<p>Noted.</p>'),
  graphMessage('1700000000010', ana, '<p>Yes, B.</p>'),
]
const SHOWN = [
  {
    ts: '1700000000010',
    author: 'member',
    authorId: TEAMS_GRAPH.personId,
    authorName: TEAMS_GRAPH.personName,
    text: 'Yes, B.',
  },
  {
    ts: '1700000000020',
    author: 'this_bot',
    authorId: TEAMS_GRAPH.appId,
    authorName: TEAMS_GRAPH.appName,
    text: 'Noted.',
  },
]
const SHOWN_ROOT = {
  ts: TEAMS_GRAPH.threadRootId,
  author: 'member',
  authorId: TEAMS_GRAPH.personId,
  authorName: TEAMS_GRAPH.personName,
  text: 'Shall we ship B?',
  root: true,
}

let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  log = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The `teams_context_read_failed` lines, parsed. */
function readFailures(): Array<Record<string, unknown>> {
  return log.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.includes('teams_context_read_failed'))
    .map((line: string) => JSON.parse(line) as Record<string, unknown>)
}

async function ask(h: TeamsReadHarness, handoff: TeamsMessageHandoff): Promise<void> {
  expect(await h.reader.handleTeamsHandoff(handoff)).toEqual({ ok: true })
}

describe('reads the conversation of a question', () => {
  const channelPath = (handoff: TeamsMessageHandoff) =>
    `/v1.0/teams/${TEAMS_GRAPH.teamGroupId}/channels/${handoff.providerChannelId}/messages`

  it('a new post in a channel reads the posts of the channel', async () => {
    const h = await teamsReadHarness({ graph: graphConversation(ENTRIES) })
    const handoff = teamsQuestion('channel')
    await ask(h, handoff)

    expect(h.of('graph').map(call => call.path)).toEqual([`${channelPath(handoff)}?$top=50`])
    expect(h.forwarded()).toHaveLength(1)
    expect(h.forwarded()[0]!.channelContext).toEqual({
      kind: 'teams.context.v1',
      scope: 'channel',
      messages: SHOWN,
      omittedOutside: 0,
      omittedEarlier: 0,
    })
  })

  it.each([
    ['a mention', true],
    ['a reply without a mention', false],
  ])('%s inside a thread reads the thread', async (_name, mentionedTargetBot) => {
    const h = await teamsReadHarness({ graph: graphConversation(ENTRIES, ROOT) })
    const handoff = teamsQuestion('thread', { mentionedTargetBot })
    await ask(h, handoff)

    const root = `${channelPath(handoff)}/${TEAMS_GRAPH.threadRootId}`
    expect(h.of('graph').map(call => call.path)).toEqual([root, `${root}/replies?$top=50`])
    expect(h.forwarded()).toHaveLength(1)
    expect(h.forwarded()[0]!.channelContext).toEqual({
      kind: 'teams.context.v1',
      scope: 'thread',
      messages: [SHOWN_ROOT, ...SHOWN],
      omittedOutside: 0,
      omittedEarlier: 0,
      ...(mentionedTargetBot ? {} : { unmentioned: true }),
    })
  })

  it('a question in a group chat reads the chat, newest first', async () => {
    const h = await teamsReadHarness({ graph: graphConversation(ENTRIES) })
    const handoff = teamsQuestion('chat')
    await ask(h, handoff)

    expect(h.of('graph').map(call => call.path)).toEqual([
      `/v1.0/chats/${handoff.providerChannelId}/messages?$top=50&$orderby=createdDateTime desc`,
    ])
    expect(h.forwarded()[0]!.channelContext).toMatchObject({ scope: 'chat', messages: SHOWN })
  })

  it('checks the authors in the channel of the question, and shows its quote and the newest messages', async () => {
    const colleagueId = '00000000-0000-4000-8000-0000000000c4'
    const colleague = graphUser(colleagueId, 'Bob')
    const h = await teamsReadHarness({
      graph: graphConversation(
        [
          ...ENTRIES,
          graphMessage('1700000000005', colleague, '<p>B is ready.</p>'),
          graphMessage('1700000000001', ana, '<p>Older than the limit.</p>'),
        ],
        ROOT
      ),
      member: aadObjectId =>
        Response.json({ aadObjectId, tenantId: TEAMS_GRAPH.tenantId, userRole: 'user' }),
    })
    const handoff = teamsQuestion('thread', {
      providerQuotes: [
        {
          messageId: '1699999999000',
          author: 'sender',
          name: TEAMS_GRAPH.senderName,
          text: 'B or C?',
        },
      ],
    })
    await ask(h, handoff)

    expect(h.of('senders').map(call => call.body)).toEqual([
      {
        providerTarget: handoff.providerTarget,
        providerWorkspaceId: TEAMS_GRAPH.tenantId,
        userIds: [TEAMS_GRAPH.personId, colleagueId],
        applicationIds: [TEAMS_GRAPH.appId],
      },
    ])
    // The conversation is the channel, not the thread: its threads share one pace.
    expect(h.of('member').map(call => call.path)).toEqual([
      `/amer/v3/conversations/${handoff.providerChannelId}/members/${colleagueId}`,
    ])
    expect(h.forwarded()).toHaveLength(1)
    expect(h.forwarded()[0]!.channelContext).toEqual({
      kind: 'teams.context.v1',
      scope: 'thread',
      messages: [
        SHOWN_ROOT,
        {
          ts: '1700000000005',
          author: 'workspace_member',
          authorId: colleagueId,
          authorName: 'Bob',
          text: 'B is ready.',
        },
        ...SHOWN,
      ],
      omittedOutside: 0,
      omittedEarlier: 1,
      quoted: [
        {
          ts: '1699999999000',
          author: 'member',
          authorId: TEAMS_GRAPH.senderId,
          authorName: TEAMS_GRAPH.senderName,
          text: 'B or C?',
        },
      ],
    })
  })
})

describe('reads only for a question that needs it', () => {
  const older = (handoff: TeamsMessageHandoff): TeamsMessageHandoff => {
    const { mentionedTargetBot: _dropped, ...rest } = handoff
    return rest
  }

  it.each([
    ['a 1:1 message', teamsQuestion('personal')],
    ['a hand-off of an older reader', older(teamsQuestion('thread'))],
    ['a new post without a mention', teamsQuestion('channel', { mentionedTargetBot: false })],
    ['a chat message without a mention', teamsQuestion('chat', { mentionedTargetBot: false })],
  ])('%s is forwarded without a context', async (_name, handoff) => {
    const h = await teamsReadHarness({ graph: graphConversation(ENTRIES, ROOT) })
    await ask(h, handoff)

    expect(h.forwarded()).toHaveLength(1)
    expect(h.forwarded()[0]).not.toHaveProperty('channelContext')
    expect(h.of('graph')).toEqual([])
    expect(h.of('senders')).toEqual([])
    expect(h.of('member')).toEqual([])
  })

  it.each([
    ['a typed approval command', { content: '/approve' }],
    ['an approval button', { content: 'tool:a:AAAAAAAAAAAAAAAA' }],
  ])('%s is decided without a read', async (_name, overrides) => {
    const h = await teamsReadHarness({ graph: graphConversation(ENTRIES, ROOT) })
    await ask(h, teamsQuestion('thread', overrides))

    // Witness: the command was handled, which with nothing pending is one text.
    expect(h.posted()).toHaveLength(1)
    expect(h.forwarded()).toEqual([])
    expect(h.of('graph')).toEqual([])
  })

  it.each([
    ['has no access', { authorized: false, reason: 'unresolved', noticeReason: 'no_match' }],
    ['could not be checked', { authorized: false, reason: 'error' }],
  ])('a person who %s gets no read', async (_name, answer) => {
    const h = await teamsReadHarness({
      graph: graphConversation(ENTRIES, ROOT),
      authorize: () => Response.json(answer),
    })
    await ask(h, teamsQuestion('thread'))

    expect(h.of('authorize')).toHaveLength(1)
    expect(h.of('post').length).toBeGreaterThan(0)
    expect(h.forwarded()).toEqual([])
    expect(h.of('graph')).toEqual([])
  })

  it('a conversation of unknown type is read once, as a chat', async () => {
    const h = await teamsReadHarness({ graph: graphConversation(ENTRIES) })
    const handoff = teamsQuestion('chat', { providerChannelType: null })
    await ask(h, handoff)

    expect(h.of('graph')).toHaveLength(1)
    expect(h.of('graph')[0]!.path).toContain(`/v1.0/chats/${handoff.providerChannelId}/messages`)
    expect(h.forwarded()[0]!.channelContext).toMatchObject({ scope: 'chat' })
  })
})

describe('a failed read posts one text and runs no turn', () => {
  const PERMISSION = {
    channel:
      'I cannot read this conversation: I do not have permission to read messages in this team. ' +
      'Ask someone who manages the team to accept the update of my app in Teams. ' +
      'If Teams shows no update, ask your administrator. Then send your question again and mention me.',
    chat:
      'I cannot read this conversation: I do not have permission to read messages in this chat. ' +
      'Ask someone in the chat to accept the update of my app in Teams. ' +
      'If Teams shows no update, ask your administrator. Then send your question again and mention me.',
  }
  const mentionText = (reason: string) =>
    `I could not read this conversation (${reason}). Send your question again and mention me.`
  const followUpText = (reason: string) =>
    `I could not read this conversation (${reason}). Send your message again.`
  const status = (code: number) => () => Response.json(graphError('Fixture'), { status: code })

  async function expectRefused(
    h: TeamsReadHarness,
    handoff: TeamsMessageHandoff,
    reason: string,
    text: string
  ): Promise<void> {
    await ask(h, handoff)
    expect(readFailures()).toEqual([
      expect.objectContaining({ reason, channelId: handoff.providerConversationId }),
    ])
    expect(h.posted()).toEqual([text])
    expect(h.forwarded()).toEqual([])
    // Teams can deliver the event again: it is known, and gets no second text.
    await ask(h, handoff)
    expect(h.posted()).toEqual([text])
    expect(h.forwarded()).toEqual([])
  }

  it.each([
    ['channel', PERMISSION.channel],
    ['chat', PERMISSION.chat],
  ] as const)('403 in a %s says that the permission is missing', async (place, text) => {
    const h = await teamsReadHarness({ graph: status(403) })
    await expectRefused(h, teamsQuestion(place), 'permission_missing', text)
    expect(h.of('graph')).toHaveLength(1)
  })

  it('403 on a reply without a mention says it too', async () => {
    const h = await teamsReadHarness({ graph: status(403) })
    const handoff = teamsQuestion('thread', { mentionedTargetBot: false })
    await expectRefused(h, handoff, 'permission_missing', PERMISSION.channel)
  })

  it.each([
    ['429', status(429), 'rate_limited', 'graph_http_429'],
    ['404', status(404), 'conversation_not_found', 'graph_http_404'],
    ['401', status(401), 'teams_unavailable', 'graph_http_401'],
    ['400', status(400), 'teams_unavailable', 'graph_http_400'],
    ['500', status(500), 'teams_unavailable', 'graph_http_500'],
    [
      'a network error',
      () => {
        throw new TypeError('fetch failed')
      },
      'teams_unavailable',
      'network_error',
    ],
  ])('%s is not asked again, and the log says it', async (_name, graph, reason, detail) => {
    const mention = await teamsReadHarness({ graph })
    await expectRefused(mention, teamsQuestion('chat'), reason, mentionText(reason))
    expect(mention.of('graph')).toHaveLength(1)
    expect(readFailures()).toEqual([expect.objectContaining({ detail })])

    log.mockClear()
    const followUp = await teamsReadHarness({ graph })
    const reply = teamsQuestion('thread', { mentionedTargetBot: false })
    await expectRefused(followUp, reply, reason, followUpText(reason))
    expect(followUp.of('graph')).toHaveLength(1)
  })

  it('a refused Graph token', async () => {
    const h = await teamsReadHarness({
      token: scope =>
        scope.includes('graph.microsoft.com')
          ? Response.json({ error: 'invalid_client' }, { status: 401 })
          : Response.json({ access_token: 'fake-test-token', expires_in: 3600 }),
    })
    const text = mentionText('teams_unavailable')
    await expectRefused(h, teamsQuestion('chat'), 'teams_unavailable', text)
    expect(h.of('token').length).toBeGreaterThan(0)
    expect(h.of('graph')).toEqual([])
  })

  it('a later page that fails: nothing read is used', async () => {
    const next = 'https://graph.microsoft.com/v1.0/chats/fixture/messages?$skiptoken=2'
    const h = await teamsReadHarness({
      graph: path =>
        path.includes('skiptoken')
          ? Response.json(graphError('Fixture'), { status: 503 })
          : Response.json(graphPage(ENTRIES, next)),
    })
    const text = mentionText('teams_unavailable')
    await expectRefused(h, teamsQuestion('chat'), 'teams_unavailable', text)
    expect(h.of('graph')).toHaveLength(2)
  })

  it.each([
    ['absent', undefined],
    ['not a GUID', 'fixture-team'],
  ])('a channel message whose team id is %s', async (_name, providerTeamGroupId) => {
    const h = await teamsReadHarness({ graph: graphConversation(ENTRIES, ROOT) })
    const handoff = teamsQuestion('thread', { providerTeamGroupId })
    await expectRefused(h, handoff, 'team_unknown', mentionText('team_unknown'))
    expect(h.of('graph')).toEqual([])
  })

  it.each([
    ['404', 404, 'host_upgrading'],
    ['409', 409, 'sender_check_unavailable'],
    ['502', 502, 'sender_check_unavailable'],
  ])('a sender check answered with %s', async (_name, code, reason) => {
    const h = await teamsReadHarness({
      graph: graphConversation(ENTRIES),
      senders: () => new Response(null, { status: code }),
    })
    await expectRefused(h, teamsQuestion('chat'), reason, mentionText(reason))
    expect(h.of('senders')).toHaveLength(1)
  })
})
