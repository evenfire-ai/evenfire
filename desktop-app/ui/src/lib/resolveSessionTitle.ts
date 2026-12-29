/**
 * Session-title precedence resolver: the one place that decides which title a
 * session shows and where it came from. Rows keep their sources (what the
 * server's newest page said, what this device last wrote) and every read
 * resolves them here, so the answer never depends on the order in which pages,
 * local index reads and local writers arrived.
 *
 * `L = localTitle ?? indexTitle`. "With text" = a non-empty string.
 *
 *  | Case | First condition that holds                                      | Title          | Source        |
 *  |------|-----------------------------------------------------------------|----------------|---------------|
 *  | E/F  | a pending rename with text (in flight or offline)               | pending title  | `pending`     |
 *  | G    | a settled rename with text, and no server title seq or one ≤ it | settled title  | `settled`     |
 *  | A/C  | the server title has text                                       | server title   | `server`      |
 *  | D    | `L` has text                                                    | `L`            | `local`       |
 *  | B    | -                                                               | placeholder    | `placeholder` |
 *
 * G exists because a page requested before the server took a rename still
 * carries the title the rename replaced; only a page issued after the rename was
 * confirmed can speak for the server again.
 */

/** Pending-rename state of a queued rename. */
export type PendingRename = 'none' | 'in-flight' | 'offline'

export type TitleSource = 'pending' | 'settled' | 'server' | 'local' | 'placeholder'

/** What a feed row keeps about its server title. */
export interface SessionTitleSources {
  /** The title of the highest-sequence page that listed the row, or null. */
  serverTitle: string | null
  /** That page's issue sequence; null when no page listed the row. */
  serverTitleSeq: number | null
}

export interface PendingRenameView {
  title: string
  state: PendingRename
}

export interface SettledRename {
  /** Catalog sequence taken when the server confirmed the rename. */
  seq: number
  title: string
}

export interface ResolveSessionTitleInput {
  row: SessionTitleSources
  /** The last title this device wrote live for the session, or null (one per session, not per feed). */
  localTitle: string | null
  pending: PendingRenameView | null
  settled: SettledRename | null
  /** The local index's title for the session, or null. */
  indexTitle: string | null
  placeholder: string
}

export interface ResolvedSessionTitle {
  title: string
  source: TitleSource
}

function hasText(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.length > 0
}

export function resolveSessionTitle(input: ResolveSessionTitleInput): ResolvedSessionTitle {
  const { row, pending, settled } = input
  if (pending !== null && pending.state !== 'none' && hasText(pending.title)) {
    return { title: pending.title, source: 'pending' }
  }
  if (
    settled !== null &&
    hasText(settled.title) &&
    (row.serverTitleSeq === null || row.serverTitleSeq <= settled.seq)
  ) {
    return { title: settled.title, source: 'settled' }
  }
  if (hasText(row.serverTitle)) return { title: row.serverTitle, source: 'server' }
  const local = input.localTitle ?? input.indexTitle
  if (hasText(local)) return { title: local, source: 'local' }
  return { title: input.placeholder, source: 'placeholder' }
}
