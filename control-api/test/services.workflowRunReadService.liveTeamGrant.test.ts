import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WORKFLOW_ACCESS_SQL } from '../src/services/access/workflowAccess.js'
import type { WorkflowRunRow } from '../src/services/workflowRunService.js'
import type { WorkflowRouteCaller } from '../src/services/workflows/types.js'
import { canCallerReadWorkflowRunWithApprovalTarget } from '../src/services/workflows/workflowRunReadService.js'
import { workflowAccessQueryResult, workflowMemberState } from './fixtures/workflowAccessModel.js'

const mockPoolQuery = vi.fn()

vi.mock('../src/db.js', () => ({
  pool: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
  },
}))

const NAMESPACE = 'sandbox-recipes'
const RECIPE = 'team-scheduled-recipe'
const TEAM_ID = '7b0d3c56-2f4e-4a51-9b8e-1c2d3e4f5a60'
const OTHER_TEAM_ID = '7b0d3c56-2f4e-4a51-9b8e-1c2d3e4f5a61'
const READER_ID = '0f6a9e1b-8c7d-4e2f-a1b3-c4d5e6f7a809'

/** What the access query answers for a member of both teams, `granted` being the one with the grant. */
const accessThrough = (granted: string) =>
  workflowAccessQueryResult(
    workflowMemberState(READER_ID, {
      teams: {
        [TEAM_ID]: [],
        [OTHER_TEAM_ID]: [],
        [granted]: [{ namespace: NAMESPACE, name: RECIPE }],
      },
    }),
    [READER_ID, NAMESPACE, RECIPE]
  )

function userCaller(): WorkflowRouteCaller {
  return {
    kind: 'user-session',
    claims: {
      userId: READER_ID,
      email: 'live-team-grant-reader@example.invalid',
      teamId: TEAM_ID,
      role: 'member',
      authGeneration: 1,
      exp: Math.floor(Date.now() / 1000) + 3_600,
    },
    session: {} as never,
  }
}

function scheduledTeamRun(): WorkflowRunRow {
  return {
    run_id: '5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a',
    recipe_namespace: NAMESPACE,
    recipe_name: RECIPE,
    phase: 'Running',
    actor_type: 'scheduled',
    team_id: TEAM_ID,
    usage_team_id: null,
    actor_id: null,
    idempotency_key: null,
    trigger_source: 'schedule',
    inputs: null,
    intermediate_parameters: null,
    output_overrides: null,
    child_recipe_name: null,
    child_recipe_namespace: null,
    owner_instance_id: null,
    max_duration_seconds: null,
    ttl_seconds_after_finished: null,
    approval_request_id: null,
    idempotency_payload_hash: null,
    started_at: null,
    completed_at: null,
    last_reconciled_at: null,
    created_at: '2026-11-05T00:00:00.000Z',
    updated_at: '2026-11-05T00:00:00.000Z',
  }
}

function expectAccessReadOnce(): void {
  expect(mockPoolQuery.mock.calls).toEqual([[WORKFLOW_ACCESS_SQL, [READER_ID, NAMESPACE, RECIPE]]])
}

describe('canCallerReadWorkflowRunWithApprovalTarget live team grant', () => {
  beforeEach(() => {
    mockPoolQuery.mockReset()
  })

  it('hides a team-scheduled run when only another team of the reader has the grant', async () => {
    mockPoolQuery.mockResolvedValueOnce(accessThrough(OTHER_TEAM_ID))

    await expect(
      canCallerReadWorkflowRunWithApprovalTarget(userCaller(), scheduledTeamRun())
    ).resolves.toBe(false)

    expectAccessReadOnce()
  })

  it('shows a team-scheduled run when its team has the grant', async () => {
    mockPoolQuery.mockResolvedValueOnce(accessThrough(TEAM_ID))

    await expect(
      canCallerReadWorkflowRunWithApprovalTarget(userCaller(), scheduledTeamRun())
    ).resolves.toBe(true)

    expectAccessReadOnce()
  })

  it('shows the reader their own run without looking at the grants', async () => {
    await expect(
      canCallerReadWorkflowRunWithApprovalTarget(userCaller(), {
        ...scheduledTeamRun(),
        actor_type: 'user',
        actor_id: READER_ID,
      })
    ).resolves.toBe(true)
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })
})
