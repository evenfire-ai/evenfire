import { afterAll, describe, expect, it, vi } from 'vitest'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'

// Boots the real main.ts with a serving-role check that refuses. The refusal
// ends the start, so what runs after it needs no stub to stay quiet.

const order = vi.hoisted(() => {
  process.env.CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE = 'true'
  return [] as string[]
})

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  assertDbReady: vi.fn(async () => void order.push('schema ready')),
}))
vi.mock('../src/startupGuards.js', () => ({
  validateStartupGuards: vi.fn(),
  assertServingRoleIsRestricted: vi.fn(async () => {
    order.push('serving role')
    throw new Error('serving_role_is_owner: fixture')
  }),
}))
vi.mock('../src/services/access/pr2ReadinessEvidence.js', () => ({
  bootstrapConfiguredPr2Readiness: vi.fn(async () => void order.push('readiness')),
  startControlApiPr2RuntimeEvidence: vi.fn(),
}))
vi.mock('../src/services/access/userAccessRuntimePolicy.js', () => ({
  resolveEffectiveUserAccessPolicy: vi.fn(async () => {
    order.push('access policy')
    return { policyRevision: 'fixture-revision' }
  }),
}))
vi.mock('../src/services/entityChangeService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/entityChangeService.js')>()),
  startEntityChangeDispatcher: vi.fn(() => {
    order.push('dispatcher')
    // Ends a start that was not refused before it reaches the crons.
    throw new Error('the start went on after the refusal')
  }),
}))

const signalListenersBefore = {
  SIGTERM: process.listeners('SIGTERM'),
  SIGINT: process.listeners('SIGINT'),
}
const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
const output = capturePinoOutput()
const { pool } = await import('../src/db.js')
const { assertServingRoleIsRestricted } = await import('../src/startupGuards.js')
await import('../src/main.js')

afterAll(() => {
  output.restore()
  delete process.env.CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    for (const l of process.listeners(signal)) {
      if (!signalListenersBefore[signal].includes(l)) process.off(signal, l)
    }
  }
  exit.mockRestore()
  vi.restoreAllMocks()
})

describe('control-api startup and the role it serves with', () => {
  it('checks the serving pool after the schema and before any database work', async () => {
    await vi.waitFor(() => expect(exit).toHaveBeenCalled())

    expect(order).toEqual(['schema ready', 'serving role'])
    expect(assertServingRoleIsRestricted).toHaveBeenCalledExactlyOnceWith(
      pool,
      true,
      expect.objectContaining({ warn: expect.any(Function) })
    )
  })

  it('a refusal ends the process with the reason in the log', async () => {
    await vi.waitFor(() => expect(exit).toHaveBeenCalled())

    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(output.records()).toContainEqual(
      expect.objectContaining({
        event: 'control_api_startup_failed',
        err: expect.objectContaining({ message: 'serving_role_is_owner: fixture' }),
      })
    )
  })
})
