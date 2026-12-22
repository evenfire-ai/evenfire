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
 * Its only caller, signInResolvedMember, grants after it applied the person's
 * pending invitations.
 */
const OIDC_RESOLUTION = 'services/auth/oidcAccountResolution.ts resolveOidcAccount'

/** Creates an account for a person no administrator let in, so it grants nothing. */
const GOOGLE_SIGN_IN = 'services/directory/login.ts googleLoginData'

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
  it('is known: six inserts, one per function', () => {
    expect(userInserts.map(({ site, inserts }) => `${site} ${inserts}`).sort()).toEqual([
      `${OIDC_RESOLUTION} 1`,
      `${FIRST_RUN_SETUP} 1`,
      'services/directory/adminProvisioning.ts provisionMemberFromAdmin 1',
      'services/directory/invitationStore.ts ensureInvitationUser 1',
      `${GOOGLE_SIGN_IN} 1`,
      'services/directory/users.ts createAdminUser 1',
    ])
  })

  it('gives the new user the agents of open channels, except the ones named here', () => {
    expect(userInserts.length).toBeGreaterThan(0)
    expect(
      userInserts
        .filter(({ grants }) => !grants)
        .map(({ site }) => site)
        .sort()
    ).toEqual([OIDC_RESOLUTION, FIRST_RUN_SETUP, GOOGLE_SIGN_IN])
  })

  it('grants in the caller of the OIDC account resolution, which does not grant itself', () => {
    const callers = functions.filter(({ body }) => /await resolveOidcAccount\(/.test(body))
    expect(callers.map(({ site, grants }) => ({ site, grants }))).toEqual([
      { site: 'services/auth/oidcMemberSignIn.ts signInResolvedMember', grants: true },
    ])
  })
})
