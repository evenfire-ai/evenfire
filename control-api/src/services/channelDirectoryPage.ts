import { createHash } from 'node:crypto'

/** Rows of one directory page. */
export const CHANNEL_DIRECTORY_PAGE_SIZE = 50
const SEARCH_MAX_CHARACTERS = 100
const CURSOR_VERSION = 1
/** Longer than any cursor `encodeCursor` writes. */
const CURSOR_MAX_LENGTH = 512

export type ChannelDirectoryQuery = {
  list: 'people' | 'teams'
  /** Trimmed; `null` when the request has no search text. */
  search: string | null
  includeEmail: boolean
  /** Rows the pages before this one hold. */
  offset: number
}

type DirectoryCursor = { v: typeof CURSOR_VERSION; offset: number; queryHash: string }

/** What a cursor is valid for: the channel and every option that changes the list. */
function directoryQueryHash(
  communicationChannelRef: string,
  query: Omit<ChannelDirectoryQuery, 'offset'>
): string {
  return createHash('sha256')
    .update(JSON.stringify([communicationChannelRef, query.list, query.search, query.includeEmail]))
    .digest('hex')
}

/** Holds an offset, because a position by row would carry a name or an id. */
function encodeCursor(cursor: DirectoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function decodeCursor(value: unknown): DirectoryCursor | null {
  if (typeof value !== 'string' || value.length > CURSOR_MAX_LENGTH) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    // Text that is not JSON is no cursor of this service: the request answers 400.
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const { v, offset, queryHash } = parsed as Record<string, unknown>
  if (v !== CURSOR_VERSION || typeof queryHash !== 'string') return null
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset <= 0) return null
  return { v, offset, queryHash }
}

/**
 * The list, search, email option and page of a directory request, or `null`
 * when one of them is not valid. A cursor of another channel, list, search or
 * email option is not valid.
 */
export function parseChannelDirectoryQuery(
  body: Record<string, unknown>,
  communicationChannelRef: string
): ChannelDirectoryQuery | null {
  const { list, search, includeEmail = false, cursor } = body
  if (list !== 'people' && list !== 'teams') return null
  if (typeof includeEmail !== 'boolean') return null
  if (search !== undefined && typeof search !== 'string') return null
  if (search !== undefined && [...search].length > SEARCH_MAX_CHARACTERS) return null
  const query: Omit<ChannelDirectoryQuery, 'offset'> = {
    list,
    search: search?.trim() || null,
    includeEmail,
  }
  if (cursor === undefined) return { ...query, offset: 0 }
  const decoded = decodeCursor(cursor)
  if (decoded === null) return null
  if (decoded.queryHash !== directoryQueryHash(communicationChannelRef, query)) return null
  return { ...query, offset: decoded.offset }
}

/** The text without case and accents. */
function folded(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

type NamedRow = { id: string; shownName: string | null }

const nameOrder = new Intl.Collator('en')

/** By shown name, then by id; rows without a shown name last. */
export function compareByShownName(left: NamedRow, right: NamedRow): number {
  if ((left.shownName === null) !== (right.shownName === null)) {
    return left.shownName === null ? 1 : -1
  }
  const byName = nameOrder.compare(left.shownName ?? '', right.shownName ?? '')
  if (byName !== 0) return byName
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/**
 * The page of `rows` the query asks for, in the directory order. A search keeps
 * the rows whose shown name holds the text, so a row without one never matches.
 */
export function channelDirectoryPage<T extends NamedRow>(
  rows: readonly T[],
  communicationChannelRef: string,
  query: ChannelDirectoryQuery
): { rows: T[]; nextCursor?: string } {
  const needle = query.search === null ? null : folded(query.search)
  const matches = rows
    .filter(
      row => needle === null || (row.shownName !== null && folded(row.shownName).includes(needle))
    )
    .sort(compareByShownName)
  const end = query.offset + CHANNEL_DIRECTORY_PAGE_SIZE
  const page = matches.slice(query.offset, end)
  if (matches.length <= end) return { rows: page }
  const nextCursor = encodeCursor({
    v: CURSOR_VERSION,
    offset: end,
    queryHash: directoryQueryHash(communicationChannelRef, query),
  })
  return { rows: page, nextCursor }
}
