import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

/**
 * With unified accounts a person is found by the binding key of their address,
 * `lower(btrim(email))`, and by nothing else: a place with another rule finds nobody
 * for an address that is stored with capitals or outer spaces, or somebody else. The
 * census names every place that compares an address, and its check in CI fails for one
 * that is not listed. So this test reads the places from there.
 *
 * It only looks for the name of such a comparison in the text of a place. It does not
 * see an old comparison beside the new one, nor a place that compares invitations and
 * no account. identity.addressChange.realPostgres.integration.test.ts asks the places.
 */

type Row = { path: string; symbol: string; reads: string[]; emailLookup: boolean }

const repositoryFile = (path: string) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

const census = JSON.parse(repositoryFile('docs/architecture/identity-authority-census.json')) as {
  rows: Row[]
}

/** What compares by the key, or asks one of the functions that do. */
const BY_THE_KEY = new RegExp(
  [
    'findUserByBinding',
    'storedAddressOf',
    'hasProviderAddress',
    'invitedAddressAtSignIn',
    'belongsToAccount',
    'sameBindingKey',
    'sameMailboxWithBindingKey',
    'lockUserIdByBindingKey',
    // In invitationStore.ts, with lockUserIdByBindingKey.
    'lockInvitationUserByEmail',
    // A place that has both rules, and asks or is told which one holds.
    'usesBindingKey',
    'unifiedAccounts',
  ]
    .map(name => `\\b${name}\\b`)
    .concat('lower\\(btrim\\(')
    .join('|')
)

const OLD_ACCOUNTS = 'only while old accounts administer'
const FOUND_BY_ID = 'finds the row by its id, and compares the text that was read from it'
const STORED = 'gets the address as the account stores it, or serves old accounts'
const SEARCH = 'a search for a part of a name or an address'

/** Every other place, by name, and why it may compare differently. */
const EXCEPTIONS: Record<string, string> = {
  'routes/admin/controlAdmins.ts GET /admin/settings/bridge-status': OLD_ACCOUNTS,
  'services/adminAuthService.ts findInviterDesktopUser': OLD_ACCOUNTS,
  'services/adminAuthService.ts listControlAdmins': OLD_ACCOUNTS,
  'services/adminAuthService.ts replaceInviterInTransaction': OLD_ACCOUNTS,
  'services/directory/adminProvisioning.ts findMemberByEmail': OLD_ACCOUNTS,
  'services/directory/memberAccessEnd.ts endAcceptedInvitationsInTransaction': OLD_ACCOUNTS,
  'services/directory/login.ts findFirstActiveMembership': OLD_ACCOUNTS,
  'services/directory/membership.ts getPendingMemberInvitationForEmail': OLD_ACCOUNTS,
  'services/directory/memberPassword.ts redeemWithOldAccounts': OLD_ACCOUNTS,
  'services/directory/memberPassword.ts updateUserPassword': OLD_ACCOUNTS,
  'services/directory/users.ts updateAdminUserContext': OLD_ACCOUNTS,
  'services/identityMigration/classification.ts matchesOf':
    'compares the old accounts with the member accounts before they are unified',
  'services/directory/membership.ts searchDirectory': SEARCH,
  'services/directory/users.ts listUsers': SEARCH,
  'services/auth/administratorPassword.ts signInVerified': FOUND_BY_ID,
  'services/identity/firstSetup.ts designateMember': FOUND_BY_ID,
  'services/auth/passwordCredentialVerification.ts finalizePasswordEvaluation': FOUND_BY_ID,
  'services/auth/passwordCredentialVerification.ts markPasswordEvaluationRunning': FOUND_BY_ID,
  'services/auth/passwordSessionAuthentication.ts authenticatePasswordAndIssueSession': FOUND_BY_ID,
  'services/directory/invitationStore.ts lockPasswordResetUser': STORED,
}

const CONTROL_API = 'control-api/src/'

/** The text of one place: a function or a constant up to the next one, or a route. */
function sourceOf({ path, symbol }: Row): string {
  const text = repositoryFile(path)
  const route = /^[A-Z]+ (\/.*)$/.exec(symbol)?.[1]
  const start = route
    ? text.indexOf(`'${route}'`)
    : text.search(new RegExp(`^(export )?(async )?(function|const) ${symbol}\\b`, 'm'))
  if (start < 0) throw new Error(`${path} does not declare ${symbol}`)
  const rest = text.slice(start)
  const next = route
    ? /\n {2,4}router\./
    : /\n(\/\*\*|(export )?(async )?(function|const|type|class|interface) )/
  const end = rest.slice(1).search(next)
  return end < 0 ? rest : rest.slice(0, end + 1)
}

const lookups = census.rows.filter(
  row => row.emailLookup && row.path.startsWith(CONTROL_API) && row.reads.includes('users.email')
)
const nameOf = (row: Row) => `${row.path.slice(CONTROL_API.length)} ${row.symbol}`

describe('a place that finds a member account by an address', () => {
  it('is known from the census', () => {
    expect(lookups.length).toBeGreaterThan(40)
    const unknown = Object.keys(EXCEPTIONS).filter(
      name => !lookups.some(row => nameOf(row) === name)
    )
    expect(unknown).toEqual([])
  })

  it.each(lookups.map(row => [nameOf(row), row] as const))(
    'names a comparison by the binding key: %s',
    (name, row) => {
      const usesTheKey = BY_THE_KEY.test(sourceOf(row))
      // An exception that compares by the key now is none any more.
      expect(usesTheKey, EXCEPTIONS[name]).toBe(!(name in EXCEPTIONS))
    }
  )
})
