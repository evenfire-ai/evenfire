import { type DbClient, pool } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'
import { type AuthorityState, cachedIdentityFloor, readAuthority } from './authorityMode.js'

const logger = rootLogger.child({ module: 'identity-authority' })

let lastSeen: string | undefined

/**
 * The authority of this deployment now. The record is read on every call, so
 * that a change of it needs no restart.
 */
export async function currentAuthority(
  db: Pick<DbClient, 'query'> = pool
): Promise<AuthorityState> {
  const floor = await cachedIdentityFloor()
  const authority: AuthorityState =
    floor === 'unreadable'
      ? { mode: 'unverifiable', reason: 'floor_unreadable' }
      : await readAuthority(db, floor)

  // Clients are told only that administration is unavailable.
  const seen = authority.mode === 'unverifiable' ? authority.reason : authority.mode
  if (seen !== lastSeen) {
    if (authority.mode === 'unverifiable') {
      logger.error(
        { event: 'identity_authority_unverifiable', reason: authority.reason },
        'The administrator authority of this deployment cannot be verified; administration, setup and team creation by members are closed'
      )
    } else if (lastSeen !== undefined) {
      logger.info(
        { event: 'identity_authority_changed', mode: authority.mode },
        'The administrator authority of this deployment changed'
      )
    }
    lastSeen = seen
  }
  return authority
}
