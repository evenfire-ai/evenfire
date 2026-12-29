import type { DbClient } from '../db.js'

/**
 * The thread participation of External channels' bots, for Slack and Teams
 * (table `communication_channel_thread_participation`, migration
 * COMMUNICATION_CHANNEL_THREAD_PARTICIPATION_MIGRATION).
 *
 * The state of channel A in a thread (conversation, root) is computed on every
 * read from the rows of that thread:
 * - `none`: A has no row;
 * - `sole`: A has a row, its `shared_since` is empty, and no other channel has
 *   a row for the same conversation and root;
 * - `shared`: A has a row, and its `shared_since` is set or another channel has
 *   a row for the same conversation and root.
 *
 * Each function runs one statement on the client it is given, committed on its
 * own, with no transaction around them: the caller decides which statements a
 * message needs, and their order. Each channel writes only its own row.
 * `shared_since` is never cleared, so a shared thread stays shared.
 */

export type ThreadState = 'none' | 'sole' | 'shared'

export type ThreadKey = {
  /** `<namespace>/<name>` of the receiving channel. */
  communicationChannelRef: string
  conversationId: string
  threadRootId: string
}

/**
 * Inserts A's row for the thread, already shared when `shared` is true. When the
 * row exists, `shared` true sets its `shared_since` if it is empty; a set value
 * is kept, and `shared` false changes nothing.
 */
export async function insertThreadParticipation(
  db: Pick<DbClient, 'query'>,
  key: ThreadKey,
  options: { shared: boolean }
): Promise<void> {
  await db.query(
    `INSERT INTO communication_channel_thread_participation AS participation
       (communication_channel_ref, conversation_id, thread_root_id, shared_since)
     VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END)
     ON CONFLICT (communication_channel_ref, conversation_id, thread_root_id) DO UPDATE
        SET shared_since = EXCLUDED.shared_since
      WHERE participation.shared_since IS NULL AND EXCLUDED.shared_since IS NOT NULL`,
    [key.communicationChannelRef, key.conversationId, key.threadRootId, options.shared]
  )
}

/**
 * A's state in the thread, from one read of every channel's row for the same
 * conversation and root.
 */
export async function readThreadState(
  db: Pick<DbClient, 'query'>,
  key: ThreadKey
): Promise<ThreadState> {
  const result = await db.query(
    `SELECT communication_channel_ref, shared_since IS NOT NULL AS shared
       FROM communication_channel_thread_participation
      WHERE conversation_id = $1 AND thread_root_id = $2`,
    [key.conversationId, key.threadRootId]
  )
  const rows = result.rows as Array<{ communication_channel_ref: string; shared: boolean }>
  const own = rows.find(row => row.communication_channel_ref === key.communicationChannelRef)
  if (!own) return 'none'
  if (own.shared) return 'shared'
  return rows.some(row => row.communication_channel_ref !== key.communicationChannelRef)
    ? 'shared'
    : 'sole'
}

/** Sets `shared_since` on A's row when it is empty. A set value is kept. */
export async function markThreadShared(db: Pick<DbClient, 'query'>, key: ThreadKey): Promise<void> {
  await db.query(
    `UPDATE communication_channel_thread_participation
        SET shared_since = now()
      WHERE communication_channel_ref = $1
        AND conversation_id = $2
        AND thread_root_id = $3
        AND shared_since IS NULL`,
    [key.communicationChannelRef, key.conversationId, key.threadRootId]
  )
}
