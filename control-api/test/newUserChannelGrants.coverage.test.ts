import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src', import.meta.url))
const INSERTS_USER = /INSERT\s+INTO\s+(?:public\.)?"?users"?[\s(]/i
const CALLS_HELPER = /await grantWorkspaceChannelAgentsToNewUser\(/

/** First-run setup creates the first user, before any channel can exist. */
const FIRST_RUN_SETUP = 'services/directory/adminProvisioning.ts provisionAdminDesktopWorkspace'

/** The top-level functions of a file. Text before the first one is `(module)`. */
function topLevelFunctions(source: string): Array<{ name: string; body: string }> {
  return source
    .split(/^(?=(?:export )?(?:async )?function )/m)
    .map(body => ({ name: /^[^\n(<]*function (\w+)/.exec(body)?.[1] ?? '(module)', body }))
}

const userInserts = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter(file => file.endsWith('.ts'))
  .flatMap(file =>
    topLevelFunctions(readFileSync(path.join(SRC, file), 'utf8'))
      .filter(({ body }) => INSERTS_USER.test(body))
      .map(({ name, body }) => ({
        site: `${file.split(path.sep).join('/')} ${name}`,
        inserts: body.match(new RegExp(INSERTS_USER, 'gi'))!.length,
        grants: CALLS_HELPER.test(body),
      }))
  )

describe('every path that creates a user', () => {
  it('is known: six inserts, one per function', () => {
    expect(userInserts.map(({ site, inserts }) => `${site} ${inserts}`).sort()).toEqual([
      'services/auth/oidcAccountResolution.ts resolveOidcAccount 1',
      `${FIRST_RUN_SETUP} 1`,
      'services/directory/adminProvisioning.ts provisionMemberFromAdmin 1',
      'services/directory/invitationStore.ts ensureInvitationUser 1',
      'services/directory/login.ts googleLoginData 1',
      'services/directory/users.ts createAdminUser 1',
    ])
  })

  it('gives the new user the agents of open channels, except first-run setup', () => {
    expect(userInserts.length).toBeGreaterThan(0)
    expect(userInserts.filter(({ grants }) => !grants).map(({ site }) => site)).toEqual([
      FIRST_RUN_SETUP,
    ])
  })
})
