import { compareText } from '@lib/compareText'

function sortableTimestamp(value: string): number {
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : 0
}

interface SortableCatalogRow {
  updatedAt: string
  agentRef?: string
  id?: string
}

/**
 * Newest first, then by Host and chat id, so the order of rows with the same
 * time does not depend on which Host's catalog arrived first. An unparseable
 * timestamp sorts as the epoch.
 */
export function byUpdatedDesc(a: SortableCatalogRow, b: SortableCatalogRow): number {
  return (
    sortableTimestamp(b.updatedAt) - sortableTimestamp(a.updatedAt) ||
    compareText(a.agentRef ?? '', b.agentRef ?? '') ||
    compareText(a.id ?? '', b.id ?? '')
  )
}
