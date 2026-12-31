import type { Administrator, OperatorLink } from './administrators.types'

type Named = Pick<Administrator, 'id' | 'name' | 'email'>

/** Who works with the link, as "Active for …". An unknown Desktop user is shown by the id. */
export function describeLinkOwner(link: OperatorLink, people: readonly Named[]): string {
  // It names nobody's member account, so it is not access that this person has.
  if (link.parentKind === 'control_admin') {
    return 'Link of the earlier admin account, can be revoked'
  }
  if (link.desktopUserId === link.canonicalAdminUserId) return 'Active for their own Desktop user'
  const user = people.find(person => person.id === link.desktopUserId)
  return `Active for Desktop user ${user ? user.name || user.email : link.desktopUserId}`
}
