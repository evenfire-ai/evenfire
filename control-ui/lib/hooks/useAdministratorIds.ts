'use client'

import { useMemo } from 'react'
import { useAdministrators } from './useAdministrators'
import { useIdentityCapabilities } from './useIdentityCapabilities'

/**
 * The members who administer. They manage every team whatever their role in it, so a team
 * page offers no role for them. It is empty with the old accounts, and also when the list
 * could not be read: a role that is changed then does no harm.
 */
export function useAdministratorIds(): ReadonlySet<string> {
  const { capabilities } = useIdentityCapabilities()
  const { list } = useAdministrators(capabilities?.identityMode === 'canonical')
  return useMemo(() => new Set(list?.admins.map(({ id }) => id)), [list])
}
