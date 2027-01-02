import type { GrantedAccess } from './membershipGrants.js'

export const CATALOG_SECTIONS = ['hosts', 'contexts', 'connectors', 'apps', 'workflows'] as const
export type CatalogSection = (typeof CATALOG_SECTIONS)[number]

/**
 * The sections a request asks for with its `sections` parameter: all without it,
 * or null when it is not a list of distinct section names separated by commas.
 */
export function parseCatalogSections(raw: unknown): ReadonlySet<CatalogSection> | null {
  if (raw === undefined) return new Set(CATALOG_SECTIONS)
  if (typeof raw !== 'string') return null
  const names = raw.split(',')
  const asked = new Set(CATALOG_SECTIONS.filter(section => names.includes(section)))
  return asked.size === names.length ? asked : null
}

export type CatalogErrorCode = 'source_unavailable' | 'timeout' | 'grant_status_unavailable'

export type Section<T> =
  | { status: 'ok'; items: T[] }
  | { status: 'partial'; items: T[]; errors: Array<{ code: CatalogErrorCode }> }
  | { status: 'error'; errors: Array<{ code: CatalogErrorCode }> }
  | { status: 'not_requested' }

/**
 * A section, from what the reads it depends on gave. Without its whole list, or
 * with nothing left to show after failing to read some element, there is no list:
 * an empty one would tell the client that nothing exists.
 */
export function catalogSection<T>(reads: {
  /** The failures of the reads that the whole list depends on. */
  list: readonly CatalogErrorCode[]
  /** The failures of the reads that only some of the items depend on. */
  elements: readonly CatalogErrorCode[]
  items: T[]
}): Section<T> {
  const errors = [...new Set([...reads.list, ...reads.elements])].map(code => ({ code }))
  if (reads.list.length > 0) return { status: 'error', errors }
  if (reads.elements.length === 0) return { status: 'ok', items: reads.items }
  return reads.items.length === 0
    ? { status: 'error', errors }
    : { status: 'partial', items: reads.items, errors }
}

/** For display only: nothing is authorized with it. */
export type CatalogAccess = GrantedAccess
