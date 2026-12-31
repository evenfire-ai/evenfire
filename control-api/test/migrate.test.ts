import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const initDb = vi.fn()
const poolEnd = vi.fn()
const resolveMigrationConnectionString = vi.fn()
const readIdentityFloor = vi.fn()
const loggerInfo = vi.fn()
const loggerError = vi.fn()

vi.mock('../src/db.js', () => ({
  initDb,
  pool: {
    end: poolEnd,
  },
}))

vi.mock('../src/migrationConnection.js', () => ({ resolveMigrationConnectionString }))
vi.mock('../src/config.js', () => ({ config: { identityFloorDir: '/fixture/floor' } }))
vi.mock('../src/services/identity/authorityMode.js', () => ({ readIdentityFloor }))
vi.mock('../src/observability/logger.js', () => ({
  rootLogger: {
    child: () => ({ info: loggerInfo, error: loggerError }),
  },
}))

describe('migrate entrypoint', () => {
  const originalExitCode = process.exitCode
  const originalConnectionString = process.env.CONTROL_API_PG_CONNECTION_STRING
  const originalArgv = process.argv

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    process.exitCode = undefined
    initDb.mockResolvedValue(undefined)
    poolEnd.mockResolvedValue(undefined)
    resolveMigrationConnectionString.mockReturnValue('postgresql://database.example/profiles')
  })

  afterEach(() => {
    process.exitCode = originalExitCode
    process.argv = originalArgv
    if (originalConnectionString === undefined) {
      delete process.env.CONTROL_API_PG_CONNECTION_STRING
    } else {
      process.env.CONTROL_API_PG_CONNECTION_STRING = originalConnectionString
    }
  })

  it('runs initDb with the floor as it is mounted, and closes the pool on success', async () => {
    const floor = { authority: null, deploymentId: null, receiptId: null }
    readIdentityFloor.mockResolvedValue(floor)
    await import('../src/migrate.js')
    await new Promise(resolve => setImmediate(resolve))

    expect(readIdentityFloor).toHaveBeenCalledWith('/fixture/floor')
    expect(initDb).toHaveBeenCalledTimes(1)
    expect(initDb).toHaveBeenCalledWith(expect.anything(), { floor })
    expect(resolveMigrationConnectionString).toHaveBeenCalledWith(process.env)
    expect(poolEnd).toHaveBeenCalledTimes(1)
    expect(process.exitCode).toBeUndefined()
    expect(loggerInfo).toHaveBeenCalledWith('Starting database migration')
    expect(loggerInfo).toHaveBeenCalledWith('Database migration complete')
    expect(loggerError).not.toHaveBeenCalled()
  })

  it('sets exitCode=1 and still closes the pool on failure', async () => {
    const fatal = new Error('boom')
    initDb.mockRejectedValue(fatal)
    await import('../src/migrate.js')
    await new Promise(resolve => setImmediate(resolve))

    expect(initDb).toHaveBeenCalledTimes(1)
    expect(poolEnd).toHaveBeenCalledTimes(1)
    expect(process.exitCode).toBe(1)
    expect(loggerError).toHaveBeenCalledWith({ err: fatal }, 'Database migration failed')
  })

  it('passes a fresh installation on, with the floor as it is mounted', async () => {
    const floor = { authority: 'canonical', deploymentId: 'fixture-1', receiptId: null }
    readIdentityFloor.mockResolvedValue(floor)
    process.argv = [...originalArgv.slice(0, 2), '--fresh-install', 'fixture-1']
    await import('../src/migrate.js')
    await vi.waitFor(() => expect(poolEnd).toHaveBeenCalledTimes(1))

    expect(readIdentityFloor).toHaveBeenCalledWith('/fixture/floor')
    expect(initDb).toHaveBeenCalledTimes(1)
    expect(initDb).toHaveBeenCalledWith(expect.anything(), {
      freshInstall: { deploymentId: 'fixture-1', floor },
    })
    expect(process.exitCode).toBeUndefined()
  })

  it.each([
    [['--fresh-install']],
    [['--fresh-install', '']],
    [['--fresh-install', 'a b']],
    [['--fresh-install', '--fresh-install']],
    [['--fresh-install', 'fixture-1', 'more']],
    [['--fresh', 'fixture-1']],
  ])('starts no migration with the arguments %j', async args => {
    process.argv = [...originalArgv.slice(0, 2), ...args]
    await import('../src/migrate.js')
    await vi.waitFor(() => expect(loggerError).toHaveBeenCalledTimes(1))

    expect(initDb).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })
})
