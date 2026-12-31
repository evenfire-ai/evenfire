import type { DbClient } from '../../db.js'

const MEMBER_BUSY =
  'Nothing was changed. Someone else is changing this member, or one of their connectors is being renewed. Try again in a moment.'

/** For the person who completes an invitation that replaces its inviter. */
export const REPLACED_ADMIN_BUSY =
  'Nothing was changed. Someone else is changing the administrator you replace, or one of their connectors is being renewed. Try again in a moment.'

/**
 * A removal that could not get its locks. Its transaction rolled back, so
 * nothing was changed, and the same request can be sent again. `message` is
 * for the person who sent it.
 */
export class MemberRemovalBusyError extends Error {
  readonly code = 'removal_busy'

  constructor(cause: unknown, message: string = MEMBER_BUSY) {
    super(message, { cause })
    this.name = 'MemberRemovalBusyError'
  }
}

export function sqlStateOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' ? code : undefined
}

/**
 * The error that a removal ends with. A lock that is not available (55P03) and
 * a deadlock (40P01) are always about locks, wherever the removal meets them.
 * Every other error stays as it is.
 */
export function removalError(error: unknown, busyMessage?: string): unknown {
  if (error instanceof MemberRemovalBusyError) {
    return busyMessage ? new MemberRemovalBusyError(error.cause, busyMessage) : error
  }
  const sqlState = sqlStateOf(error)
  return sqlState === '55P03' || sqlState === '40P01'
    ? new MemberRemovalBusyError(error, busyMessage)
    : error
}

/**
 * The client for the statements that take the locks of a removal. The time limit
 * of the pool ends a wait for a lock with the same SQLSTATE as a slow statement
 * (57014), so only these statements turn it into {@link MemberRemovalBusyError}.
 */
export function removalLocks(db: DbClient): DbClient {
  return {
    query: async (text, values) => {
      try {
        return await db.query(text, values)
      } catch (error) {
        throw sqlStateOf(error) === '57014' ? new MemberRemovalBusyError(error) : error
      }
    },
  }
}
