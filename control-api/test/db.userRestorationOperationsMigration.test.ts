import { describe, expect, it, vi } from 'vitest'

vi.mock('pg', () => ({
  Pool: vi.fn(function MockPool() {
    return { connect: vi.fn(), query: vi.fn() }
  }),
}))

const VERSION = '0161_user_restoration_operations'

describe(`${VERSION} migration`, () => {
  it('registers 0161 after 0160 and lists it for the runner', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    const { RUNNER_MIGRATION_VERSIONS } = await import('../src/migrations/migrationRunner.js')
    const index = CONTROL_API_MIGRATIONS.findIndex(m => m.version === '0160_oidc_desktop_sign_in')

    expect(index).toBeGreaterThanOrEqual(0)
    expect(CONTROL_API_MIGRATIONS[index + 1]?.version).toBe(VERSION)
    expect(RUNNER_MIGRATION_VERSIONS).toContain(VERSION)
  })

  it('creates the table with no DELETE for the runtime role', async () => {
    const { applyUserRestorationOperationsSchema } =
      await import('../src/services/directory/userRestorationSchema.js')
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 })

    await applyUserRestorationOperationsSchema({ query } as never)

    expect(query).toHaveBeenCalledTimes(1)
    const sql = String(query.mock.calls[0]?.[0])
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS user_restoration_operations')
    expect(sql).toContain(
      'GRANT SELECT, INSERT, UPDATE ON TABLE user_restoration_operations TO control_api_runtime'
    )
    expect(sql).toMatch(/REVOKE DELETE[^;]*ON TABLE user_restoration_operations/)
  })
})
