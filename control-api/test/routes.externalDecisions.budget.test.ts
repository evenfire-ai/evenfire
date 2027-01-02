import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import { createExternalUserApprovalDecisionsRouter } from '../src/routes/external/decisions.routes.js'
import { AccessExecutionBudget } from '../src/services/access/accessExecutionBudget.js'

const approvalId = '66666666-6666-4666-8666-666666666666'
const userId = '11111111-1111-4111-8111-111111111111'

const mocks = vi.hoisted(() => ({
  sessionContract: 'v2' as 'v1' | 'v2',
  recordDecision: vi.fn(),
}))

vi.mock('../src/config.js', () => ({
  config: {
    approvalRlExternalClientIpPerMin: 1000,
    approvalRlExternalEdgePerMin: 1000,
    approvalRlExternalPerMin: 1000,
  },
}))

const passThrough = vi.hoisted(() => (_req: unknown, _res: unknown, next: () => void) => next())

vi.mock('../src/middleware/externalClientIdentity.js', () => ({
  createExternalClientRateLimiters: () => [],
}))
vi.mock('../src/middleware/mcpHostHttpMetrics.js', () => ({
  mcpHostHttpMetrics: () => passThrough,
}))
vi.mock('../src/middleware/rateLimitMiddleware.js', () => ({
  rateLimitMiddleware: () => passThrough,
}))
vi.mock('../src/middleware/externalSessionAuth.js', () => ({
  requireValidExternalSessionToken: (
    req: Record<string, unknown>,
    _res: unknown,
    next: () => void
  ) => {
    req.externalAuth = { userId }
    req.externalSessionAuthentication = {
      authorityContext:
        mocks.sessionContract === 'v2'
          ? { contract: 'v2', userId, sid: 'sid-1', sessionVersion: 1 }
          : { contract: 'v1', userId },
    }
    next()
  },
}))
vi.mock('../src/middleware/approvalDecisionAccess.js', () => ({
  requireApprovalDecisionAccess:
    () => (req: Record<string, unknown>, _res: unknown, next: () => void) => {
      req.approval = { id: approvalId, target_team_id: null }
      next()
    },
}))
vi.mock('../src/services/userApprovalRequestService.js', () => {
  class ApprovalConsumeError extends Error {}
  class ApprovalTriggerRunIdempotencyConflictError extends Error {}
  class WorkflowApprovalAuthorityRequiredError extends Error {}
  return {
    ApprovalConsumeError,
    ApprovalTriggerRunIdempotencyConflictError,
    WorkflowApprovalAuthorityRequiredError,
    listPendingApprovalsForUser: vi.fn(),
    recordDecision: (...args: unknown[]) => mocks.recordDecision(...args),
  }
})
vi.mock('../src/services/workflows/workflowRunReadService.js', () => ({
  mapDbRun: (row: unknown) => row,
}))

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use(createExternalUserApprovalDecisionsRouter())
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: String(error) })
  })
  return app
}

describe('external approval decisions: no action budget', () => {
  let createBudget: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    mocks.recordDecision.mockReset()
    createBudget = vi.spyOn(AccessExecutionBudget, 'create')
  })

  afterEach(() => {
    createBudget.mockRestore()
  })

  it.each(['v1', 'v2'] as const)('allocates no budget for a %s decision', async contract => {
    mocks.sessionContract = contract
    mocks.recordDecision.mockResolvedValue({ ok: true })

    const response = await request(makeApp())
      .post(`/external/workflow-approvals/${approvalId}/decide`)
      .send({ decision: 'deny' })

    // Witness: the handler answered and recorded the decision.
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    expect(response.body).toEqual({ ok: true })
    expect(mocks.recordDecision).toHaveBeenCalledTimes(1)
    expect(mocks.recordDecision.mock.calls[0]).toHaveLength(5)
    expect(createBudget).toHaveBeenCalledTimes(0)
  })
})
