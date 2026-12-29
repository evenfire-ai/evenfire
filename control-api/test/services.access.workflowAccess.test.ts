/**
 * What the workflow access functions do around their queries: which inputs they
 * refuse without asking the database, and how they read the rows. The database
 * is the reference model;
 * `services.access.workflowAccess.realPostgres.integration.test.ts` holds that
 * model equal to the real queries over the same cases.
 */
import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  WORKFLOWS_OF_USER_SQL,
  WORKFLOW_ACCESS_SQL,
  approvalCandidates,
  defaultApprover,
  isApprovalCandidate,
  isWorkflowAccessAllowed,
  resolveWorkflowAccess,
  workflowAccessOf,
} from '../src/services/access/workflowAccess.js'
import {
  WORKFLOW_ACCESS_CASES,
  type WorkflowAccessState,
  referenceWorkflowAccess,
  referenceWorkflowsOf,
  workflowAccessQueryResult,
  workflowAccessQuestions,
  workflowAccessStateArb,
  workflowAccessUsers,
} from './fixtures/workflowAccessModel.js'

function modelDb(state: WorkflowAccessState) {
  return {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      const expected = values?.length === 3 ? WORKFLOW_ACCESS_SQL : WORKFLOWS_OF_USER_SQL
      if (text !== expected) throw new Error(`unexpected query: ${text}`)
      return workflowAccessQueryResult(state, values)
    }),
  }
}

describe('resolveWorkflowAccess', () => {
  it.each(WORKFLOW_ACCESS_CASES)('$name', async c => {
    expect(referenceWorkflowAccess(c.state, c.userId, c.recipe)).toEqual(c.expected)
    const db = modelDb(c.state)
    expect(await resolveWorkflowAccess(db, c.userId, c.recipe)).toEqual(c.expected)
    expect(db.query).toHaveBeenCalledTimes(c.queries ? 1 : 0)
  })

  it('agrees with the reference model over generated states', async () => {
    await fc.assert(
      fc.asyncProperty(workflowAccessStateArb, async state => {
        for (const { userId, recipe } of workflowAccessQuestions(state)) {
          expect(await resolveWorkflowAccess(modelDb(state), userId, recipe)).toEqual(
            referenceWorkflowAccess(state, userId, recipe)
          )
        }
      })
    )
  })
})

describe('workflowAccessOf', () => {
  it('lists, in one query, what the reference model reaches over generated states', async () => {
    await fc.assert(
      fc.asyncProperty(workflowAccessStateArb, async state => {
        for (const userId of workflowAccessUsers(state)) {
          const db = modelDb(state)
          expect(await workflowAccessOf(db, userId)).toEqual(referenceWorkflowsOf(state, userId))
          expect(db.query).toHaveBeenCalledTimes(1)
        }
      })
    )
  })

  it.each(WORKFLOW_ACCESS_CASES.filter(c => c.name.startsWith('a user id that is not')))(
    'lists none without a query for $name',
    async ({ state, userId }) => {
      const db = modelDb(state)
      expect(await workflowAccessOf(db, userId)).toEqual(new Map())
      expect(db.query).not.toHaveBeenCalled()
    }
  )
})

it('rejects when the query fails instead of reporting no access', async () => {
  const failure = new Error('connection terminated')
  const db = { query: vi.fn().mockRejectedValue(failure) }
  const { userId, recipe } = WORKFLOW_ACCESS_CASES[0]
  await expect(resolveWorkflowAccess(db, userId, recipe)).rejects.toBe(failure)
  await expect(workflowAccessOf(db, userId)).rejects.toBe(failure)
})

describe('isWorkflowAccessAllowed', () => {
  const teams = [{ teamId: 'a1111111-1111-4111-8111-111111111111' }]
  it.each([
    [{ direct: false, teams: [], approvalTeams: [] }, false],
    [{ direct: true, teams: [], approvalTeams: [] }, true],
    [{ direct: false, teams, approvalTeams: [] }, true],
    [{ direct: true, teams, approvalTeams: teams }, true],
  ])('%j → %s', (access, allowed) => {
    expect(isWorkflowAccessAllowed(access)).toBe(allowed)
  })
})

describe('approval candidates', () => {
  const USER = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e01'
  const [A, B, C] = ['a1', 'b2', 'c3'].map(id => ({
    teamId: `${id}111111-1111-4111-8111-111111111111`,
  })) as [{ teamId: string }, { teamId: string }, { teamId: string }]
  const user = { userId: USER }

  it.each([
    ['nobody', { direct: false, teams: [], approvalTeams: [] }, []],
    ['no team that only triggers', { direct: false, teams: [A], approvalTeams: [] }, []],
    [
      'the teams in their order',
      { direct: false, teams: [C, A, B], approvalTeams: [C, B] },
      [C, B],
    ],
    ['the user before the teams', { direct: true, teams: [A], approvalTeams: [A] }, [user, A]],
    ['the user alone', { direct: true, teams: [A], approvalTeams: [] }, [user]],
  ])('are %s', (_name, access, expected) => {
    expect(approvalCandidates(USER, access)).toEqual(expected)
    expect(defaultApprover(USER, access)).toEqual(expected[0])
    for (const target of [user, A, B, C]) {
      expect(isApprovalCandidate(USER, access, target)).toBe(expected.includes(target))
    }
  })

  it('matches the ids whatever their case, and never a user with a team', () => {
    const access = { direct: true, teams: [A], approvalTeams: [A] }
    expect(isApprovalCandidate(USER, access, { teamId: A.teamId.toUpperCase() })).toBe(true)
    expect(isApprovalCandidate(USER.toUpperCase(), access, user)).toBe(true)
    expect(isApprovalCandidate(USER, access, { userId: A.teamId })).toBe(false)
    expect(isApprovalCandidate(USER, access, { teamId: USER })).toBe(false)
  })
})
