/**
 * One Teams question through the three services that carry it. The approval reader's own
 * code builds the hand-off from a captured activity, channel-reader reads the conversation
 * (`src/testSupport/teamsReadHarness.ts`), and mcp-host's own validator checks the body it
 * is sent. Only HTTP is replaced. This file is outside src/ because the package's build
 * compiles src/ alone and the other two services are not under it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isChannelName,
  validateTeamsChannelContext,
} from '../../mcp-host/src/server/channelContextValidation'
import { handoffTeamsMessageToChannelReader } from '../../workflow-approval-request-reader/src/channelReaderClient.js'
import type { ReaderConfig } from '../../workflow-approval-request-reader/src/config.js'
import { normalizeTeamsMessage } from '../../workflow-approval-request-reader/src/decisionHandler.js'
import { planTeamsActivity } from '../../workflow-approval-request-reader/src/teamsAddressing.js'
import { teamsNaming, teamsQuotes } from '../../workflow-approval-request-reader/src/teamsNaming.js'
import {
  TEAMS_ACTIVITY,
  TEAMS_QUOTE_TAG,
  teamsChannelPost,
  teamsGroupMessage,
  teamsOwnMention,
  teamsPersonalMessage,
  teamsQuoteOfBot,
  teamsQuoteOfPerson,
  teamsThreadReply,
} from '../../workflow-approval-request-reader/test/fixtures/teamsActivities.js'
import {
  TEAMS_GRAPH,
  graphApp,
  graphMention,
  graphMentionedApp,
  graphMessage,
  graphQuoteAttachment,
  graphUser,
} from '../src/__tests__/fixtures/teamsGraph'
import type { TeamsMessageHandoff } from '../src/handoffServer'
import { graphConversation, teamsReadHarness } from '../src/testSupport/teamsReadHarness'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
})

type Activity = Record<string, unknown>

const OWN = `<at>${TEAMS_ACTIVITY.botName}</at>`
const QUOTED_ID = TEAMS_ACTIVITY.quotedMessageId
const ana = graphUser(TEAMS_GRAPH.personId, TEAMS_GRAPH.personName)
const guest = graphUser(TEAMS_GRAPH.guestId, TEAMS_GRAPH.guestName)
const asker = graphUser(TEAMS_GRAPH.senderId, TEAMS_GRAPH.senderName)
const thisBot = graphApp(TEAMS_GRAPH.appId, TEAMS_GRAPH.appName)

/** The question as Graph lists it, with a quote of a message of `author`. */
const questionOver = (author: Record<string, unknown>) =>
  graphMessage(
    TEAMS_ACTIVITY.messageId,
    asker,
    `<attachment id="${QUOTED_ID}"></attachment><p>and this?</p>`,
    { attachments: [graphQuoteAttachment(QUOTED_ID, author, 'the quoted text')] }
  )

const ROOT = graphMessage(
  TEAMS_ACTIVITY.threadRootId,
  ana,
  '<p>Shall we ship <a href="https://example.com/b">B</a>?</p>',
  { subject: 'Release' }
)
const EARLIER = [
  graphMessage('1700000000030', guest, '<p>a text of a guest</p>'),
  graphMessage('1700000000020', thisBot, '<p>Noted.</p>'),
  graphMessage('1700000000010', ana, `<p><at id="0">${TEAMS_GRAPH.appName}</at>&nbsp;yes, B.</p>`, {
    mentions: [
      graphMention(
        0,
        TEAMS_GRAPH.appName,
        graphMentionedApp(TEAMS_GRAPH.appId, TEAMS_GRAPH.appName)
      ),
    ],
  }),
]

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The body the approval reader posts to channel-reader for `activity`, as its server does. */
async function handedBody(activity: Activity): Promise<TeamsMessageHandoff> {
  const command = normalizeTeamsMessage(activity)
  const plan = planTeamsActivity(activity)
  if (!command || !('teamGroupId' in plan)) {
    throw new Error('the approval reader dropped the activity')
  }
  const bodies: string[] = []
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body))
    return Response.json({ ok: true })
  })
  await handoffTeamsMessageToChannelReader(
    {
      channelReaderHandoffToken: 'fixture-handoff-token',
      channelReaderUrlTemplate: 'http://channel-reader-{host}.test',
      channelReaderHandoffTimeoutMs: 5_000,
    } as ReaderConfig,
    {
      targetId: 'target-fixture',
      hostRef: 'test-host',
      communicationChannelRef: 'channels/teams-cc',
      providerWorkspaceId: TEAMS_ACTIVITY.tenantId,
    },
    { ...command, providerTeamGroupId: plan.teamGroupId, providerQuotes: teamsQuotes(activity) },
    teamsNaming(activity).named
  )
  vi.unstubAllGlobals()
  expect(bodies).toHaveLength(1)
  return JSON.parse(bodies[0]!) as TeamsMessageHandoff
}

/** Sends `activity` through both services; `question` is its entry in the conversation. */
async function forwardedFor(activity: Activity, question: Record<string, unknown>) {
  const handoff = await handedBody(activity)
  const h = await teamsReadHarness({ graph: graphConversation([question, ...EARLIER], ROOT) })
  expect(await h.reader.handleTeamsHandoff(handoff)).toEqual({ ok: true })
  expect(h.forwarded()).toHaveLength(1)
  return { h, body: h.forwarded()[0]! }
}

describe('a captured question, from the approval reader to mcp-host', () => {
  const overAna = questionOver(ana)

  it.each([
    [
      'a new post',
      'channel',
      teamsChannelPost({
        text: `${TEAMS_QUOTE_TAG}${OWN} and this?`,
        entities: [teamsQuoteOfPerson(), teamsOwnMention()],
      }),
    ],
    [
      'a mention in a thread',
      'thread',
      teamsThreadReply({
        text: `${TEAMS_QUOTE_TAG}${OWN} and this?`,
        entities: [teamsQuoteOfPerson(), teamsOwnMention()],
      }),
    ],
    [
      'a question in a group chat',
      'chat',
      teamsGroupMessage({
        text: `${TEAMS_QUOTE_TAG}${OWN} and this?`,
        entities: [teamsQuoteOfPerson(), teamsOwnMention()],
      }),
    ],
  ])('%s is read, and mcp-host accepts the body', async (_name, scope, activity) => {
    const { h, body } = await forwardedFor(activity, overAna)

    expect(h.of('graph').length).toBeGreaterThan(0)
    const context = body.channelContext as Record<string, unknown>
    expect(validateTeamsChannelContext(context)).toEqual({ ok: true, value: context })
    expect(context).toMatchObject({
      scope,
      omittedOutside: 1,
      mentions: [{ kind: 'self', text: `@${TEAMS_GRAPH.appName}` }],
      quoted: [
        {
          ts: QUOTED_ID,
          author: 'member',
          authorId: TEAMS_GRAPH.personId,
          authorName: TEAMS_GRAPH.personName,
          text: 'the quoted text',
        },
      ],
    })
    const messages = context.messages as Array<{ text: string }>
    expect(messages.length).toBe(scope === 'thread' ? 3 : 2)
    if (scope === 'thread') {
      expect(messages[0]!.text).toBe('[title: "Release"]\nShall we ship B (https://example.com/b)?')
    }
    expect(body.senderName).toBe(TEAMS_GRAPH.senderName)
    expect(isChannelName(body.senderName)).toBe(true)
    expect(JSON.stringify(body)).not.toContain('a text of a guest')
  })

  it('a quote of a guest is only counted', async () => {
    const activity = teamsThreadReply({
      text: `${TEAMS_QUOTE_TAG}${OWN} and this?`,
      entities: [teamsQuoteOfPerson(), teamsOwnMention()],
    })
    const { body } = await forwardedFor(activity, questionOver(guest))

    const context = body.channelContext as Record<string, unknown>
    expect(validateTeamsChannelContext(context)).toEqual({ ok: true, value: context })
    expect(context.omittedQuotes).toBe(1)
    expect(context).not.toHaveProperty('quoted')
    expect(JSON.stringify(body)).not.toContain('the quoted text')
  })

  it.each([
    [
      'the bot',
      teamsQuoteOfBot(),
      { quoted: [{ author: 'this_bot', text: 'fixture quoted text' }] },
    ],
    ['somebody else', teamsQuoteOfPerson(), { omittedQuotes: 1 }],
  ])('a 1:1 quote of %s goes without a read', async (_name, quote, expected) => {
    const activity = teamsPersonalMessage({
      text: `${TEAMS_QUOTE_TAG}and this?`,
      entities: [quote],
    })
    const { h, body } = await forwardedFor(activity, overAna)

    const context = body.channelContext as Record<string, unknown>
    expect(validateTeamsChannelContext(context)).toEqual({ ok: true, value: context })
    expect(context).toMatchObject({ scope: 'personal', messages: [], ...expected })
    expect(h.of('graph')).toEqual([])
    expect(h.of('senders')).toEqual([])
  })
})
