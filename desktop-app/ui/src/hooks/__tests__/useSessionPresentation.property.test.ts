import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { LatestSidebarChatEntry } from '@hooks/domain/useAgentChatController'
import { sessionPresentationKey } from '@lib/agentDisplayLabels'
import { sessionUnion } from '@lib/sessionUnion'
import { presentAgents, presentSessions } from '../useSessionPresentation'

/**
 * Properties of the input of `useSessionPresentation` (spec 38 `05` C11, M11
 * and M13): the session union of the mounted feeds, built by the controller's
 * producer (`sessionUnion`), through the real allocator of #1651. Feeds share
 * keys with different titles, titles repeat and imitate generated labels,
 * agents lack catalog names or use another agent's name as their ref.
 */

const SEED = Number(process.env.PRESENTATION_SEED ?? 0x3b3f6)
const runs = { numRuns: 1500, seed: SEED }

const agentRefs = ['a', 'b', 'Plan', 'Helper']
const chatIds = ['c1', 'c2', 'c3', 'c4']
const titles = ['Plan', 'Plan (a · c1)', 'Plan (Helper · c2)', 'Helper', 'x', '']

function entry(agentRef: string, id: string, title: string): LatestSidebarChatEntry {
  return { id, title, createdAt: '', updatedAt: '', messageCount: 0, agentRef }
}

/** One feed: unique keys, as every merged page is (M2). */
const feedArb = (agents: readonly string[]) =>
  fc
    .uniqueArray(fc.tuple(fc.constantFrom(...agents), fc.constantFrom(...chatIds)), {
      selector: ([agent, id]) => `${agent}:${id}`,
      maxLength: 10,
    })
    .chain(keys =>
      fc
        .array(fc.constantFrom(...titles), { minLength: keys.length, maxLength: keys.length })
        .map(names => keys.map(([agent, id], index) => entry(agent, id, names[index]!)))
    )

/** `all`, up to two agent feeds (the selected agent's and the table's) and the catalog. */
const scenarioArb = fc
  .record({
    all: feedArb(agentRefs),
    agents: fc.uniqueArray(fc.constantFrom(...agentRefs), { maxLength: 2 }),
    displayByName: fc.dictionary(
      fc.constantFrom(...agentRefs),
      fc.constantFrom('Helper', 'Plan', 'a', 'Other')
    ),
    agentNames: fc.subarray(agentRefs),
  })
  .chain(base =>
    fc
      .tuple(...base.agents.map(agent => feedArb([agent])))
      .map(others => ({ ...base, others: others as LatestSidebarChatEntry[][] }))
  )

const shuffled = <T>(items: readonly T[], order: readonly number[]) =>
  items
    .map((item, index) => ({ item, rank: order[index % Math.max(order.length, 1)] ?? index }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ item }) => item)

function present(
  all: readonly LatestSidebarChatEntry[],
  others: readonly LatestSidebarChatEntry[][],
  displayByName: Record<string, string>,
  agentNames: readonly string[]
) {
  const agentLabels = presentAgents(displayByName, agentNames)
  const union = sessionUnion(all, others)
  return { agentLabels, union, sessions: presentSessions(all, union, agentLabels) }
}

describe('useSessionPresentation input — properties (C11)', () => {
  it('M11: session labels are unique over the union, one per key, and agent labels are unique', () => {
    fc.assert(
      fc.property(scenarioArb, ({ all, others, displayByName, agentNames }) => {
        const { agentLabels, union, sessions } = present(all, others, displayByName, agentNames)
        const keys = new Set(union.map(row => sessionPresentationKey(row.agentRef, row.id)))
        expect(Object.keys(sessions).sort()).toEqual([...keys].sort())
        const labels = Object.values(sessions).map(presentation => presentation.label)
        expect(new Set(labels).size).toBe(labels.length)
        const agentLabelValues = Object.values(agentLabels)
        expect(new Set(agentLabelValues).size).toBe(agentLabelValues.length)
      }),
      runs
    )
  })

  it('M13: labels and titles do not depend on the order of the feeds or of their rows; a key in `all` takes the title of `all`', () => {
    fc.assert(
      fc.property(
        scenarioArb,
        fc.array(fc.nat(), { minLength: 1, maxLength: 12 }),
        fc.boolean(),
        ({ all, others, displayByName, agentNames }, order, reverseFeeds) => {
          const reference = present(all, others, displayByName, agentNames).sessions
          const reordered = present(
            shuffled(all, order),
            (reverseFeeds ? [...others].reverse() : others).map(feed => shuffled(feed, order)),
            displayByName,
            agentNames
          ).sessions
          expect(reordered).toEqual(reference)
          for (const row of all) {
            expect(reference[sessionPresentationKey(row.agentRef, row.id)]!.title).toBe(row.title)
          }
        }
      ),
      runs
    )
  })

  it('a row of `all` keeps the label `all` alone gives it, whichever other feeds are mounted', () => {
    fc.assert(
      fc.property(scenarioArb, ({ all, others, displayByName, agentNames }) => {
        const { agentLabels, sessions } = present(all, others, displayByName, agentNames)
        const allOnly = presentSessions(all, all, agentLabels)
        for (const row of all) {
          const key = sessionPresentationKey(row.agentRef, row.id)
          expect(sessions[key]).toEqual(allOnly[key])
        }
      }),
      runs
    )
  })
})
