import { afterAll, describe, expect, it, vi } from 'vitest'

// Boots the real main.ts with every collaborator it starts replaced by a
// stub, to see where the shared-workspace startup report is wired.

const order = vi.hoisted(() => [] as string[])
const gateways = vi.hoisted(() => [] as object[])
const stubFunctions = vi.hoisted(
  () => async (load: () => Promise<Record<string, unknown>>) =>
    Object.fromEntries(
      Object.entries(await load()).map(([name, value]) => [
        name,
        typeof value === 'function' ? vi.fn() : value,
      ])
    )
)

vi.mock('../src/server.js', () => ({
  ControlApiServer: class {
    start = vi.fn(async () => {
      order.push('server.start')
    })
    stop = vi.fn(async () => {})
  },
}))
vi.mock('../src/k8s.js', () => ({
  K8sGateway: class {
    constructor() {
      gateways.push(this)
    }
  },
}))
vi.mock('../src/services/slackSharedWorkspaceCheck.js', () => ({
  // Never settles: main must not wait for it.
  runSlackSharedWorkspaceStartupCheck: vi.fn(() => {
    order.push('slack-shared-workspace-check')
    return new Promise<void>(() => {})
  }),
}))
vi.mock('../src/services/memberRegistrationEnrollment.js', () => ({
  runBootEnrollment: vi.fn(() => {
    order.push('boot-enrollment')
  }),
}))
vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  assertDbReady: vi.fn(async () => {}),
}))
vi.mock('../src/startupGuards.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/llmAllowedModelsBootReconcile.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/registryBootGuard.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/access/pr2ReadinessEvidence.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/access/userAccessRuntimePolicy.js', () => ({
  resolveEffectiveUserAccessPolicy: vi.fn(async () => ({ policyRevision: 'fixture-revision' })),
}))
vi.mock('../src/services/adminAuthService.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/budgetReservationSweepCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/entityChangeService.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/llmCatalogPrune.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/llmCatalogSyncCron.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/oauthProactiveRefreshCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/oauthSharedGrantSweepCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/pluginWorkloadSdkMaintenanceCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/rateLimiterService.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/registryPullSecretReconcileCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/subscriptionCatalogSyncCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/tracing/workflowApprovalTraceProjector.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/usageRetentionCron.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/usageRollupCron.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/userApprovalRequestArchiveCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/userApprovalRequestExpiryCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/workflowApprovalNotificationDeliveryWorker.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/workflowRunsArchiveCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/workflowScheduleWorkerCron.js', importOriginal =>
  stubFunctions(importOriginal)
)

const signalListenersBefore = {
  SIGTERM: process.listeners('SIGTERM'),
  SIGINT: process.listeners('SIGINT'),
}
const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
const check = await import('../src/services/slackSharedWorkspaceCheck.js')
const enrollment = await import('../src/services/memberRegistrationEnrollment.js')
await import('../src/main.js')

afterAll(() => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    for (const l of process.listeners(signal)) {
      if (!signalListenersBefore[signal].includes(l)) process.off(signal, l)
    }
  }
  exit.mockRestore()
  vi.restoreAllMocks()
})

describe('control-api startup wiring of the shared-workspace report', () => {
  it('starts the report with the gateway after the server starts, without waiting for it', async () => {
    await vi.waitFor(() => expect(enrollment.runBootEnrollment).toHaveBeenCalledOnce())

    expect(gateways).toHaveLength(1)
    expect(check.runSlackSharedWorkspaceStartupCheck).toHaveBeenCalledOnce()
    expect(check.runSlackSharedWorkspaceStartupCheck).toHaveBeenCalledWith(gateways[0])
    // The report never settles, and boot still reached the enrollment after it.
    expect(order).toEqual(['server.start', 'slack-shared-workspace-check', 'boot-enrollment'])
    expect(exit).not.toHaveBeenCalled()
  })
})
