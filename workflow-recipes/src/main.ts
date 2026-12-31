/**
 * Clerum Operator entry point.
 *
 * Follows context-mapper/src/main.ts pattern:
 * 1. Load config
 * 2. Create provider (K8s watcher or dev mock)
 * 3. Start MCP server
 * 4. Graceful shutdown on SIGTERM/SIGINT
 *
 * Source of truth: PHASE-4-MCP-SERVER-INTERFACE.md §5.4
 */
import * as k8s from '@kubernetes/client-node'
import { OperatorConfig, loadConfig, registryUrlStartupWarning } from './config'
import { getPool } from './db'
import { WorkflowRecipeProvider, createWorkflowRecipeProvider } from './k8sClient'
import { ClerumMcpServer } from './mcp/server'
import { createLogger } from './observability/logger'
import { startPr2ReadinessReporter } from './pr2ReadinessReporter'
import { assertServingRoleIsRestricted } from './servingRole'
import { assertInternalControlJwtHmacSecret } from './utils/internalControlSigner'

const log = createLogger('wrc', 'main')
let provider: WorkflowRecipeProvider | null = null
let mcpServer: ClerumMcpServer | null = null
let isShuttingDown = false
let stopReadinessReporter: (() => void) | null = null

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return
  isShuttingDown = true
  stopReadinessReporter?.()

  log.info('Shutting down', { signal })

  if (mcpServer) {
    await mcpServer.stop()
  }

  if (provider) {
    await provider.stop()
  }

  log.info('Shutdown complete')
  process.exit(0)
}

async function validateInfrastructure(config: OperatorConfig, kc: k8s.KubeConfig): Promise<void> {
  if (config.devMode) return
  const coreApi = kc.makeApiClient(k8s.CoreV1Api)

  try {
    assertInternalControlJwtHmacSecret(config.internalControlJwtWrcHmacSecret)
  } catch (err) {
    throw new Error(`[FATAL] ${err instanceof Error ? err.message : String(err)}`)
  }

  // Verify WRC public key ConfigMap exists and is not a placeholder.
  // This implicitly validates the sandbox namespace exists (readNamespacedConfigMap
  // fails with 404/403 if the namespace is missing). Using ConfigMap read instead of
  // readNamespace because the WRC ServiceAccount has ConfigMap permissions in
  // sandbox-recipes but NOT cluster-scoped namespace read permissions.
  try {
    const cm = await coreApi.readNamespacedConfigMap({
      name: 'clerum-wrc-public-key',
      namespace: config.sandboxNamespace,
    })
    const key = cm.data?.['CLERUM_WRC_SIGNING_PUBLIC_KEY'] ?? ''
    if (!key.startsWith('-----BEGIN')) {
      throw new Error(
        `[FATAL] ConfigMap "clerum-wrc-public-key" in "${config.sandboxNamespace}" has placeholder value "${key.substring(0, 30)}...". ` +
          `Run: make gcp-gen-keys (or deploy/scripts/gen-jwt-keys.sh) to populate it.`
      )
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('[FATAL]')) throw err
    throw new Error(
      `[FATAL] ConfigMap "clerum-wrc-public-key" not found in "${config.sandboxNamespace}" ` +
        `(namespace may not exist or RBAC may be missing). ` +
        `Run: kubectl apply -f deploy/base/namespaces.yaml && make gcp-gen-keys`
    )
  }

  log.info('Infrastructure validated: WRC public key OK', { namespace: config.sandboxNamespace })
}

async function main(): Promise<void> {
  const config = loadConfig()

  log.info('Workflow recipes controller starting', {
    mode: config.devMode ? 'development' : 'production',
    port: config.port,
    mcpServerNamespace: config.namespace,
    workflowRecipeNamespace: config.sandboxNamespace,
    registryUrl: config.registryUrl || '(unset)',
    networkPolicyEnforcementMode: config.networkPolicyEnforcementMode,
    networkPolicyEnforcementConfirmed: config.networkPolicyEnforcementConfirmed,
  })

  // A registry URL the platform-registry predicate cannot use disables pull-credential
  // injection for every workload, silently. Say so once, loudly, at startup.
  const registryWarning = registryUrlStartupWarning(config.registryUrl)
  if (registryWarning) log.warn(registryWarning)

  // Initialize K8s client (shared for validation + MCP server)
  const kc = new k8s.KubeConfig()
  kc.loadFromDefault()

  // Validate infrastructure before starting
  await validateInfrastructure(config, kc)

  // Start provider
  provider = createWorkflowRecipeProvider()
  // The provider has opened no connection yet. start() begins the watches, the
  // leader election and the LISTEN sessions. Development mode has no database.
  if (!config.devMode)
    await assertServingRoleIsRestricted(getPool(), config.requireRestrictedDbRole, log)
  await provider.start()

  // Start MCP server
  const customApi = kc.makeApiClient(k8s.CustomObjectsApi)
  // provider.start() above already initialized the workflow subsystem and
  // cached the signing key inside the reconciler. Pull the factory now so
  // configureModel + getArtifact can sign fresh ephemeral tokens per call.
  const tokenFactory = provider.getTokenFactory() ?? undefined
  mcpServer = new ClerumMcpServer(
    provider,
    config.port,
    customApi,
    config.namespace,
    kc,
    config.sandboxNamespace,
    tokenFactory
  )
  await mcpServer.start()
  stopReadinessReporter = startPr2ReadinessReporter()

  // Graceful shutdown
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))

  log.info('Workflow recipes controller ready')
}

main().catch(error => {
  log.error('Startup failed', { err: error })
  process.exit(1)
})
