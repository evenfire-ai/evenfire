import { describe, expect, it, vi } from 'vitest'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { WORKFLOWS_OF_USER_SQL } from '../src/services/access/workflowAccess.js'
import { WITHOUT_RUNS_SELECTOR } from '../src/services/workflows/workflowRecipeAccessService.js'
import { userHasUiBearingRecipeAccess } from '../src/utils/auth/sandboxUiScope.js'
import {
  type WorkflowAccessState,
  workflowAccessQueryResult,
  workflowMemberState,
} from './fixtures/workflowAccessModel.js'

const NS = config.sandboxNamespace
const USER = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e01'
const TEAM = 'a1111111-1111-4111-8111-111111111111'

const WITH_UI = {
  metadata: { name: 'r-ui', namespace: NS },
  spec: { ui: { workloadRef: 'web', port: 8080 } },
}
const NO_UI = {
  metadata: { name: 'r-headless', namespace: NS },
  spec: { workloads: [{ id: 'app', type: 'deployment', image: 'app:1' }] },
}
const ref = ({ metadata }: typeof WITH_UI | typeof NO_UI) => metadata

function gatewayWith(list: () => Promise<unknown>) {
  const listResource = vi.fn(list)
  return { gateway: { listResource } as unknown as K8sGateway, listResource }
}

function dbWith(state: WorkflowAccessState): Pick<DbClient, 'query'> {
  return {
    query: async (text, values) => {
      if (text !== WORKFLOWS_OF_USER_SQL) throw new Error(`unexpected query: ${text}`)
      return workflowAccessQueryResult(state, values)
    },
  }
}

describe('userHasUiBearingRecipeAccess', () => {
  const recipes = async () => [NO_UI, WITH_UI]

  it.each([
    ['directly', { direct: [ref(WITH_UI)] }, true],
    ['through a team', { teams: { [TEAM]: [ref(WITH_UI)] } }, true],
    ['only a recipe without a UI', { direct: [ref(NO_UI)] }, false],
  ])('with an app granted %s', async (_, grants, expected) => {
    const { gateway, listResource } = gatewayWith(recipes)
    const db = dbWith(workflowMemberState(USER, grants))
    expect(await userHasUiBearingRecipeAccess(USER, gateway, db)).toBe(expected)
    // The child recipes of the runs outnumber the others and never count.
    expect(listResource.mock.calls).toEqual([
      ['workflowrecipes', NS, undefined, { labelSelector: WITHOUT_RUNS_SELECTOR }],
    ])
  })

  it('does not list the recipes for a user who reaches none', async () => {
    const { gateway, listResource } = gatewayWith(recipes)
    const db = dbWith(workflowMemberState(USER, {}))
    expect(await userHasUiBearingRecipeAccess(USER, gateway, db)).toBe(false)
    expect(listResource).not.toHaveBeenCalled()
  })

  const reached = workflowMemberState(USER, { direct: [ref(WITH_UI)] })

  it('grants nothing when the recipes cannot be listed', async () => {
    const { gateway, listResource } = gatewayWith(async () => {
      throw new Error('k8s API down')
    })
    expect(await userHasUiBearingRecipeAccess(USER, gateway, dbWith(reached))).toBe(false)
    expect(listResource).toHaveBeenCalledOnce()
  })

  it('grants nothing when the access cannot be read', async () => {
    const { gateway } = gatewayWith(recipes)
    const query = vi.fn(async () => {
      throw new Error('db unavailable')
    })
    expect(await userHasUiBearingRecipeAccess(USER, gateway, { query })).toBe(false)
    expect(query).toHaveBeenCalledOnce()
  })
})
