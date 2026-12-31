import { type AuthorityState, cachedIdentityFloor } from './authorityMode.js'
import { currentAuthority } from './currentAuthority.js'

/**
 * The authority of this deployment, for what members do with their own account. It
 * goes on in every mode, and only does it differently.
 *
 * The release floor alone says that there are old accounts, so a deployment with them
 * gets no query for this. So does one with unified accounts that has lost its floor:
 * whoever would give an account away then has to look at the record as well.
 */
export async function authorityModeForMembers(): Promise<AuthorityState['mode']> {
  const floor = await cachedIdentityFloor()
  if (floor !== 'unreadable' && floor.authority === null) return 'legacy'
  return (await currentAuthority()).mode
}
