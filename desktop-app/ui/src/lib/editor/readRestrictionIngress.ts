import type { QueryClient } from '@tanstack/react-query'
import type { EditorResourceKey } from './registry.types'

export type EditorReadIngressScope = Readonly<{
  scope: string | null
  alternateScope?: string | null
  familyPrefixes?: readonly string[]
  generation: number | null
  workspaceId: string | null
  revision: number
}>

export type EditorAffordanceDelivery = Readonly<{
  held: readonly string[]
  query: object
  queryKey: readonly unknown[]
  dataUpdateCount: number
  dataUpdatedAt: number
  event: boolean
}>
export type EditorReadRestrictionSubscription = (() => void) & { scanHeld: () => void }

function canonicalResourceId(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    !/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(value)
  )
    return null
  const hex = value.replace(/-/g, '').toLowerCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Restrictive cache ingress only; a positive result never grants editor access. */
export function subscribeEditorReadRestrictions(
  client: QueryClient,
  currentScope: () => EditorReadIngressScope,
  restrict: (
    workspaceId: string,
    key: EditorResourceKey,
    delivery?: EditorAffordanceDelivery
  ) => void,
  report: (error: unknown) => void,
  restrictWrite: (
    workspaceId: string,
    key: EditorResourceKey,
    delivery?: EditorAffordanceDelivery
  ) => void = () => undefined,
  consume?: (
    workspaceId: string,
    key: EditorResourceKey,
    delivery: EditorAffordanceDelivery
  ) => void
): EditorReadRestrictionSubscription {
  const cache = client.getQueryCache()
  const apply = (
    query: {
      queryHash: string
      queryKey: readonly unknown[]
      state: { dataUpdateCount: number; dataUpdatedAt: number }
    },
    value: unknown,
    event: boolean
  ) => {
    const held = (value as { held?: unknown } | null)?.held
    if (!Array.isArray(held) || !held.every(bit => typeof bit === 'string')) return
    const readDenied = !held.includes('read')
    const writeDenied = !held.includes('write')
    if (!readDenied && !writeDenied) return
    const key = query.queryKey
    if (
      key.length !== 7 ||
      key[0] !== 'desktop-app' ||
      key[1] !== 'gfs' ||
      key[3] !== 'affordances' ||
      typeof key[2] !== 'string' ||
      typeof key[4] !== 'string' ||
      !key[4]
    )
      return
    const resourceId = canonicalResourceId(key[5])
    const qualifier = key[6]
    if (!resourceId || !qualifier || typeof qualifier !== 'object' || Array.isArray(qualifier))
      return
    try {
      if (cache.get(query.queryHash) !== query) return
      const current = currentScope()
      const queryScope = key[2]
      const scopeMatches =
        queryScope === current.scope ||
        queryScope === current.alternateScope ||
        (typeof queryScope === 'string' &&
          current.familyPrefixes?.some(prefix => queryScope.startsWith(prefix)) === true)
      if (
        !current.workspaceId ||
        !Number.isSafeInteger(current.revision) ||
        current.revision < 0 ||
        !Number.isSafeInteger(current.generation) ||
        current.generation! < 0 ||
        !scopeMatches ||
        (qualifier as { sessionGeneration?: unknown }).sessionGeneration !== current.generation
      )
        return
      const delivery: EditorAffordanceDelivery = {
        held: held as string[],
        query,
        queryKey: key,
        dataUpdateCount: query.state.dataUpdateCount,
        dataUpdatedAt: query.state.dataUpdatedAt,
        event,
      }
      const again = currentScope()
      if (
        again.revision !== current.revision ||
        again.scope !== current.scope ||
        again.alternateScope !== current.alternateScope ||
        again.generation !== current.generation ||
        again.workspaceId !== current.workspaceId ||
        cache.get(query.queryHash) !== query
      )
        return
      const resourceKey = { drive: key[4], resourceId }
      if (consume) consume(current.workspaceId, resourceKey, delivery)
      else {
        if (readDenied) restrict(current.workspaceId, resourceKey, delivery)
        if (writeDenied) restrictWrite(current.workspaceId, resourceKey, delivery)
      }
    } catch (error) {
      report(error)
    }
  }
  const unsubscribe = cache.subscribe(event => {
    if (event.type === 'updated' && event.action.type === 'success')
      apply(event.query, event.action.data, true)
  })
  const scanHeld = () => {
    // Subscribe before reading held state so a delivery cannot fall between the
    // event listener and the snapshot. Re-scan after entry birth and scope rebinds.
    for (const query of cache.getAll()) apply(query, query.state.data, false)
  }
  scanHeld()
  const stop = Object.assign(unsubscribe, { scanHeld })
  return stop
}
