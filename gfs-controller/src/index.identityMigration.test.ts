import { afterEach, describe, expect, it, vi } from 'vitest'
import { GfsMetrics } from './metrics'

const diagnostic = vi.hoisted(() => {
  const pool = { query: vi.fn(), end: vi.fn(async () => undefined) }
  const stop = vi.fn()
  return {
    pool,
    stop,
    createPool: vi.fn((..._args: unknown[]) => pool),
    start: vi.fn((_input: { db: unknown; metrics: unknown }) => stop),
  }
})

vi.mock('./authz/identityMigrationDiagnostic', () => ({
  createIdentityMigrationPool: diagnostic.createPool,
  startIdentityMigrationDiagnostic: diagnostic.start,
}))

// index.ts runs main() when imported and has no exports, so this imports it
// with a probes-only dev configuration and drives it through its signal handler.
describe('gfsc wiring of the identity schema diagnostic', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.resetModules()
    vi.clearAllMocks()
  })

  it.each(['writer', 'reader'])('starts it in %s mode and stops it on shutdown', async role => {
    vi.stubEnv('GFS_DEV_MODE', 'true')
    vi.stubEnv('GFS_PORT', '0')
    vi.stubEnv('GFS_STORAGE_ROLE', role)
    vi.stubEnv('GFS_JWT_PUBLIC_KEY', '')
    vi.stubEnv('GFS_PG_CONNECTION_STRING', '')
    vi.stubEnv('GFS_CONTROL_API_SERVICE_TOKEN', 'test-control-api-service-token')
    vi.stubEnv('GFS_CONTROL_API_BASE_URL', '')
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation(() => undefined)
    }
    const signals = new Map<string, () => void>()
    vi.spyOn(process, 'on').mockImplementation((event, listener) => {
      signals.set(String(event), listener as () => void)
      return process
    })
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)

    await import('./index')
    await vi.waitFor(() => expect(signals.has('SIGTERM')).toBe(true))

    expect(diagnostic.createPool).toHaveBeenCalledTimes(1)
    expect(diagnostic.start).toHaveBeenCalledTimes(1)
    const [input] = diagnostic.start.mock.calls[0]
    expect(input.db).toBe(diagnostic.pool)
    // The registry /metrics renders, so the gauge the diagnostic sets is served.
    expect((input.metrics as GfsMetrics).render()).toContain('gfs_identity_schema_prepared 0')
    expect(diagnostic.stop).not.toHaveBeenCalled()

    signals.get('SIGTERM')!()
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
    expect(diagnostic.stop).toHaveBeenCalledTimes(1)
    expect(diagnostic.pool.end).toHaveBeenCalledTimes(1)
  })
})
