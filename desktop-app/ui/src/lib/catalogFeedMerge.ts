import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import type {
  CatalogFeedChain,
  CatalogFeedMergeOptions,
  CatalogFeedMergeResult,
  CatalogFeedPage,
  CatalogFeedRow,
} from '@lib/catalogFeedMerge.types'
import { compareText } from '@lib/compareText'
import { resolveLegacySessionTitle } from '@lib/legacyResolveSessionTitle'
import type { CatalogSessionItem } from '../../../src/types'

/**
 * How one page of the session catalog folds into a feed of the chat list.
 *
 * A feed holds the rows of one filter (`all` or one agent). Rows that a page of
 * the current cursor chain brought or confirmed are "in chain"; every other row
 * (read from the local index, inserted by local activity, opened from a deep
 * link, or left over from a chain a later head replaced) is "out of chain".
 *
 * Every published head opens a new chain: what lies beyond the head comes back
 * through tails of that chain. A head can therefore drop whatever the server no
 * longer reports, while a tail only adds and updates.
 *
 * Rows of one page, by key (first match wins):
 *
 *  | # | In page | In prev                                   | Kind | Result                                      |
 *  |---|---------|-------------------------------------------|------|---------------------------------------------|
 *  | 1 | yes     | yes                                       | any  | server fields, in chain, max activity, local fields kept |
 *  | 2 | yes     | no                                        | any  | new server row, in chain                    |
 *  | 3 | no      | out of chain, agent in `filteredAgents`   | head | kept as it was                              |
 *  | 4 | -       | -                                         | -    | retired (in-chain rows past the page's range; a head now opens a new chain); the other rows keep their numbers, which tests and `keptByRow5` cite |
 *  | 5 | no      | any other                                 | head | dropped unless kept by an exception; kept rows leave the chain |
 *  | 6 | no      | yes                                       | tail | kept as it was                              |
 *
 * Row 3 only covers out-of-chain rows: a filtered agent's rows of the replaced
 * chain fall to row 5 and are dropped like any other, and come back with the
 * head the caller forces when the agent is released.
 *
 * Row 5 keeps a local candidate (a chat born here that the server never took a
 * turn of, or local activity younger than the outbox grace), a row with local activity issued after the
 * page (`localActivitySeq > issueSeq`) and the active chat in its own agent's
 * feed.
 */

/** Agent refs never contain ':', so the key is unambiguous. */
export function catalogFeedRowKey(row: { agent: string; chatId: string }): string {
  return `${row.agent}:${row.chatId}`
}

/**
 * A chat born here stays a draft until the server takes a turn of it, not until
 * it has a message: a first send that failed keeps its turn, and one the server
 * refused is withdrawn without lowering the count. Either way the catalog has
 * nothing to list, and this row is the only place to send it again from.
 */
export function isLocalOnlyCandidate(row: CatalogFeedRow, now: number): boolean {
  return (
    (row.origin === 'local' && !row.serverAcknowledged) ||
    (row.localActivityAt !== null && now - row.localActivityAt < CATALOG_LAG_GRACE_MS)
  )
}

/** Newest first, a row never seen last, then by agent and chat id. */
export function compareCatalogFeedRows(a: CatalogFeedRow, b: CatalogFeedRow): number {
  if (a.lastActivityAt !== b.lastActivityAt) {
    if (a.lastActivityAt === null) return 1
    if (b.lastActivityAt === null) return -1
    return b.lastActivityAt - a.lastActivityAt
  }
  return compareText(a.agent, b.agent) || compareText(a.chatId, b.chatId)
}

function keptByRow5(row: CatalogFeedRow, options: CatalogFeedMergeOptions): boolean {
  return (
    isLocalOnlyCandidate(row, options.now) ||
    (row.localActivitySeq !== null && row.localActivitySeq > options.issueSeq) ||
    catalogFeedRowKey(row) === options.activeKey
  )
}

/**
 * A listed session is not proof that the server took a turn: mcp-host also
 * lists a session created by a model change in a chat whose first send failed.
 * A listed message is: the server stores the user's message when the turn starts.
 */
function serverTookATurn(item: CatalogSessionItem): boolean {
  return item.messageCount > 0
}

function confirmedRow(
  prev: CatalogFeedRow,
  item: CatalogSessionItem,
  chainId: number,
  options: CatalogFeedMergeOptions
): CatalogFeedRow {
  const serverActivityAt = Date.parse(item.lastActivityAt)
  const { title } = resolveLegacySessionTitle({
    inCache: true,
    // The row's own title may predate a rename still in flight (written by a
    // path that does not know about it), so the pending title is asked for.
    localTitle: options.renameTitle(item.agent, item.chatId) ?? prev.title,
    serverTitle: item.title,
    pendingRename: options.renameState(item.agent, item.chatId, options.issueSeq),
    placeholder: options.placeholderFor(item.chatId),
  })
  return {
    ...prev,
    title,
    // A provisional row is born without activity (null); the page replaces that
    // instead of comparing against it. Activity stamped since is still kept.
    lastActivityAt:
      prev.lastActivityAt === null
        ? serverActivityAt
        : Math.max(prev.lastActivityAt, serverActivityAt),
    chainId,
    serverActivityAt,
    messageCount: item.messageCount,
    serverAcknowledged: prev.serverAcknowledged || serverTookATurn(item),
    provisional: false,
  }
}

function serverRow(
  item: CatalogSessionItem,
  chainId: number,
  options: CatalogFeedMergeOptions
): CatalogFeedRow {
  const serverActivityAt = Date.parse(item.lastActivityAt)
  // A row the feed does not have yet has no title of its own; a rename still in
  // flight (made from another feed) is the only local title that can win.
  const pendingTitle = options.renameTitle(item.agent, item.chatId)
  const { title } = resolveLegacySessionTitle({
    inCache: pendingTitle !== null,
    ...(pendingTitle !== null ? { localTitle: pendingTitle } : {}),
    serverTitle: item.title,
    pendingRename: options.renameState(item.agent, item.chatId, options.issueSeq),
    placeholder: options.placeholderFor(item.chatId),
  })
  return {
    agent: item.agent,
    chatId: item.chatId,
    title,
    lastActivityAt: serverActivityAt,
    chainId,
    serverActivityAt,
    localActivityAt: null,
    localActivitySeq: null,
    origin: null,
    serverAcknowledged: serverTookATurn(item),
    messageCount: item.messageCount,
    unreadTerminal: false,
    lastTerminalAt: null,
    provisional: false,
  }
}

/**
 * Folds `page` into `prev` by the table above. A tail is applied to `chain`
 * as given and carries no chain id of its own, so the merge cannot tell a tail
 * of a chain a later head replaced: the caller must drop a tail whose request
 * was made for a chain id other than the feed's current one.
 */
export function mergeCatalogFeedPage(
  prev: readonly CatalogFeedRow[],
  chain: CatalogFeedChain,
  brokenStreak: number,
  page: CatalogFeedPage,
  kind: 'head' | 'tail',
  options: CatalogFeedMergeOptions
): CatalogFeedMergeResult {
  const cursor = page.nextCursor ?? null
  const nextChain: CatalogFeedChain =
    kind === 'head'
      ? {
          id: options.nextChainId(),
          status: cursor ? 'open' : 'end',
          cursor,
          tailError: brokenStreak >= 2,
        }
      : { ...chain, status: cursor ? 'open' : 'end', cursor }

  const pageByKey = new Map<string, CatalogSessionItem>()
  for (const item of page.items) {
    const key = catalogFeedRowKey(item)
    if (!pageByKey.has(key)) pageByKey.set(key, item)
  }

  const rows: CatalogFeedRow[] = []
  const seen = new Set<string>()
  for (const row of prev) {
    const key = catalogFeedRowKey(row)
    if (seen.has(key)) continue
    seen.add(key)
    const item = pageByKey.get(key)
    if (item) {
      rows.push(confirmedRow(row, item, nextChain.id, options)) // row 1
    } else if (kind === 'tail') {
      rows.push(row) // row 6
    } else if (row.chainId !== chain.id && options.filteredAgents.has(row.agent)) {
      rows.push(row) // row 3
    } else if (keptByRow5(row, options)) {
      rows.push(row.chainId === null ? row : { ...row, chainId: null }) // row 5, kept
    }
  }
  for (const [key, item] of pageByKey) {
    if (!seen.has(key)) rows.push(serverRow(item, nextChain.id, options)) // row 2
  }

  return { rows: rows.sort(compareCatalogFeedRows), chain: nextChain }
}
