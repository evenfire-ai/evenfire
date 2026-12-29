import { sessionPresentationKey } from '@lib/agentDisplayLabels'

/**
 * The sessions every surface names: the visible rows of the mounted feeds,
 * one per `(agentRef, id)`. A chat listed by `all` and by an agent's own feed
 * takes the row of `all`, so the sidebar, the table, the header and the
 * editors all read one title per chat whichever feed loaded it last.
 */
export function sessionUnion<T extends { agentRef: string; id: string }>(
  all: readonly T[],
  others: ReadonlyArray<readonly T[]>
): T[] {
  const union = [...all]
  const seen = new Set(all.map(row => sessionPresentationKey(row.agentRef, row.id)))
  for (const rows of others) {
    for (const row of rows) {
      const key = sessionPresentationKey(row.agentRef, row.id)
      if (seen.has(key)) continue
      seen.add(key)
      union.push(row)
    }
  }
  return union
}
