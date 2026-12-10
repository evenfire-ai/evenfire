/**
 * The `desktop_code_issued` result that route tests give in place of signInOidcMember's own.
 * Those tests mock the service, and control-api's tests are not type-checked, so nothing ties
 * this object to the real result at compile time. The real-PostgreSQL suite ties it at run
 * time instead: a real mint must answer exactly these field paths
 * (`oidc.memberSignIn.realPostgres.integration.test.ts`).
 */
export const DESKTOP_CODE_ISSUED_RESULT = Object.freeze({
  status: 'desktop_code_issued',
  userId: 'user-desktop-1',
  code: 'fixture-desktop-code-'.padEnd(43, 'd'),
  expiresInSeconds: 90,
  teamless: false,
  created: Object.freeze({ account: false, link: false }),
  invitationsApplied: 0,
})

/** Every leaf field path of an object, nested objects included, sorted: `created.account`, … */
export function fieldPaths(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
  return Object.entries(value)
    .flatMap(([name, inner]) => {
      const path = prefix ? `${prefix}.${name}` : name
      const nested = fieldPaths(inner, path)
      return nested.length > 0 ? nested : [path]
    })
    .sort()
}
