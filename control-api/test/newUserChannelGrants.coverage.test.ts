import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src', import.meta.url))
const INSERTS_USER = /INSERT\s+INTO\s+(?:public\.)?"?users"?[\s(]/i
const CALLS_HELPER = /await grantOpenChannelAgentsToNewUser\(/

/**
 * First-run setup reads no channels: a channel that is already open then does
 * not give its agent to the first user.
 */
const FIRST_RUN_SETUP = 'services/directory/adminProvisioning.ts provisionAdminDesktopWorkspace'

/**
 * Its only caller, prepareMember, grants after it applied the person's pending
 * invitations. Every OIDC sign-in goes through it: signInResolvedMember for
 * Profile UI and Desktop, signInResolvedAdministrator for Control UI.
 */
const OIDC_RESOLUTION = 'services/auth/oidcAccountResolution.ts resolveOidcAccount'

/**
 * Its only caller, setUpInTransaction, grants in the same transaction when the
 * administrator is a new person. A member who becomes the administrator is not
 * inserted, and keeps the agents they have.
 */
const FIRST_ADMINISTRATOR = 'services/identity/firstSetup.ts createAdministrator'

/** The top-level functions of a file. Text before the first one is `(module)`. */
function topLevelFunctions(source: string): Array<{ name: string; body: string }> {
  return source
    .split(/^(?=(?:export )?(?:async )?function )/m)
    .map(body => ({ name: /^[^\n(<]*function (\w+)/.exec(body)?.[1] ?? '(module)', body }))
}

const functions = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter(file => file.endsWith('.ts'))
  .flatMap(file =>
    topLevelFunctions(readFileSync(path.join(SRC, file), 'utf8')).map(({ name, body }) => ({
      site: `${file.split(path.sep).join('/')} ${name}`,
      body,
      grants: CALLS_HELPER.test(body),
    }))
  )

const userInserts = functions
  .filter(({ body }) => INSERTS_USER.test(body))
  .map(({ site, body, grants }) => ({
    site,
    inserts: body.match(new RegExp(INSERTS_USER, 'gi'))!.length,
    grants,
  }))

describe('every path that creates a user', () => {
  it('is known: seven inserts, one per function', () => {
    expect(userInserts.map(({ site, inserts }) => `${site} ${inserts}`).sort()).toEqual([
      `${OIDC_RESOLUTION} 1`,
      `${FIRST_RUN_SETUP} 1`,
      'services/directory/adminProvisioning.ts provisionMemberFromAdmin 1',
      'services/directory/invitationStore.ts ensureInvitationUser 1',
      'services/directory/users.ts createAdminUser 1',
      'services/identity/activation.ts insertAdministrator 1',
      `${FIRST_ADMINISTRATOR} 1`,
    ])
  })

  it('gives the new user the agents of open channels, except the ones named here', () => {
    expect(userInserts.length).toBeGreaterThan(0)
    expect(
      userInserts
        .filter(({ grants }) => !grants)
        .map(({ site }) => site)
        .sort()
    ).toEqual([OIDC_RESOLUTION, FIRST_RUN_SETUP, FIRST_ADMINISTRATOR])
  })

  it('grants in the caller of the OIDC account resolution, which does not grant itself', () => {
    const callers = functions.filter(({ body }) => /await resolveOidcAccount\(/.test(body))
    expect(callers.map(({ site, grants }) => ({ site, grants }))).toEqual([
      { site: 'services/auth/oidcMemberSignIn.ts prepareMember', grants: true },
    ])
  })

  it('grants in the callers that create an administrator, which does not grant itself', () => {
    const callers = functions.filter(({ body }) => /await createAdministrator\(/.test(body))
    expect(callers.map(({ site, grants }) => ({ site, grants }))).toEqual([
      {
        site: 'services/identity/administratorInvitationAcceptance.ts acceptInTransaction',
        grants: true,
      },
      { site: 'services/identity/firstSetup.ts setUpInTransaction', grants: true },
    ])
  })
})
