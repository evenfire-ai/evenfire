/**
 * Whose messages a question takes with it, which ids are sent to be checked,
 * and that nothing of anybody else is in the body.
 */
import { describe, expect, it } from 'vitest'
import {
  type TeamsContextReadInput,
  type TeamsContextReadResult,
  parseTeamsContextSendersAnswer,
  readTeamsContext,
  teamsContextFailureReplyText,
} from '../teamsContextRead'
import {
  TEAMS_CONTEXT_MAX_SENDER_IDS,
  TEAMS_CONTEXT_READ_FAILURE_REASONS,
  type TeamsChannelContextV1,
  TeamsContextReadError,
  type TeamsContextSendersRequest,
  type TeamsContextSendersResult,
  type TeamsGraphMessage,
} from '../teamsContextTypes'
import {
  TEAMS_GRAPH,
  graphApp,
  graphMessage,
  graphQuoteAttachment,
  graphSystemMessage,
  graphUser,
} from './fixtures/teamsGraph'

const PERSON = graphUser(TEAMS_GRAPH.personId, TEAMS_GRAPH.personName)
const SENDER = graphUser(TEAMS_GRAPH.senderId, TEAMS_GRAPH.senderName)
const GUEST = graphUser(TEAMS_GRAPH.guestId, TEAMS_GRAPH.guestName)
const BOT = graphApp(TEAMS_GRAPH.appId, TEAMS_GRAPH.appName)
const OTHER_BOT = graphApp(TEAMS_GRAPH.otherAppId, TEAMS_GRAPH.otherAppName)
const FOREIGN_APP = graphApp(TEAMS_GRAPH.foreignAppId, TEAMS_GRAPH.foreignAppName)
const PROVIDER_TARGET = {
  channelType: 'teams',
} as unknown as TeamsContextSendersRequest['providerTarget']
const id = (offset: number): string => String(Number(TEAMS_GRAPH.questionId) + offset)
const guid = (index: number): string =>
  `00000000-0000-4000-9000-${index.toString(16).padStart(12, '0')}`

interface Setup {
  root?: TeamsGraphMessage
  /** Oldest first. */
  entries: TeamsGraphMessage[]
  answer?: unknown
  result?: TeamsContextSendersResult
  organization?: string[]
  remainingMs?: number
  /** The adapter is connected again while this step waits for its answer. */
  reconnectedDuring?: 'sender check' | 'member checks'
}

interface Run {
  result: TeamsContextReadResult
  checks: { request: TeamsContextSendersRequest; timeoutMs: number }[]
  memberChecks: string[][]
}

async function run(setup: Setup, overrides: Partial<TeamsContextReadInput> = {}): Promise<Run> {
  const checks: Run['checks'] = []
  const memberChecks: string[][] = []
  let connected = true
  const channel = { teamGroupId: TEAMS_GRAPH.teamGroupId, channelId: TEAMS_GRAPH.channelId }
  const result = await readTeamsContext(
    {
      target: setup.root
        ? { scope: 'thread', ...channel, rootId: TEAMS_GRAPH.threadRootId }
        : { scope: 'chat', chatId: TEAMS_GRAPH.chatId },
      messageId: TEAMS_GRAPH.questionId,
      maxMessages: 500,
      providerTarget: PROVIDER_TARGET,
      providerWorkspaceId: TEAMS_GRAPH.tenantId,
      unmentioned: false,
      quotes: [],
      senderDirectoryId: TEAMS_GRAPH.senderId,
      ...overrides,
    },
    {
      appId: TEAMS_GRAPH.appId,
      readEntries: async () => ({
        root: setup.root ?? null,
        entries: [...setup.entries].reverse(),
        hasMore: false,
      }),
      async organizationMembers(userIds) {
        memberChecks.push([...userIds])
        if (setup.reconnectedDuring === 'member checks') connected = false
        return new Set(setup.organization ?? [])
      },
      remainingMs: () => setup.remainingMs ?? 30_000,
      assertConnected() {
        if (!connected) throw new TeamsContextReadError('teams_unavailable', 'reconnected')
      },
    },
    async (request, timeoutMs) => {
      checks.push({ request, timeoutMs })
      if (setup.reconnectedDuring === 'sender check') connected = false
      return setup.result ?? { ok: true, answer: setup.answer }
    }
  )
  return { result, checks, memberChecks }
}

function contextOf(result: TeamsContextReadResult): TeamsChannelContextV1 {
  if (!result.ok) throw result.error
  return result.channelContext
}

const NOBODY = { members: [], thisBot: null, evenfireBots: [] }

describe('who is included', () => {
  it('includes linked people, the organization and Evenfire bots, and nothing of anybody else', async () => {
    const { result, checks, memberChecks } = await run({
      entries: [
        graphMessage(id(-6), GUEST, '<p>guest text</p>'),
        graphMessage(id(-5), FOREIGN_APP, '<p>foreign text</p>'),
        graphMessage(id(-4), PERSON, '<p>person text</p>'),
        graphMessage(id(-3), BOT, '<p>own text</p>'),
        graphMessage(id(-2), OTHER_BOT, '<p>other bot text</p>'),
        graphMessage(id(-1), SENDER, `<attachment id="${id(-9)}"></attachment><p>sender text</p>`, {
          attachments: [graphQuoteAttachment(id(-9), GUEST, 'guest preview')],
        }),
      ],
      answer: {
        members: [TEAMS_GRAPH.senderId],
        thisBot: TEAMS_GRAPH.appId,
        evenfireBots: [TEAMS_GRAPH.otherAppId],
      },
      organization: [TEAMS_GRAPH.personId],
    })
    const context = contextOf(result)
    expect(context.messages.map(({ author, authorId, text }) => [author, authorId, text])).toEqual([
      ['workspace_member', TEAMS_GRAPH.personId, 'person text'],
      ['this_bot', TEAMS_GRAPH.appId, 'own text'],
      ['evenfire_bot', TEAMS_GRAPH.otherAppId, 'other bot text'],
      ['member', TEAMS_GRAPH.senderId, '[quote not shown]\nsender text'],
    ])
    expect(context.omittedOutside).toBe(2)
    const body = JSON.stringify(context)
    expect(body).toContain('person text')
    for (const hidden of [
      'guest text',
      'guest preview',
      'foreign text',
      TEAMS_GRAPH.guestName,
      TEAMS_GRAPH.guestId,
      TEAMS_GRAPH.foreignAppName,
      TEAMS_GRAPH.foreignAppId,
    ]) {
      expect(body).not.toContain(hidden)
    }
    expect(checks).toEqual([
      {
        request: {
          providerTarget: PROVIDER_TARGET,
          providerWorkspaceId: TEAMS_GRAPH.tenantId,
          userIds: [TEAMS_GRAPH.senderId, TEAMS_GRAPH.personId, TEAMS_GRAPH.guestId],
          applicationIds: [TEAMS_GRAPH.otherAppId, TEAMS_GRAPH.appId, TEAMS_GRAPH.foreignAppId],
        },
        timeoutMs: 15_000,
      },
    ])
    expect(memberChecks).toEqual([[TEAMS_GRAPH.personId, TEAMS_GRAPH.guestId]])
  })

  it('asks about the first author of the thread, then from the newest message, then about quoted people', async () => {
    const { result, checks, memberChecks } = await run({
      root: graphMessage(TEAMS_GRAPH.threadRootId, graphUser(guid(1), 'One'), '<p>first</p>'),
      entries: [
        graphMessage(id(-3), graphUser(guid(2), 'Two'), '<p>a</p>'),
        graphMessage(id(-2), graphUser(guid(3), 'Three'), '<p>b</p>', {
          attachments: [graphQuoteAttachment(id(-9), graphUser(guid(9), 'Nine'), 'preview')],
        }),
        graphMessage(id(-1), graphUser(guid(1), 'One'), '<p>c</p>'),
      ],
      answer: { ...NOBODY, members: [guid(3)] },
      organization: [guid(1)],
    })
    expect(checks[0]!.request.userIds).toEqual([guid(1), guid(3), guid(2), guid(9)])
    expect(memberChecks).toEqual([[guid(1), guid(2), guid(9)]])
    const context = contextOf(result)
    expect(context.messages.map(message => message.text)).toEqual(['first', 'b', 'c'])
    expect(context.omittedOutside).toBe(1)
  })

  it('sends ids in lower case, once, and none for an entry that names nobody with a GUID', async () => {
    const letters = 'abcdefab-cdef-4abc-8def-abcdefabcdef'
    const { result, checks } = await run({
      entries: [
        graphMessage(id(-4), graphUser(letters.toUpperCase(), 'Upper'), '<p>one</p>'),
        graphMessage(id(-3), graphUser(letters, 'Lower'), '<p>two</p>'),
        graphMessage(id(-2), graphUser('8:live:fixture', 'Consumer'), '<p>consumer text</p>'),
        graphMessage(id(-1), {}, '<p>nobody text</p>', { from: null }),
      ],
      answer: { ...NOBODY, members: [letters] },
    })
    expect(checks[0]!.request).toMatchObject({ userIds: [letters], applicationIds: [] })
    const context = contextOf(result)
    expect(context.messages.map(({ authorId, text }) => [authorId, text])).toEqual([
      [letters, 'one'],
      [letters, 'two'],
    ])
    expect(context.omittedOutside).toBe(2)
    expect(JSON.stringify(context)).not.toMatch(/consumer text|nobody text/)
  })

  it('makes no check without a candidate, and sends the context without messages', async () => {
    const { result, checks, memberChecks } = await run({
      entries: [graphSystemMessage(id(-2)), graphMessage(id(-1), {}, '<p>x</p>', { from: null })],
    })
    expect(contextOf(result)).toEqual({
      kind: 'teams.context.v1',
      scope: 'chat',
      messages: [],
      omittedOutside: 1,
      omittedEarlier: 0,
    })
    expect(checks).toEqual([])
    expect(memberChecks).toEqual([])
  })

  it('leaves out quoted authors, never message authors, past the limit of one check', async () => {
    const quotes = Array.from({ length: TEAMS_CONTEXT_MAX_SENDER_IDS }, (_, index) =>
      graphQuoteAttachment(String(index + 1), graphUser(guid(index + 100), 'Quoted'), `p${index}`)
    )
    const html = `<attachment id="1"></attachment><attachment id="${quotes.length}"></attachment>`
    const { result, checks } = await run({
      entries: [
        graphMessage(id(-2), PERSON, '<p>old</p>'),
        graphMessage(id(-1), SENDER, html, { attachments: quotes }),
      ],
      answer: { ...NOBODY, members: [TEAMS_GRAPH.senderId, TEAMS_GRAPH.personId, guid(100)] },
    })
    const { userIds } = checks[0]!.request
    expect(userIds).toHaveLength(TEAMS_CONTEXT_MAX_SENDER_IDS)
    expect(userIds.slice(0, 3)).toEqual([TEAMS_GRAPH.senderId, TEAMS_GRAPH.personId, guid(100)])
    expect(contextOf(result).messages.map(message => message.text)).toEqual([
      'old',
      '[quote of Quoted: "p0"][quote not shown]',
    ])
  })
})

describe('a check that fails ends the read', () => {
  const entries = [graphMessage(id(-1), PERSON, '<p>text</p>')]
  const answer = { ...NOBODY, members: [TEAMS_GRAPH.personId] }

  it('gives the sender check what the read has left, and does not start it with nothing left', async () => {
    const short = await run({ entries, answer, remainingMs: 4_000 })
    expect(contextOf(short.result).messages).toHaveLength(1)
    expect(short.checks.map(check => check.timeoutMs)).toEqual([4_000])
    const ended = await run({ entries, answer, remainingMs: 0 })
    expect(ended.result).toMatchObject({ ok: false, reason: 'sender_check_unavailable' })
    expect(ended.checks).toEqual([])
  })

  it.each(['host_upgrading', 'sender_check_unavailable'] as const)(
    'keeps the reason %s and the message of the refusal',
    async reason => {
      const error = new Error('HTTP 502: refused')
      const { result, checks } = await run({ entries, result: { ok: false, reason, error } })
      expect(checks).toHaveLength(1)
      expect(result).toMatchObject({ ok: false, reason, error: { message: error.message } })
    }
  )

  it('refuses an answer that came after a reconnection, whatever it says', async () => {
    const senders = await run({ entries, answer, reconnectedDuring: 'sender check' })
    expect(senders.checks).toHaveLength(1)
    expect(senders.result).toMatchObject({ ok: false, reason: 'teams_unavailable' })
    expect(senders.memberChecks).toEqual([])

    const members = await run({
      entries,
      answer: NOBODY,
      organization: [TEAMS_GRAPH.personId],
      reconnectedDuring: 'member checks',
    })
    expect(members.memberChecks).toEqual([[TEAMS_GRAPH.personId]])
    expect(members.result).toMatchObject({ ok: false, reason: 'teams_unavailable' })
  })

  it('refuses an answer with a wrong shape or an id that was not sent in that list', () => {
    const request: TeamsContextSendersRequest = {
      providerTarget: PROVIDER_TARGET,
      providerWorkspaceId: TEAMS_GRAPH.tenantId,
      userIds: [TEAMS_GRAPH.personId],
      applicationIds: [TEAMS_GRAPH.appId, TEAMS_GRAPH.otherAppId],
    }
    const good = {
      members: [TEAMS_GRAPH.personId],
      thisBot: TEAMS_GRAPH.appId,
      evenfireBots: [TEAMS_GRAPH.otherAppId],
    }
    expect(parseTeamsContextSendersAnswer(good, request)).toEqual({
      members: new Set(good.members),
      thisBot: good.thisBot,
      evenfireBots: new Set(good.evenfireBots),
    })
    for (const bad of [
      null,
      [],
      { ...good, members: undefined },
      { ...good, members: [1] },
      { ...good, evenfireBots: 'x' },
      { ...good, thisBot: undefined },
      { ...good, members: [TEAMS_GRAPH.appId] },
      { ...good, evenfireBots: [TEAMS_GRAPH.personId] },
      { ...good, thisBot: TEAMS_GRAPH.foreignAppId },
    ]) {
      expect(() => parseTeamsContextSendersAnswer(bad, request)).toThrow(
        expect.objectContaining({ reason: 'sender_check_unavailable' })
      )
    }
  })
})

describe('the text of a failed read', () => {
  it('names who can accept the permission in a team and in a chat', () => {
    for (const unmentioned of [true, false]) {
      for (const scope of ['thread', 'channel'] as const) {
        expect(teamsContextFailureReplyText('permission_missing', { scope, unmentioned })).toBe(
          'I cannot read this conversation: I do not have permission to read messages in this team. Ask someone who manages the team to accept the update of my app in Teams. If Teams shows no update, ask your administrator. Then send your question again and mention me.'
        )
      }
      expect(
        teamsContextFailureReplyText('permission_missing', { scope: 'chat', unmentioned })
      ).toBe(
        'I cannot read this conversation: I do not have permission to read messages in this chat. Ask someone in the chat to accept the update of my app in Teams. If Teams shows no update, ask your administrator. Then send your question again and mention me.'
      )
    }
  })

  it.each(TEAMS_CONTEXT_READ_FAILURE_REASONS.filter(reason => reason !== 'permission_missing'))(
    'asks for the question again after %s, with a mention only from who mentioned the bot',
    reason => {
      expect(teamsContextFailureReplyText(reason, { scope: 'channel', unmentioned: false })).toBe(
        `I could not read this conversation (${reason}). Send your question again and mention me.`
      )
      expect(teamsContextFailureReplyText(reason, { scope: 'thread', unmentioned: true })).toBe(
        `I could not read this conversation (${reason}). Send your message again.`
      )
    }
  )
})
