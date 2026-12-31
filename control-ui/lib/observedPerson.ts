import { type AdminUserContext, getAdminUserContext } from './api'
import type { ObservedPerson } from './observedPerson.types'

/** Throws when control-api answered as it does to an old account. */
export function observedPersonOf(context: AdminUserContext): ObservedPerson {
  if (context.adminGeneration === undefined) {
    throw Object.assign(new Error('no unified accounts'), { code: 'unified_accounts_required' })
  }
  return {
    id: context.id,
    name: context.displayName || context.name || context.email,
    email: context.email,
    isAdministrator: context.isAdministrator === true,
    isRemoved: context.lifecycleState === 'retired',
    generation: context.adminGeneration,
  }
}

export async function readObservedPerson(userId: string): Promise<ObservedPerson> {
  return observedPersonOf(await getAdminUserContext(userId))
}

/** What somebody else has changed since the page showed the person. */
export function describeDifference(before: ObservedPerson, now: ObservedPerson): string {
  const differences = [
    before.isRemoved !== now.isRemoved ? 'They have been removed.' : '',
    before.email !== now.email ? `Their email address is ${now.email} now.` : '',
    before.name !== now.name ? `Their name is ${now.name} now.` : '',
    before.isAdministrator !== now.isAdministrator
      ? now.isAdministrator
        ? 'They are an administrator now.'
        : 'They are not an administrator any more.'
      : '',
  ].filter(Boolean)
  // The generation also rises with a new password, which no answer shows.
  return differences.length > 0 ? differences.join(' ') : 'Their password or access was changed.'
}
