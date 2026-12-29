import { afterEach, describe, expect, it, vi } from 'vitest'
import * as k8s from '@kubernetes/client-node'
import { generateKeyPairSync } from 'node:crypto'
import { loadConfig } from '../config'
import { WorkflowRecipeReconciler } from '../reconciler/workflowRecipeReconciler'
import {
  MCP_HOST_PROFILE_UI_ENV,
  buildCoordinatorPod,
  buildMcpHostPod,
  buildProfileUiEnv,
  pluginWorkloadSdkRuntimeContractHash,
} from './podFactory'
import type { WorkflowConfig } from './types'

vi.mock('../db', async importOriginal => ({
  ...(await importOriginal<typeof import('../db')>()),
  getPool: () => ({}),
}))

// Literal names, not the podFactory constant: they are the contract with
// mcp-host, so a rename in the code under test must turn these tests red.
const BASE_ENV = 'MCP_HOST_PROFILE_UI_BASE_URL'
const FLAG_ENV = 'MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI'
const PROFILE_UI = 'https://profile.example.com'
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

type WrcEnv = { WRC_PROFILE_UI_BASE_URL?: string; WRC_ALLOW_LOOPBACK_PROFILE_UI?: string }

afterEach(() => {
  vi.unstubAllEnvs()
})

/** The WorkflowConfig the real WRC hands to its pod builders for this env. */
async function workflowConfigFor(env: WrcEnv): Promise<WorkflowConfig> {
  vi.unstubAllEnvs()
  vi.stubEnv('WRC_PROFILE_UI_BASE_URL', env.WRC_PROFILE_UI_BASE_URL)
  vi.stubEnv('WRC_ALLOW_LOOPBACK_PROFILE_UI', env.WRC_ALLOW_LOOPBACK_PROFILE_UI)
  const kc = new k8s.KubeConfig()
  vi.spyOn(kc, 'makeApiClient').mockImplementation((() => ({})) as typeof kc.makeApiClient)
  const reconciler = new WorkflowRecipeReconciler(kc, loadConfig())
  await reconciler.initializeWorkflow(pem)
  return (reconciler as unknown as { workflowReconciler: { deps: { config: WorkflowConfig } } })
    .workflowReconciler.deps.config
}

function mcpHostPod(config: WorkflowConfig, sdk = false): k8s.V1Pod {
  return buildMcpHostPod(
    'my-wf',
    { provider: 'openai', model: 'gpt-4o' },
    config,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    sdk
      ? { mountWorkflowOutput: false, pluginWorkloadSdkEnabled: true }
      : { mountWorkflowOutput: false }
  )
}

function profileUiEnv(pod: k8s.V1Pod): k8s.V1EnvVar[] {
  const env = pod.spec?.containers?.[0].env ?? []
  expect(env.some(entry => entry.name === 'MCP_HOST_GATEWAY_URL')).toBe(true)
  return env.filter(entry => entry.name === BASE_ENV || entry.name === FLAG_ENV)
}

describe('workflow mcp-host profile-ui base forwarding', () => {
  it('leaves the mcp-host pod and the SDK runtime contract hash unchanged without a base, even with the flag set', async () => {
    const baselineConfig = await workflowConfigFor({})
    const baseline = mcpHostPod(baselineConfig)
    const baselineHash = pluginWorkloadSdkRuntimeContractHash(mcpHostPod(baselineConfig, true))

    for (const env of [
      { WRC_PROFILE_UI_BASE_URL: '' },
      { WRC_PROFILE_UI_BASE_URL: '   ' },
      { WRC_ALLOW_LOOPBACK_PROFILE_UI: 'true' },
    ]) {
      const config = await workflowConfigFor(env)
      const pod = mcpHostPod(config)
      expect(profileUiEnv(pod)).toEqual([])
      expect(JSON.stringify(pod)).toBe(JSON.stringify(baseline))
      expect(pluginWorkloadSdkRuntimeContractHash(mcpHostPod(config, true))).toBe(baselineHash)
    }
  })

  it('forwards the trimmed base without the flag when the flag is unset', async () => {
    const config = await workflowConfigFor({ WRC_PROFILE_UI_BASE_URL: ` ${PROFILE_UI} ` })
    expect(profileUiEnv(mcpHostPod(config))).toEqual([{ name: BASE_ENV, value: PROFILE_UI }])
  })

  it('forwards the flag with the base only when it is exactly "true", surrounding whitespace ignored', async () => {
    const withFlag = await workflowConfigFor({
      WRC_PROFILE_UI_BASE_URL: PROFILE_UI,
      WRC_ALLOW_LOOPBACK_PROFILE_UI: ' true ',
    })
    expect(profileUiEnv(mcpHostPod(withFlag))).toEqual([
      { name: BASE_ENV, value: PROFILE_UI },
      { name: FLAG_ENV, value: 'true' },
    ])

    for (const spelling of ['TRUE', '1', 'yes', 'false', '']) {
      const config = await workflowConfigFor({
        WRC_PROFILE_UI_BASE_URL: PROFILE_UI,
        WRC_ALLOW_LOOPBACK_PROFILE_UI: spelling,
      })
      expect(profileUiEnv(mcpHostPod(config))).toEqual([{ name: BASE_ENV, value: PROFILE_UI }])
    }
  })

  it('does not give the coordinator the mcp-host variables, even when it publishes to EvenDrive', async () => {
    const config = await workflowConfigFor({
      WRC_PROFILE_UI_BASE_URL: PROFILE_UI,
      WRC_ALLOW_LOOPBACK_PROFILE_UI: 'true',
    })
    const coordinator = buildCoordinatorPod('my-wf', config, { needsGfsPublish: true })
    const names = (coordinator.spec?.containers?.[0].env ?? []).map(env => env.name)
    expect(names).toContain('RECIPE_NAME')
    expect(names).not.toContain(BASE_ENV)
    expect(names).not.toContain(FLAG_ENV)
  })

  it('never forwards the flag on its own', () => {
    expect(
      buildProfileUiEnv(
        { profileUiBaseUrl: PROFILE_UI, allowLoopbackProfileUi: true },
        MCP_HOST_PROFILE_UI_ENV
      )
    ).toEqual([
      { name: BASE_ENV, value: PROFILE_UI },
      { name: FLAG_ENV, value: 'true' },
    ])
    expect(buildProfileUiEnv({ allowLoopbackProfileUi: true }, MCP_HOST_PROFILE_UI_ENV)).toEqual([])
  })
})
