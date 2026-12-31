import { rootLogger } from '../../observability/logger.js'

/**
 * Every change of an account's rights also goes to the log, outside the
 * database. A restore from a backup undoes the later changes without a trace in
 * the database, and these lines are where an operator finds them.
 */
const logger = rootLogger.child({ module: 'account-changes' })

export type AccountChangeAction =
  | 'promote'
  | 'demote'
  | 'retire'
  | 'restore'
  | 'password_change'
  | 'email_change'
  | 'first_setup'
  /** Somebody accepted an invitation, and is an administrator with a new account. */
  | 'invitation_accepted'
  | 'recovery'
  /** A recovery that also set a new password. */
  | 'recovery_with_new_credential'
  | 'activation'
  | 'channel_exclusion'
  /** Every session ended, and everything open with it, after a backup was restored. */
  | 'database_restore'

/** Who made the change. A deployment operator runs a command and has no id. */
type AccountChangeActor =
  | { actorKind: 'control_admin' | 'canonical_admin' | 'platform_user'; actorId: string }
  | { actorKind: 'deployment_operator'; actorId: null }

/** The account that was changed. A restored database has no single one. */
type ChangedAccount =
  | { action: Exclude<AccountChangeAction, 'database_restore'>; userId: string }
  | { action: 'database_restore'; userId: null }

export type AccountChange = AccountChangeActor &
  ChangedAccount & {
    /**
     * Its administrator generation after the change, in decimal. Null means that the row
     * is gone, or that the change was made by a statement from the time of the old
     * accounts, which does not return the number.
     */
    generation: string | null
    /**
     * Only when the connection was lost at COMMIT: the change was made or was not, and the
     * database says which. The generation is the one that it has if it was made.
     */
    outcome?: 'unknown'
  }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DECIMAL_RE = /^[0-9]+$/

// The types cannot keep an address or a name out of a string, so only a value of
// the expected shape is written. A line with a marker is better than no line.
const only = (shape: RegExp, value: unknown, marker: string) =>
  typeof value === 'string' && shape.test(value) ? value : marker

/**
 * Call this after the transaction of the change has committed: a change that was
 * rolled back must leave no line. If nobody knows whether it has committed, call it
 * with `outcome`. It never throws, so that a broken logger cannot turn a committed
 * change into an error for the caller.
 */
export function logAccountChange(change: AccountChange): void {
  try {
    const { action, userId, actorKind, actorId, generation, outcome } = change
    logger[outcome ? 'warn' : 'info'](
      {
        event: 'account_authority_changed',
        action,
        userId: action === 'database_restore' ? null : only(UUID_RE, userId, 'invalid_id'),
        actorKind,
        actorId: actorKind === 'deployment_operator' ? null : only(UUID_RE, actorId, 'invalid_id'),
        generation: generation === null ? null : only(DECIMAL_RE, generation, 'invalid_generation'),
        ...(outcome && { outcome }),
      },
      outcome
        ? 'The connection was lost while an account authority change was committed'
        : 'Account authority changed'
    )
  } catch {
    // Dropped on purpose: the change is committed, and the logger that would
    // report this failure is the one that failed.
  }
}
