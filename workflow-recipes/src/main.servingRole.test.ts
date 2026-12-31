import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Boots the real main.ts with stand-ins for Kubernetes, the provider and the
// MCP server, to see where the start checks the role of its database login.

const state = vi.hoisted(() => ({
  order: [] as string[],
  refuse: false,
  servingPool: { name: 'the serving pool' },
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), withStep: vi.fn() },
}))

vi.mock('@kubernetes/client-node', () => ({
  CoreV1Api: class {},
  CustomObjectsApi: class {},
  KubeConfig: class {
    loadFromDefault() {}
    makeApiClient() {
      return {
        readNamespacedConfigMap: async () => ({
          data: { CLERUM_WRC_SIGNING_PUBLIC_KEY: '-----BEGIN fixture' },
        }),
      }
    }
  },
}))
vi.mock('./observability/logger', () => ({ createLogger: () => state.log }))
vi.mock('./utils/internalControlSigner', () => ({ assertInternalControlJwtHmacSecret: vi.fn() }))
vi.mock('./db', () => ({ getPool: () => state.servingPool }))
vi.mock('./k8sClient', () => ({
  createWorkflowRecipeProvider: () => {
    state.order.push('provider created')
    return {
      start: async () => void state.order.push('provider started'),
      stop: async () => {},
      getTokenFactory: () => null,
    }
  },
}))
vi.mock('./mcp/server', () => ({
  ClerumMcpServer: class {
    start = async () => void state.order.push('server started')
    stop = async () => {}
  },
}))
vi.mock('./pr2ReadinessReporter', () => ({
  startPr2ReadinessReporter: () => {
    state.order.push('ready')
    return () => {}
  },
}))
vi.mock('./servingRole', () => ({
  assertServingRoleIsRestricted: vi.fn(async () => {
    state.order.push('serving role')
    if (state.refuse) throw new Error('serving_role_is_owner: fixture')
  }),
}))

const signals = ['SIGTERM', 'SIGINT'] as const
let listenersBefore: Record<(typeof signals)[number], NodeJS.SignalsListener[]>
let exit: ReturnType<typeof vi.spyOn>

async function boot() {
  vi.resetModules()
  await import('./main')
  return (await import('./servingRole')).assertServingRoleIsRestricted
}

beforeEach(() => {
  vi.clearAllMocks()
  state.order.length = 0
  state.refuse = false
  listenersBefore = {
    SIGTERM: process.listeners('SIGTERM') as NodeJS.SignalsListener[],
    SIGINT: process.listeners('SIGINT') as NodeJS.SignalsListener[],
  }
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
})

afterEach(() => {
  for (const signal of signals) {
    for (const listener of process.listeners(signal) as NodeJS.SignalsListener[]) {
      if (!listenersBefore[signal].includes(listener)) process.off(signal, listener)
    }
  }
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('workflow-recipes startup and the role it serves with', () => {
  it('checks the serving pool before the provider starts its watches and database loops', async () => {
    vi.stubEnv('CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE', 'true')
    const check = await boot()
    await vi.waitFor(() => expect(state.order).toContain('ready'))

    expect(state.order).toEqual([
      'provider created',
      'serving role',
      'provider started',
      'server started',
      'ready',
    ])
    expect(check).toHaveBeenCalledExactlyOnceWith(state.servingPool, true, state.log)
    expect(state.log.error).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
  })

  it('a refusal ends the process before anything started, with the reason in the log', async () => {
    state.refuse = true
    await boot()
    await vi.waitFor(() => expect(exit).toHaveBeenCalled())

    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(state.order).toEqual(['provider created', 'serving role'])
    expect(state.log.error).toHaveBeenCalledExactlyOnceWith('Startup failed', {
      err: expect.objectContaining({ message: 'serving_role_is_owner: fixture' }),
    })
  })

  it('passes the unset flag on as not required', async () => {
    vi.stubEnv('CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE', undefined)
    const check = await boot()
    await vi.waitFor(() => expect(state.order).toContain('ready'))

    expect(check).toHaveBeenCalledExactlyOnceWith(state.servingPool, false, expect.anything())
  })

  it('development mode has no database and skips the check', async () => {
    vi.stubEnv('CLERUM_DEV_MODE', 'true')
    const check = await boot()
    await vi.waitFor(() => expect(state.order).toContain('ready'))

    expect(state.order).toContain('provider started')
    expect(check).not.toHaveBeenCalled()
  })
})
