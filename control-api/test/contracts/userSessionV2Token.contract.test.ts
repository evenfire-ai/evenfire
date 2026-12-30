import { expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { createUserSession } from '../../src/services/auth/userSessionService.js'
import { verifyUserSessionV2TokenIgnoringExpiry } from '../../src/utils/auth/userSessionV2Token.js'

/**
 * The header and claims of a session token as `createUserSession` issues it, recorded for
 * consumers that decode the token but cannot import its signer, such as the Desktop's test
 * tokens. Only the decoded parts are recorded, never a signed token, and the random ids are
 * replaced with fixed ones. The session version is the one the simulated row below carries, not
 * one the database assigned. `npx vitest run test/contracts/userSessionV2Token.contract.test.ts -u`
 * rewrites the file.
 */
const CONTRACT_FILE = fileURLToPath(
  new URL('../fixtures/user-session-v2/token-parts.json', import.meta.url)
)
const USER_ID = '00000000-0000-4000-8000-000000000001'
const FIXED_IDS = {
  sid: '00000000-0000-4000-8000-000000000002',
  jti: '00000000-0000-4000-8000-000000000003',
}
const ISSUED_AT = new Date('2026-01-01T00:00:00.000Z')

const decodePart = (part: string | undefined): Record<string, unknown> =>
  JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8'))

it('records the header and claims of an issued user session token', async () => {
  const db = {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes('FROM users')) return { rows: [{ id: USER_ID }], rowCount: 1 }
      if (sql.includes('clock_timestamp()')) return { rows: [{ db_now: ISSUED_AT }], rowCount: 1 }
      if (!sql.includes('INSERT INTO external_user_sessions')) return { rows: [], rowCount: 0 }
      const [sid, userId, jti, now, idle, absolute, methods, authenticatedAt, email] = values
      const row = {
        sid,
        user_id: userId,
        email,
        session_version: 1,
        current_jti: jti,
        current_issued_at: now,
        idle_expires_at: idle,
        absolute_expires_at: absolute,
        authentication_methods: methods,
        authenticated_at: authenticatedAt,
      }
      return { rows: [row], rowCount: 1 }
    },
  }

  const { token, identity } = await createUserSession(
    { userId: USER_ID, email: 'member@example.test', authenticationMethods: ['pwd'] },
    { db: db as never }
  )

  // The recorded token is one control-api itself accepts, apart from its fixed past date.
  expect(verifyUserSessionV2TokenIgnoringExpiry(token)).toMatchObject({ sid: identity.sid })
  const [header, payload] = token.split('.')
  const claims = decodePart(payload)
  expect(claims).toMatchObject({ sid: identity.sid, jti: identity.jti })
  const recorded = { header: decodePart(header), claims: { ...claims, ...FIXED_IDS } }
  await expect(`${JSON.stringify(recorded, null, 2)}\n`).toMatchFileSnapshot(CONTRACT_FILE)
})
