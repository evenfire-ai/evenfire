import { describe, expect, it, vi } from 'vitest'
import { WORKFLOWS_OF_USER_SQL } from '../src/services/access/workflowAccess.js'
import { listEffectiveWorkflowTargets } from '../src/services/workflows/effectiveWorkflowTargetsService.js'
import { workflowAccessQueryResult, workflowMemberState } from './fixtures/workflowAccessModel.js'
import { MockGateway } from './mockGateway.js'

describe('effective workflow targets service', () => {
  it('preserves workflow input contracts in list responses', async () => {
    const gateway = new MockGateway('sandbox-recipes')
    const inputContract = {
      type: 'object',
      required: ['company'],
      properties: {
        company: { type: 'string' },
        depth: { enum: ['standard', 'deep'] },
      },
    }
    await gateway.createResource('workflowrecipes', {
      metadata: { name: 'due-diligence' },
      spec: {
        inputContract,
        triggers: { onDemand: { requiresApproval: true } },
        workloads: [{ id: 'svc', type: 'deployment', image: 'test:latest' }],
      },
      status: { phase: 'Ready' },
    })

    const userId = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e01'
    const state = workflowMemberState(userId, {
      direct: [{ namespace: 'sandbox-recipes', name: 'due-diligence' }],
    })
    const db = {
      query: vi.fn(async (text: string, values?: unknown[]) =>
        text === WORKFLOWS_OF_USER_SQL
          ? workflowAccessQueryResult(state, values)
          : { rows: [], rowCount: 0 }
      ),
    }

    const result = await listEffectiveWorkflowTargets({
      db,
      gateway: gateway as never,
      userId,
    })

    expect(result.items).toEqual([
      {
        namespace: 'sandbox-recipes',
        name: 'due-diligence',
        inputContract,
        targets: [{ kind: 'user', label: 'Personal' }],
      },
    ])
  })
})
