import { expect, vi } from 'vitest'
import type { AdminAuthClaims } from '../src/utils/auth/adminAuthTypes.js'

const OLD_ACCOUNT: AdminAuthClaims = {
  sub: 'administrator-of-the-test-set-up',
  typ: 'user',
  role: 'admin',
  jti: 'session-of-the-test-set-up',
  exp: Number.MAX_SAFE_INTEGER,
}

/**
 * Most suites replace the database with a fake that knows nothing about the
 * authority record. To them this is an existing deployment, whose record says
 * `legacy`. Suites on a real PostgreSQL read the real record, and a suite about
 * the record itself mocks or unmocks currentAuthority.js.
 */
if (!/realPostgres/.test(expect.getState().testPath ?? '')) {
  vi.doMock('../src/services/identity/currentAuthority.js', () => ({
    currentAuthority: async () => ({ mode: 'legacy' }),
  }))
  // Many of these suites mount a router without its guard. The check before an
  // effect refuses a request without a session, so it finds an old account here.
  // The handlers do not: `req.adminAuth` stays as the suite has it. In a suite on
  // a real PostgreSQL a missing guard shows. Others replace the configuration, and
  // with it the place of the release floor, which confirms the record.
  vi.doMock('../src/services/identity/adminSession.js', () => ({
    adminSessionOf: (req: { adminAuth?: AdminAuthClaims }) => req.adminAuth ?? OLD_ACCOUNT,
    assertOldAccountsOpen: async () => {},
  }))
}
