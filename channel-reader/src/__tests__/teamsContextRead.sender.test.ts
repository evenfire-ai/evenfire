/**
 * The name of the person who asks, as mcp-host gets it: the label that the same
 * person has in the context that goes with the question, and of nobody else.
 * Everything but HTTP is the real code (`testSupport/teamsReadHarness.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TeamsMessageHandoff } from '../handoffServer'
import {
  graphConversation,
  sendersAnswer,
  teamsQuestion,
  teamsReadHarness,
} from '../testSupport/teamsReadHarness'
import {
  type GraphJson,
  TEAMS_GRAPH,
  graphApp,
  graphMention,
  graphMentionedUser,
  graphMessage,
  graphUser,
} from './fixtures/teamsGraph'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
})

const { senderId, senderName, personId, personName, questionId } = TEAMS_GRAPH
const ana = graphUser(personId, personName)
const asker = graphUser(senderId, senderName)
const question = (from: GraphJson) => graphMessage(questionId, from, '<p>what did I say?</p>')
const ofAna = graphMessage('1700000000010', ana, '<p>Yes, B.</p>')
const ownQuote = (name: string) =>
  ({ messageId: '1699999999000', author: 'sender', name, text: 'B or C?' }) as const

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type Shown = { authorId: string; authorName: string; text: string }
interface Forwarded {
  sender: string
  senderName?: string
  channelContext?: { messages: Shown[]; quoted?: Shown[] }
}

/** Sends one question and returns the one body that mcp-host gets. */
async function forwarded(
  handoff: TeamsMessageHandoff,
  entries: GraphJson[],
  root?: GraphJson
): Promise<Forwarded> {
  const h = await teamsReadHarness({
    graph: graphConversation(entries, root),
    senders: sendersAnswer([senderId, personId, TEAMS_GRAPH.guestId]),
  })
  expect(await h.reader.handleTeamsHandoff(handoff)).toEqual({ ok: true })
  expect(h.forwarded()).toHaveLength(1)
  const body = h.forwarded()[0] as unknown as Forwarded
  expect(body.sender).toBe('29:fixture-sender')
  return body
}

/** The names on the lines of one person, each once. */
function namesOf(body: Forwarded, authorId: string): string[] {
  const { messages, quoted = [] } = body.channelContext!
  const lines = [...messages, ...quoted].filter(line => line.authorId === authorId)
  return [...new Set(lines.map(line => line.authorName))]
}

describe('who asks', () => {
  it.each(['channel', 'thread', 'chat'] as const)(
    'has the name of their own lines in a %s',
    async place => {
      const root = graphMessage(TEAMS_GRAPH.threadRootId, asker, '<p>B or C?</p>')
      const own = graphMessage('1700000000020', asker, '<p>I say B.</p>')
      // The name of the question's entry changed since the newest message of the context.
      const entries = [question(graphUser(senderId, 'Renamed')), own, ofAna]
      const body = await forwarded(teamsQuestion(place), entries, root)
      expect(body.senderName).toBe(senderName)
      expect(namesOf(body, senderId)).toEqual([senderName])
      expect(namesOf(body, personId)).toEqual([personName])
    }
  )

  it('has the name of their own message that the question quotes', async () => {
    const handoff = teamsQuestion('channel', { providerQuotes: [ownQuote('Quoted Name')] })
    const body = await forwarded(handoff, [ofAna])
    expect(body.senderName).toBe('Quoted Name')
    expect(namesOf(body, senderId)).toEqual(['Quoted Name'])
  })

  it('has the name of the question itself when none of their messages is shown', async () => {
    const naming = graphMessage('1700000000010', ana, '<p><at id="0">x</at> decides</p>', {
      mentions: [graphMention(0, 'x', graphMentionedUser(senderId, senderName))],
    })
    const body = await forwarded(teamsQuestion('channel'), [question(asker), naming])
    expect(namesOf(body, senderId)).toEqual([])
    expect(body.senderName).toBe(senderName)
    expect(body.channelContext!.messages.map(line => line.text)).toEqual([`@${senderName} decides`])
  })

  it.each([
    ['who has messages too', [graphMessage('1700000000005', graphUser(senderId, 'Ana'), 'mine')]],
    ['who has none', []],
  ])('keeps apart from another person with the same name, %s', async (_name, own) => {
    const entries = [question(graphUser(senderId, 'Ana')), ofAna, ...own]
    const body = await forwarded(teamsQuestion('channel'), entries)
    expect(namesOf(body, personId)).toEqual(['Ana'])
    expect(namesOf(body, senderId)).toEqual(own.map(() => 'Ana (2)'))
    expect(body.senderName).toBe('Ana (2)')
  })

  it('has the name of the quote in a 1:1 chat', async () => {
    const handoff = teamsQuestion('personal', { providerQuotes: [ownQuote(senderName)] })
    const body = await forwarded(handoff, [])
    expect(body.senderName).toBe(senderName)
    expect(namesOf(body, senderId)).toEqual([senderName])
  })

  it('has no name in a 1:1 chat without a quote', async () => {
    const body = await forwarded(teamsQuestion('personal'), [])
    expect(body).not.toHaveProperty('senderName')
    expect(body).not.toHaveProperty('channelContext')
  })

  const named = [question(asker), ofAna]
  it.each<[string, TeamsMessageHandoff, GraphJson[]]>([
    [
      'the hand-off has no directory id',
      teamsQuestion('channel', { providerDirectoryUserId: undefined }),
      named,
    ],
    ['Graph does not list the question', teamsQuestion('channel'), [ofAna]],
    [
      'the entry of the question has no name',
      teamsQuestion('channel'),
      [question(graphUser(senderId, '')), ofAna],
    ],
    [
      'the entry of the question names another person',
      teamsQuestion('channel'),
      [question(graphUser(TEAMS_GRAPH.guestId, TEAMS_GRAPH.guestName)), ofAna],
    ],
    [
      'the entry of the question names an app with the same id',
      teamsQuestion('channel'),
      [question(graphApp(senderId, 'An app')), ofAna],
    ],
  ])('has no name when %s', async (_name, handoff, entries) => {
    const body = await forwarded(handoff, entries)
    expect(body).not.toHaveProperty('senderName')
    expect(namesOf(body, personId)).toEqual([personName])
  })
})
