import type { PendingRenameView, SettledRename } from '@lib/resolveSessionTitle'
import { nextCatalogSequence } from '../useChatStore'
import type { PendingRenameEntry } from './sessionRenames.types'

/**
 * The user's renames, per chat: the one still waiting for the server
 * (pending) and the last one the server confirmed (settled).
 *
 * Only a 200 for the key's current entry writes the settled rename: a rejected
 * rename never reached the server, so the settled title is still what the
 * server holds; a superseded rename's late 200 would stamp a title the user
 * already replaced. The settled sequence is taken from the catalog clock when
 * the 200 lands, so a page requested before it may still carry the old title
 * and one requested after it speaks for the server again.
 */
export interface SessionRenames {
  current: (key: string) => PendingRenameEntry | undefined
  entries: () => PendingRenameEntry[]
  /** Makes `entry` the key's current rename; returns the one it replaced. */
  register: (key: string, entry: PendingRenameEntry) => PendingRenameEntry | undefined
  /** The local write of `entry` failed: hands the key back to `previous` if it is still waiting. */
  restore: (
    key: string,
    entry: PendingRenameEntry,
    previous: PendingRenameEntry | undefined
  ) => void
  /** The server took `entry` (200). Returns whether it was current. */
  confirm: (key: string, entry: PendingRenameEntry) => boolean
  /** The server refused `entry`; the caller rolls the title back. Returns whether it was current. */
  reject: (key: string, entry: PendingRenameEntry) => boolean
  /** `entry` ends without an answer about the title (revoked host, another user). */
  revoke: (key: string, entry: PendingRenameEntry) => boolean
  /** Another user identity: every pending and settled rename goes. */
  clear: () => void
  pending: (key: string) => PendingRenameView | null
  settled: (key: string) => SettledRename | null
  /**
   * Whether a title a page with `issueSeq` reported can still stand for the
   * server: nothing pending, and no rename confirmed after that page left.
   */
  reportedTitleIsCurrent: (key: string, issueSeq: number) => boolean
}

/**
 * `onChange` is called after every mutation: the lists resolve titles with the
 * pending and settled renames, so their projection must be refreshed (C19-9).
 */
export function createSessionRenames(onChange: () => void = () => undefined): SessionRenames {
  const pendingByKey = new Map<string, PendingRenameEntry>()
  const settledByKey = new Map<string, SettledRename>()

  const leave = (key: string, entry: PendingRenameEntry): boolean => {
    entry.settled = true
    if (pendingByKey.get(key) !== entry) return false
    pendingByKey.delete(key)
    onChange()
    return true
  }

  return {
    current: key => pendingByKey.get(key),
    entries: () => [...pendingByKey.values()],
    register: (key, entry) => {
      const previous = pendingByKey.get(key)
      pendingByKey.set(key, entry)
      onChange()
      return previous
    },
    restore: (key, entry, previous) => {
      if (pendingByKey.get(key) === entry && previous && !previous.settled) {
        pendingByKey.set(key, previous)
        entry.settled = true
        onChange()
        return
      }
      leave(key, entry)
    },
    confirm: (key, entry) => {
      if (!leave(key, entry)) return false
      settledByKey.set(key, { seq: nextCatalogSequence(), title: entry.title })
      onChange()
      return true
    },
    reject: leave,
    revoke: leave,
    clear: () => {
      pendingByKey.clear()
      settledByKey.clear()
      onChange()
    },
    pending: key => {
      const entry = pendingByKey.get(key)
      return entry ? { title: entry.title, state: entry.state } : null
    },
    settled: key => settledByKey.get(key) ?? null,
    reportedTitleIsCurrent: (key, issueSeq) => {
      if (pendingByKey.has(key)) return false
      const settled = settledByKey.get(key)
      return settled === undefined || issueSeq > settled.seq
    },
  }
}
