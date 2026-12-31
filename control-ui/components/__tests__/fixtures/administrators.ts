import type { Administrator, OperatorLink } from '@lib/administrators.types'
import type { AdminUserContext } from '@lib/api'

/**
 * Answers of control-api with unified accounts. The fields are those that the named code
 * builds, and the tests of control-api check them against PostgreSQL.
 */

export const ADA = '11111111-1111-4111-8111-111111111111'
export const BO = '22222222-2222-4222-8222-222222222222'
export const CLEO = '33333333-3333-4333-8333-333333333333'

/** listAdministrators in control-api/src/services/identity/administratorInvitations.ts. */
export const administrator = (over: Partial<Administrator> = {}): Administrator => ({
  id: ADA,
  name: 'Ada',
  email: 'ada@example.com',
  adminGeneration: '1',
  createdAt: '2026-12-01T10:00:00.000Z',
  isSetupOnly: false,
  gfsOperatorLinkStatus: 'none',
  isCurrent: false,
  ...over,
})

/** getAdminUserContext `withDesignation` in control-api/src/services/directory/users.ts. */
export const personContext = (over: Partial<AdminUserContext> = {}): AdminUserContext => ({
  id: BO,
  email: 'bo@example.com',
  name: 'Bo',
  picture: null,
  displayName: null,
  channels: { emails: [], slackUserNames: [], telegramIds: [] },
  isAdministrator: false,
  adminGeneration: '9007199254740993',
  lifecycleState: 'active',
  ...over,
})

/** The same for the session of an old account. */
export const oldPersonContext = (): AdminUserContext => {
  const {
    isAdministrator: _mark,
    adminGeneration: _number,
    lifecycleState: _state,
    ...old
  } = personContext()
  return old
}

/** readCanonicalOperatorLink in control-api/src/routes/admin/canonicalOperatorLinks.ts. */
export const operatorLink = (over: Partial<OperatorLink> = {}): OperatorLink => ({
  gfsOperatorLinkStatus: 'active',
  canonicalAdminUserId: ADA,
  parentKind: 'canonical_admin',
  desktopUserId: ADA,
  generation: 1,
  rowVersion: 1,
  revocationReason: null,
  parentGeneration: '9007199254740993',
  predecessorId: null,
  lineageGeneration: 1,
  ...over,
})
