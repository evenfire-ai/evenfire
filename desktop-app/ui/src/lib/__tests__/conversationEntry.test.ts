import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { LatestSidebarChatEntry } from '@hooks/domain/useAgentChatController'
import { sessionUnion } from '@lib/sessionUnion'
import {
  UNKNOWN_CONVERSATION_TITLE,
  findConversationEntry,
  openConversationTitle,
} from '../conversationEntry'

// Entries are typed off the chat-list contract (`ChatListContextValue` re-exports
// these shapes), and the union is built by the producer the controller uses, so
// a fixture the lists cannot hold does not compile.

function entry(agentRef: string, id: string, title = id): LatestSidebarChatEntry {
  return { id, title, createdAt: '', updatedAt: '', messageCount: 0, agentRef }
}

// Short ids over a two-letter alphabet collide often, which is what exercises
// the "same id under another agent" and "same chat in two feeds" cases.
const words = (letters: string[], minLength: number, maxLength: number) =>
  fc
    .array(fc.constantFrom(...letters), { minLength, maxLength })
    .map(characters => characters.join(''))
const ids = words(['a', 'b'], 1, 2)
const agentRefs = words(['u', 'v'], 1, 1)
const titles = words(['x', 'y', ' ', '\t'], 0, 4)
const entryArb = fc.tuple(agentRefs, ids, titles).map(([a, id, title]) => entry(a, id, title))
/** The rows of `all` and of an agent feed, as the controller unions them. */
const feedsArb = fc.tuple(fc.array(entryArb), agentRefs, fc.array(fc.tuple(ids, titles)))
const unionOf = ([all, agent, agentRows]: [LatestSidebarChatEntry[], string, [string, string][]]) =>
  sessionUnion(all, [agentRows.map(([id, title]) => entry(agent, id, title))])
const runs = { numRuns: 2000 }

describe('findConversationEntry', () => {
  it('returns the open conversation from the session union', () => {
    const open = entry('alpha', 'chat-1', 'Pricing review')

    expect(findConversationEntry(sessionUnion([], [[open]]), 'alpha', 'chat-1')).toBe(open)
  })

  it('takes the row of `all` for a chat both feeds list (A3-164)', () => {
    const fromAll = entry('alpha', 'chat-1', 'Bar')
    const fromAgent = entry('alpha', 'chat-1', 'Foo')

    expect(
      findConversationEntry(sessionUnion([fromAll], [[fromAgent]]), 'alpha', 'chat-1')?.title
    ).toBe('Bar')
  })

  it('does not borrow another agent’s session that shares the id', () => {
    const other = entry('beta', 'chat-1')

    expect(findConversationEntry([other], 'alpha', 'chat-1')).toBeUndefined()
    expect(findConversationEntry([other], null, 'chat-1')).toBeUndefined()
  })

  it('resolves nothing without an open conversation', () => {
    expect(findConversationEntry([entry('alpha', 'chat-1')], 'alpha', null)).toBeUndefined()
  })

  it('resolves exactly the agent’s chat, with the title of `all` when `all` lists it', () => {
    fc.assert(
      fc.property(feedsArb, agentRefs, ids, (feeds, agentRef, chatId) => {
        const found = findConversationEntry(unionOf(feeds), agentRef, chatId)
        const [all, agent, agentRows] = feeds
        const inAll = all.find(row => row.agentRef === agentRef && row.id === chatId)
        const inAgent = agent === agentRef ? agentRows.find(([id]) => id === chatId) : undefined
        if (inAll) expect(found?.title).toBe(inAll.title)
        else if (inAgent) expect(found?.title).toBe(inAgent[1])
        else expect(found).toBeUndefined()
        if (found) expect([found.agentRef, found.id]).toEqual([agentRef, chatId])
      }),
      runs
    )
  })

  it('does not resolve without an agent to scope it', () => {
    fc.assert(
      fc.property(feedsArb, ids, (feeds, chatId) => {
        expect(findConversationEntry(unionOf(feeds), null, chatId)).toBeUndefined()
      }),
      runs
    )
  })
})

describe('openConversationTitle', () => {
  it('shows the entry’s title, trimmed', () => {
    const union = [entry('alpha', 'chat-1', '  Pricing review \n')]

    expect(openConversationTitle(union, 'alpha', 'chat-1')).toBe('Pricing review')
  })

  it('falls back while no entry or title is known', () => {
    const blank = [entry('alpha', 'chat-1', ' \t ')]

    expect(openConversationTitle(blank, 'alpha', 'chat-1')).toBe(UNKNOWN_CONVERSATION_TITLE)
    expect(openConversationTitle([], 'alpha', 'chat-1')).toBe(UNKNOWN_CONVERSATION_TITLE)
    expect(openConversationTitle([], null, null)).toBe(UNKNOWN_CONVERSATION_TITLE)
  })

  it('shows the described entry’s title, or the fallback', () => {
    fc.assert(
      fc.property(feedsArb, agentRefs, ids, (feeds, agentRef, chatId) => {
        const union = unionOf(feeds)
        const described = union.find(row => row.agentRef === agentRef && row.id === chatId)

        expect(openConversationTitle(union, agentRef, chatId)).toBe(
          described?.title.trim() || UNKNOWN_CONVERSATION_TITLE
        )
      }),
      runs
    )
  })
})
