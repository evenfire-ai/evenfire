/**
 * Workflow approvals listed and decided from main while the session moves
 * underneath: a transient team hop, a runtime profile change.
 *
 * AppService and AuthClient are real; only `fetch` is faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  type FakePrincipal,
  type FakeTeam,
  createFakeExternalRest,
  isApprovalDecision,
  isApprovalsListing,
  isWorkflowsListing,
} from '../../testSupport/fakeExternalRest.js'
import { pendingApproval } from '../../testSupport/workflowApprovalFixtures.js'
import type { PendingWorkflowApproval, WorkflowApprovalDecisionResult } from '../types.js'

type App = {
  me: { id: string; teamId: string | null } | null
  passwordLogin(email: string, password: string): Promise<unknown>
  selectRuntimeConfig(optionId: string): Promise<unknown>
  getSessionGeneration(): number
  listWorkflows(): Promise<unknown>
  listPendingWorkflowApprovals(limit?: number): Promise<PendingWorkflowApproval[]>
  decideWorkflowApproval(
    approvalId: string,
    decision: 'approve' | 'deny'
  ): Promise<WorkflowApprovalDecisionResult>
}

const HOME: FakeTeam = { id: '11111111-1111-4111-8111-111111111111', name: 'home' }
const OTHER: FakeTeam = { id: '22222222-2222-4222-8222-222222222222', name: 'other' }
const USER_ID = '0b9f6a4e-6d1c-4c3e-9a51-2f0d3c8e7a10'
const OWN_APPROVAL = 'aaaaaaaa-0000-4000-8000-000000000001'
const OTHER_TEAM_APPROVAL = 'aaaaaaaa-0000-4000-8000-000000000002'

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
})

/** Signed in through the real password login, on the home team. */
async function signedIn(teams: FakeTeam[] = [HOME, OTHER]) {
  const user: FakePrincipal = {
    id: USER_ID,
    email: 'user-a@example.test',
    homeTeam: HOME,
    teams,
    approvals: [
      pendingApproval({
        id: OWN_APPROVAL,
        target: { userId: USER_ID },
        requestedAt: '2026-12-01T11:00:00.000Z',
      }),
      pendingApproval({
        id: OTHER_TEAM_APPROVAL,
        target: { team: OTHER },
        requestedAt: '2026-12-01T10:00:00.000Z',
      }),
    ],
  }
  const rest = createFakeExternalRest({ principals: [user] })
  const { service, runtimeConfig } = await createNativeCommitTestHarness()
  const app = service as unknown as App
  const signIn = () => app.passwordLogin(user.email, 'synthetic-password')
  return { app, rest, runtimeConfig, signIn }
}

/** True when the operation settles in time; false when something holds it. */
const settlesWithin = (operation: Promise<unknown>, ms: number) =>
  Promise.race([
    operation.then(
      () => true,
      () => true
    ),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms)),
  ])

describe('listing approvals while the runtime profile changes', () => {
  // With the current team first, its own request is in flight when the profile
  // changes. With another team first, that request may run inside a team hop.
  it.each([
    ['the current team', [HOME, OTHER]],
    ['another team', [OTHER, HOME]],
  ])(
    'a change to another profile of the same backend keeps the listing (%s is listed first)',
    async (_first, teams) => {
      const { app, rest, runtimeConfig, signIn } = await signedIn(teams)
      // A saved copy of Localhost is the only profile with a sibling on the
      // same backend: saved profiles are deduplicated by their REST address.
      await runtimeConfig.saveDesktopRuntimeConfig({
        externalRestApiBaseUrl: 'http://127.0.0.1:8091',
        rpcProxyBaseUrl: 'http://127.0.0.1:8094',
        appName: 'Local copy',
      })
      const savedCopy = runtimeConfig.getDesktopRuntimeConfigState().activeOptionId
      await signIn()
      const generation = app.getSessionGeneration()

      const inFlight = rest.hold(isApprovalsListing)
      const listing = app.listPendingWorkflowApprovals()
      await inFlight.reached
      const change = app.selectRuntimeConfig('__localhost__')
      // The change finishes here unless a hop keeps it waiting.
      await settlesWithin(change, 200)
      inFlight.release()
      await change

      expect((await listing).map(approval => approval.id)).toEqual([
        OWN_APPROVAL,
        OTHER_TEAM_APPROVAL,
      ])
      // Witness: the profile did change, and the session outlived it.
      expect(savedCopy).not.toBe('__localhost__')
      expect(runtimeConfig.getDesktopRuntimeConfigState().activeOptionId).toBe('__localhost__')
      expect(app.getSessionGeneration()).toBeGreaterThan(generation)
      expect(app.me?.id).toBe(USER_ID)
    }
  )
})

describe('deciding an approval while a team hop is open', () => {
  it('the decision waits for the hop and leaves once, with the home team token', async () => {
    const { app, rest, signIn } = await signedIn()
    await signIn()
    const inHop = rest.hold(request => isWorkflowsListing(request) && request.teamId === OTHER.id)
    const workflows = app.listWorkflows()
    await inHop.reached
    // Witness: the session is on the borrowed team.
    expect(app.me?.teamId).toBe(OTHER.id)

    const decision = app.decideWorkflowApproval(OWN_APPROVAL, 'approve')
    expect(await settlesWithin(decision, 50)).toBe(false)
    const sentDuringHop = rest.log.filter(isApprovalDecision).length
    inHop.release()
    await workflows

    expect(await decision).toEqual({ ok: true })
    expect(sentDuringHop).toBe(0)
    expect(rest.log.filter(isApprovalDecision)).toEqual([
      expect.objectContaining({
        path: `/api/v1/workflow-approvals/${OWN_APPROVAL}/decide`,
        userId: USER_ID,
        teamId: HOME.id,
        body: { decision: 'approve' },
      }),
    ])
  })
})
