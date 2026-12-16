import { describe, expect, it, vi } from 'vitest'
import {
  listEffectiveWorkflowTargets,
  resolveEffectiveWorkflowTriggerTarget,
} from '../src/services/workflows/effectiveWorkflowTargetsService.js'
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

    const db = {
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    }

    const result = await listEffectiveWorkflowTargets({
      caller: { kind: 'admin-ui', userId: 'admin-user' },
      db,
      gateway: gateway as never,
      userId: 'chat-user',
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

  it('returns the recipe input contract with a unique trigger target', async () => {
    const gateway = new MockGateway('sandbox-recipes')
    const inputContract = {
      type: 'object',
      required: ['company'],
      properties: { company: { type: 'string' } },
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
    const db = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }

    const result = await resolveEffectiveWorkflowTriggerTarget({
      caller: { kind: 'admin-ui', userId: 'admin-user' },
      db,
      gateway: gateway as never,
      userId: 'chat-user',
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'due-diligence',
    })

    expect(result).toMatchObject({ status: 'unique', inputContract })
  })
})
