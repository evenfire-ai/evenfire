import { afterAll, describe, expect, it, vi } from 'vitest'

// Boots the real main.ts with every collaborator it starts replaced by a
// stub, to see that startup wires the session catalog's gauge source and its
// title-key report.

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
    start = vi.fn(async () => {})
    stop = vi.fn(async () => {})
  },
}))
vi.mock('../src/k8s.js', () => ({
  K8sGateway: class {},
}))
vi.mock('../src/services/slackSharedWorkspaceCheck.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/sessionCatalog/readService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/sessionCatalog/readService.js')>()),
  countHostsNeedingRebuild: vi.fn(async () => 4),
}))
vi.mock('../src/services/sessionCatalog/titleCrypto.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/sessionCatalog/titleCrypto.js')>()),
  warnIfSessionCatalogTitlesUnavailable: vi.fn(),
}))
vi.mock('../src/services/memberRegistrationEnrollment.js', () => ({
  runBootEnrollment: vi.fn(),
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
const { pool } = await import('../src/db.js')
const readService = await import('../src/services/sessionCatalog/readService.js')
const titleCrypto = await import('../src/services/sessionCatalog/titleCrypto.js')
const enrollment = await import('../src/services/memberRegistrationEnrollment.js')
const { sessionCatalogHostsNeedingRebuild } = await import('../src/observability/metrics.js')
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

describe('control-api startup wiring of the session catalog', () => {
  it('the needs_rebuild gauge reads the Host count from the core pool', async () => {
    await vi.waitFor(() => expect(enrollment.runBootEnrollment).toHaveBeenCalledOnce())

    const gauge = await sessionCatalogHostsNeedingRebuild.get()
    expect(gauge.values.map(v => v.value)).toEqual([4])
    expect(readService.countHostsNeedingRebuild).toHaveBeenCalledWith(pool)
    expect(exit).not.toHaveBeenCalled()
  })

  it('reports an unusable title key once, through a logger', async () => {
    await vi.waitFor(() => expect(enrollment.runBootEnrollment).toHaveBeenCalledOnce())

    expect(titleCrypto.warnIfSessionCatalogTitlesUnavailable).toHaveBeenCalledOnce()
    const [log] = vi.mocked(titleCrypto.warnIfSessionCatalogTitlesUnavailable).mock.calls[0]!
    expect(typeof log.warn).toBe('function')
  })
})
