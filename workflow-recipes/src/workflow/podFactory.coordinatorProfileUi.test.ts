import { afterEach, describe, expect, it, vi } from 'vitest'
import * as k8s from '@kubernetes/client-node'
import { generateKeyPairSync } from 'node:crypto'
import { loadConfig } from '../config'
import { WorkflowRecipeReconciler } from '../reconciler/workflowRecipeReconciler'
import { buildCoordinatorPod } from './podFactory'
import type { WorkflowConfig } from './types'

vi.mock('../db', async importOriginal => ({
  ...(await importOriginal<typeof import('../db')>()),
  getPool: () => ({}),
}))

// Literal names, not the podFactory constant: they are the contract with the
// coordinator runtime, so a rename in the code under test must turn these red.
const BASE_ENV = 'EVENFIRE_WORKFLOW_PROFILE_UI_BASE_URL'
const FLAG_ENV = 'EVENFIRE_WORKFLOW_ALLOW_LOOPBACK_PROFILE_UI'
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

function coordinatorEnv(config: WorkflowConfig, needsGfsPublish = true): k8s.V1EnvVar[] {
  const env = buildCoordinatorPod('my-wf', config, { needsGfsPublish }).spec?.containers?.[0].env
  expect(env?.some(entry => entry.name === 'GFS_ACCESS_FILE')).toBe(needsGfsPublish)
  return env ?? []
}

function profileUiEnv(env: k8s.V1EnvVar[]): k8s.V1EnvVar[] {
  return env.filter(entry => entry.name === BASE_ENV || entry.name === FLAG_ENV)
}

describe('coordinator profile-ui base forwarding', () => {
  it('gives a publishing coordinator the WRC base, and the loopback flag only when WRC has it on', async () => {
    const withFlag = await workflowConfigFor({
      WRC_PROFILE_UI_BASE_URL: ` ${PROFILE_UI} `,
      WRC_ALLOW_LOOPBACK_PROFILE_UI: 'true',
    })
    expect(profileUiEnv(coordinatorEnv(withFlag))).toEqual([
      { name: BASE_ENV, value: PROFILE_UI },
      { name: FLAG_ENV, value: 'true' },
    ])

    const withoutFlag = await workflowConfigFor({ WRC_PROFILE_UI_BASE_URL: PROFILE_UI })
    expect(profileUiEnv(coordinatorEnv(withoutFlag))).toEqual([
      { name: BASE_ENV, value: PROFILE_UI },
    ])
  })

  it('leaves the coordinator pod unchanged when WRC has no base, even with the flag set', async () => {
    const baseline = buildCoordinatorPod('my-wf', await workflowConfigFor({}), {
      needsGfsPublish: true,
    })

    for (const env of [
      { WRC_PROFILE_UI_BASE_URL: '  ' },
      { WRC_ALLOW_LOOPBACK_PROFILE_UI: 'true' },
    ]) {
      const config = await workflowConfigFor(env)
      expect(profileUiEnv(coordinatorEnv(config))).toEqual([])
      expect(JSON.stringify(buildCoordinatorPod('my-wf', config, { needsGfsPublish: true }))).toBe(
        JSON.stringify(baseline)
      )
    }
  })

  it('does not forward the base to a coordinator that publishes nothing', async () => {
    const config = await workflowConfigFor({
      WRC_PROFILE_UI_BASE_URL: PROFILE_UI,
      WRC_ALLOW_LOOPBACK_PROFILE_UI: 'true',
    })
    expect(profileUiEnv(coordinatorEnv(config, true))).toEqual([
      { name: BASE_ENV, value: PROFILE_UI },
      { name: FLAG_ENV, value: 'true' },
    ])
    expect(profileUiEnv(coordinatorEnv(config, false))).toEqual([])
  })
})
