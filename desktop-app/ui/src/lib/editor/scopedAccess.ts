import { type QueryClient, type QueryKey, matchQuery } from '@tanstack/react-query'

const exactQuery = (client: QueryClient, key: QueryKey) =>
  client.getQueryCache().find({ queryKey: key, exact: true })
type QueryOwner = ReturnType<typeof exactQuery>

/**
 * Same-turn fence for normal query-cache transitions; it neither grants nor proves access.
 * It does not detect in-place data mutations or freshness changes caused only by time.
 */
export type ScopedAuthorityRevision = Readonly<{
  client: QueryClient
  key: QueryKey
  query: QueryOwner
  state: NonNullable<QueryOwner>['state'] | undefined
  changed: () => boolean
  release: () => void
}>

/** Callers must release the short-lived cache subscription, including on error. */
export function captureScopedAuthorityRevision(
  client: QueryClient,
  key: QueryKey
): ScopedAuthorityRevision {
  const copy = structuredClone(key) as unknown[]
  for (const part of copy) if (part && typeof part === 'object') Object.freeze(part)
  const frozenKey = Object.freeze(copy)
  let changed = false
  let active = true
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if (event.type !== 'added' && event.type !== 'removed') return
    // A foreign key that cannot be compared invalidates this fence without interrupting its owner.
    try {
      if (matchQuery({ queryKey: frozenKey, exact: true }, event.query)) changed = true
    } catch {
      changed = true
    }
  })
  let query: QueryOwner
  try {
    query = exactQuery(client, frozenKey)
  } catch (error) {
    unsubscribe()
    throw error
  }
  return {
    client,
    key: frozenKey,
    query,
    state: query?.state,
    changed: () => changed || !active,
    release: () => {
      if (active) {
        active = false
        unsubscribe()
      }
    },
  }
}

export function isScopedAuthorityRevisionCurrent(
  client: QueryClient,
  revision: ScopedAuthorityRevision
): boolean {
  if (revision.client !== client || revision.changed()) return false
  const query = exactQuery(client, revision.key)
  return query === revision.query && query?.state === revision.state
}
