/**
 * Which messages of a conversation a question takes with it: the window, its
 * order and its counters. The reader here pages a list as the adapter's does
 * and counts the requests.
 */
import { describe, expect, it } from 'vitest'
import { type TeamsContextReadInput, readTeamsContext } from '../teamsContextRead'
import type {
  TeamsChannelContextV1,
  TeamsContextSenders,
  TeamsConversationReader,
  TeamsGraphMessage,
} from '../teamsContextTypes'
import {
  TEAMS_GRAPH,
  graphDeletedMessage,
  graphMessage,
  graphSystemMessage,
  graphUser,
} from './fixtures/teamsGraph'

const PERSON = graphUser(TEAMS_GRAPH.personId, TEAMS_GRAPH.personName)
const QUESTION = Number(TEAMS_GRAPH.questionId)
/** The id of the message written `offset` milliseconds after the question. */
const at = (offset: number): string => String(QUESTION + offset)
const post = (id: string): TeamsGraphMessage => graphMessage(id, PERSON, `<p>text ${id}</p>`)
/** `count` messages before the question, newest first as Graph lists them. */
const earlier = (count: number): TeamsGraphMessage[] =>
  Array.from({ length: count }, (_, index) => post(at(-1 - index)))

const everyoneIsLinked: TeamsContextSenders = async request => ({
  ok: true,
  answer: { members: request.userIds, thisBot: null, evenfireBots: [] },
})

async function read(
  conversation: { root?: TeamsGraphMessage; pages: TeamsGraphMessage[][] },
  overrides: Partial<TeamsContextReadInput> = {}
): Promise<{ context: TeamsChannelContextV1; ids: string[]; requests: number }> {
  let requests = 0
  const reader: TeamsConversationReader = {
    appId: TEAMS_GRAPH.appId,
    async readEntries(_target, maxEntries, questionId) {
      const entries: TeamsGraphMessage[] = []
      while (
        entries.filter(entry => entry.id !== questionId).length < maxEntries &&
        requests < conversation.pages.length
      ) {
        entries.push(...conversation.pages[requests]!)
        requests += 1
      }
      return {
        root: conversation.root ?? null,
        entries,
        hasMore: requests < conversation.pages.length,
      }
    },
    organizationMembers: async () => new Set(),
    remainingMs: () => 30_000,
    assertConnected: () => {},
  }
  const channel = { teamGroupId: TEAMS_GRAPH.teamGroupId, channelId: TEAMS_GRAPH.channelId }
  const result = await readTeamsContext(
    {
      target: conversation.root
        ? { scope: 'thread', ...channel, rootId: TEAMS_GRAPH.threadRootId }
        : { scope: 'channel', ...channel },
      messageId: TEAMS_GRAPH.questionId,
      maxMessages: 200,
      providerTarget: {
        channelType: 'teams',
      } as unknown as TeamsContextReadInput['providerTarget'],
      providerWorkspaceId: TEAMS_GRAPH.tenantId,
      unmentioned: false,
      quotes: [],
      senderDirectoryId: TEAMS_GRAPH.senderId,
      ...overrides,
    },
    reader,
    everyoneIsLinked
  )
  if (!result.ok) throw result.error
  const context = result.channelContext
  return { context, ids: context.messages.map(message => message.ts), requests }
}

function pagesOf(entries: TeamsGraphMessage[], size = 50): TeamsGraphMessage[][] {
  const pages: TeamsGraphMessage[][] = []
  for (let start = 0; start < entries.length; start += size) {
    pages.push(entries.slice(start, start + size))
  }
  return pages
}

describe('window', () => {
  it('holds the newest N messages, oldest first, and leaves the older pages unread', async () => {
    const { context, ids, requests } = await read({ pages: pagesOf(earlier(400)) })
    expect(ids).toHaveLength(200)
    expect(ids[0]).toBe(at(-200))
    expect(ids.at(-1)).toBe(at(-1))
    expect(requests).toBe(4)
    // Only the next link says that more exist.
    expect(context).toMatchObject({ omittedEarlier: 1, omittedOutside: 0 })
  })

  it('reads one more page when the question is among the entries', async () => {
    const { context, ids, requests } = await read({
      pages: pagesOf([post(at(0)), ...earlier(399)]),
    })
    expect(ids).toHaveLength(200)
    expect(ids[0]).toBe(at(-200))
    expect(requests).toBe(5)
    // 49 messages of the fifth page are older than the window, and a page is left.
    expect(context.omittedEarlier).toBe(50)
  })

  it('goes on after a short and an empty page', async () => {
    const [first, second, third] = earlier(3)
    const { ids, requests } = await read({ pages: [[first!], [], [second!, third!]] })
    expect(ids).toEqual([at(-3), at(-2), at(-1)])
    expect(requests).toBe(3)
  })

  it('leaves the question out without using a place or a counter', async () => {
    const { context, ids } = await read(
      { pages: [[post(at(0)), ...earlier(3)]] },
      { maxMessages: 3 }
    )
    expect(ids).toEqual([at(-3), at(-2), at(-1)])
    expect(context).toMatchObject({ omittedEarlier: 0, omittedOutside: 0 })
  })

  it('keeps a message that two pages list once', async () => {
    const [first, second, third] = earlier(3)
    const { ids } = await read({
      pages: [
        [first!, second!],
        [second!, third!],
      ],
    })
    expect(ids).toEqual([at(-3), at(-2), at(-1)])
  })

  it('includes messages written after the question, such as another question without an answer', async () => {
    const { ids } = await read({ pages: [[post(at(5)), post(at(0)), post(at(-1))]] })
    expect(ids).toEqual([at(-1), at(5)])
  })

  it('keeps the first post of a thread outside N and says that replies are missing', async () => {
    const root = post(TEAMS_GRAPH.threadRootId)
    const { context, ids } = await read(
      { root, pages: [[post(at(0)), ...earlier(3)], earlier(9).slice(3)] },
      { maxMessages: 3, unmentioned: true }
    )
    expect(ids).toEqual([TEAMS_GRAPH.threadRootId, at(-3), at(-2), at(-1)])
    expect(context.messages.map(message => message.root)).toEqual([
      true,
      undefined,
      undefined,
      undefined,
    ])
    expect(context).toMatchObject({ scope: 'thread', omittedEarlier: 1, unmentioned: true })
  })

  it('gives system and deleted entries a place in N, and neither shows nor counts them', async () => {
    const pages = [
      [
        post(at(-1)),
        graphSystemMessage(at(-2)),
        graphDeletedMessage(at(-3), PERSON),
        post(at(-4)),
        graphSystemMessage(at(-5)),
      ],
    ]
    const { context, ids } = await read({ pages }, { maxMessages: 3 })
    expect(ids).toEqual([at(-1)])
    // Of the two entries past N, the system one is not a missing message.
    expect(context).toMatchObject({ omittedEarlier: 1, omittedOutside: 0 })
    expect(context).not.toHaveProperty('unmentioned')
  })

  it('goes on without a deleted first post', async () => {
    const root = graphDeletedMessage(TEAMS_GRAPH.threadRootId, PERSON)
    const { context, ids } = await read({ root, pages: [earlier(2)] })
    expect(ids).toEqual([at(-2), at(-1)])
    expect(context.messages.some(message => message.root)).toBe(false)
    expect(context).toMatchObject({ omittedEarlier: 0, omittedOutside: 0 })
  })

  it('orders by creation when Graph lists posts by the last change of their thread', async () => {
    const pages = [[post(at(-3)), post(at(-1)), post(at(-4)), post(at(-2))]]
    const { ids } = await read({ pages }, { maxMessages: 3 })
    expect(ids).toEqual([at(-3), at(-2), at(-1)])
  })

  it('orders two messages of one moment by id', async () => {
    const createdDateTime = '2026-01-02T03:04:05Z'
    const pages = [['10', '9'].map(id => ({ ...post(at(-1)), id, createdDateTime }))]
    const { ids } = await read({ pages })
    expect(ids).toEqual(['9', '10'])
  })

  it('refuses an entry without a valid creation time', async () => {
    const pages = [[{ ...post(at(-1)), createdDateTime: null }]]
    await expect(read({ pages })).rejects.toMatchObject({
      reason: 'teams_unavailable',
      detail: 'created_time_invalid',
    })
  })
})
