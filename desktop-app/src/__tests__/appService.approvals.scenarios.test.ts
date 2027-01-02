/**
 * Workflow approvals listed and decided from main while the session moves
 * underneath: a logout, another user's login, a transient team hop, a runtime
 * profile change.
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
  isTeamSwitch,
  isWorkflowsListing,
} from '../../testSupport/fakeExternalRest.js'
import {
  approvalRequestedEvent,
  pendingApproval,
} from '../../testSupport/workflowApprovalFixtures.js'
import type {
  PendingWorkflowApproval,
  WorkflowApprovalDecisionResult,
  WorkflowNotificationStreamEvent,
} from '../types.js'

type App = {
  sessionToken: string | null
  me: { id: string; teamId: string | null } | null
  passwordLogin(email: string, password: string): Promise<unknown>
  logout(): Promise<number>
  selectRuntimeConfig(optionId: string): Promise<unknown>
  getSessionGeneration(): number
  listWorkflows(): Promise<unknown>
  listPendingWorkflowApprovals(limit?: number): Promise<PendingWorkflowApproval[]>
  decideWorkflowApproval(
    approvalId: string,
    decision: 'approve' | 'deny',
    note?: string
  ): Promise<WorkflowApprovalDecisionResult>
  startWorkflowNotificationStream(
    streamId: string,
    ownerId: number,
    onEvent: (event: WorkflowNotificationStreamEvent) => void
  ): void
  stopWorkflowNotificationStream(streamId: string): boolean
}

const HOME: FakeTeam = { id: '11111111-1111-4111-8111-111111111111', name: 'home' }
const OTHER: FakeTeam = { id: '22222222-2222-4222-8222-222222222222', name: 'other' }
const USER_ID = '0b9f6a4e-6d1c-4c3e-9a51-2f0d3c8e7a10'
const NEXT_USER_ID = '5d2c7b18-93fe-4a06-8c4d-71e0b6a9f325'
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

/**
 * `signIn` signs the user in through the real password login, on the home team;
 * `signInNextUser` does it for a second user, who may decide the other team's
 * approval too.
 */
async function signedIn(teams: FakeTeam[] = [HOME, OTHER]) {
  const otherTeamApproval = pendingApproval({
    id: OTHER_TEAM_APPROVAL,
    target: { team: OTHER },
    requestedAt: '2026-12-01T10:00:00.000Z',
  })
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
      otherTeamApproval,
    ],
  }
  const nextUser: FakePrincipal = {
    id: NEXT_USER_ID,
    email: 'user-b@example.test',
    homeTeam: OTHER,
    teams: [OTHER],
    approvals: [otherTeamApproval],
  }
  const rest = createFakeExternalRest({ principals: [user, nextUser] })
  const { service, runtimeConfig, optionB } = await createNativeCommitTestHarness()
  const app = service as unknown as App
  const signIn = () => app.passwordLogin(user.email, 'synthetic-password')
  const signInNextUser = () => app.passwordLogin(nextUser.email, 'synthetic-password')
  return { app, rest, runtimeConfig, optionB, signIn, signInNextUser }
}

/**
 * A saved copy of Localhost is the only profile with a sibling on the same
 * backend, '__localhost__': saved profiles are deduplicated by their REST address.
 */
const selectSavedLocalhost = (
  runtimeConfig: Awaited<ReturnType<typeof createNativeCommitTestHarness>>['runtimeConfig']
) =>
  runtimeConfig.saveDesktopRuntimeConfig({
    externalRestApiBaseUrl: 'http://127.0.0.1:8091',
    rpcProxyBaseUrl: 'http://127.0.0.1:8094',
    appName: 'Local copy',
  })

/** What the caller gets, with its rejection already handled. */
const listed = (listing: Promise<PendingWorkflowApproval[]>) =>
  listing.then(
    items => ({ items: items.map(item => item.id) }),
    (error: Error & { status?: number }) => ({ error: error.message, status: error.status })
  )
const decided = (decision: Promise<WorkflowApprovalDecisionResult>) =>
  decision.then(
    result => ({ result }),
    (error: Error) => ({ error: error.message })
  )

const STALE = { error: expect.stringMatching(/^stale_auth_epoch:/) as string, status: undefined }
const BACKEND_500 = { error: expect.stringContaining('held_request_failed') as string, status: 500 }
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** True when the operation settles in time; false when something holds it. */
const settlesWithin = (operation: Promise<unknown>, ms: number) =>
  Promise.race([
    operation.then(
      () => true,
      () => true
    ),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms)),
  ])

describe('listing approvals of a user of several teams', () => {
  it('asks the backend once, without a team hop, and returns its answer', async () => {
    const { app, rest, signIn } = await signedIn()
    await signIn()
    const before = rest.log.length

    const items = await app.listPendingWorkflowApprovals()

    expect(items.map(approval => approval.id)).toEqual([OWN_APPROVAL, OTHER_TEAM_APPROVAL])
    expect(
      rest.log
        .slice(before)
        // The sign-in looks up the Profile UI address in the background.
        .filter(request => request.path !== '/api/v1/desktop/environment')
        .map(request => `${request.method} ${request.path}`)
    ).toEqual(['GET /api/v1/workflow-approvals'])
  })

  it('returns no more than the requested number of approvals, the newest first', async () => {
    const { app, signIn } = await signedIn()
    await signIn()

    expect(await listed(app.listPendingWorkflowApprovals(1))).toEqual({ items: [OWN_APPROVAL] })
  })

  it('does not wait for an open team hop, whose borrowed token gets the same answer', async () => {
    const { app, rest, signIn } = await signedIn()
    await signIn()
    const inHop = rest.hold(request => isWorkflowsListing(request) && request.teamId === OTHER.id)
    const workflows = app.listWorkflows()
    await inHop.reached

    const listing = listed(app.listPendingWorkflowApprovals())
    const settledDuringHop = await settlesWithin(listing, 200)
    inHop.release()
    await workflows

    expect(settledDuringHop).toBe(true)
    expect(await listing).toEqual({ items: [OWN_APPROVAL, OTHER_TEAM_APPROVAL] })
    expect(rest.log.filter(isApprovalsListing).map(request => request.teamId)).toEqual([OTHER.id])
  })
})

describe('listing approvals while the session changes', () => {
  /** A listing whose first request, with the home team's token, is in flight. */
  async function listingInFlight() {
    const setup = await signedIn()
    await setup.signIn()
    const inFlight = setup.rest.hold(
      request => isApprovalsListing(request) && request.teamId === HOME.id
    )
    const listing = listed(setup.app.listPendingWorkflowApprovals())
    await inFlight.reached
    return { ...setup, inFlight, listing }
  }

  it('a logout makes the listing reject instead of answering for the closed session', async () => {
    const { app, inFlight, listing } = await listingInFlight()
    await app.logout()
    inFlight.release()

    expect(await listing).toEqual(STALE)
    expect(app.me).toBeNull()
  })

  it("another user's login makes the listing reject instead of answering in their session", async () => {
    const { app, signInNextUser, inFlight, listing } = await listingInFlight()
    await app.logout()
    await signInNextUser()
    inFlight.release()

    expect(await listing).toEqual(STALE)
    expect(app.me?.id).toBe(NEXT_USER_ID)
  })

  it('a request that fails after a logout is reported as a session change', async () => {
    const { app, inFlight, listing } = await listingInFlight()
    await app.logout()
    inFlight.release({ status: 401 })

    expect(await listing).toEqual(STALE)
  })

  it('a request that fails in a stable session rejects with the backend error', async () => {
    const { app, inFlight, listing } = await listingInFlight()
    inFlight.release({ status: 500 })

    expect(await listing).toEqual(BACKEND_500)
    expect(app.me?.id).toBe(USER_ID)
  })

  it('a change to a profile of another backend makes the listing reject', async () => {
    const { app, optionB, inFlight, listing } = await listingInFlight()
    await app.selectRuntimeConfig(optionB.id)
    inFlight.release()

    expect(await listing).toEqual(STALE)
    expect(app.me).toBeNull()
  })

  it('a session with a token and no committed user rejects without a request', async () => {
    const { app, rest, signIn } = await signedIn()
    await signIn()
    // A restore holds this state between its two writes.
    app.me = null

    expect(await listed(app.listPendingWorkflowApprovals())).toEqual({
      error: 'stale_auth_epoch: no committed principal for the approvals listing',
      status: undefined,
    })
    expect(rest.log.filter(isApprovalsListing)).toEqual([])
  })
})

describe('listing approvals across the end of a team hop', () => {
  /** A listing asked inside a hop and still in flight once the hop has closed. */
  async function listingOutlivesHop() {
    const { app, rest, signIn } = await signedIn()
    await signIn()
    const inHop = rest.hold(request => isWorkflowsListing(request) && request.teamId === OTHER.id)
    const workflows = app.listWorkflows()
    await inHop.reached
    const borrowedToken = app.sessionToken

    const inFlight = rest.hold(isApprovalsListing)
    const listing = listed(app.listPendingWorkflowApprovals())
    // A listing that queues behind the hop only sends its request afterwards.
    await settlesWithin(inFlight.reached, 100)
    inHop.release()
    await workflows
    await inFlight.reached
    // Witness: same user, another token.
    expect(app.sessionToken).not.toBe(borrowedToken)
    expect(app.me).toMatchObject({ id: USER_ID, teamId: HOME.id })
    return { inFlight, listing }
  }

  it('a failed request rejects with the backend error: the token changed, the user did not', async () => {
    const { inFlight, listing } = await listingOutlivesHop()
    inFlight.release({ status: 500 })
    expect(await listing).toEqual(BACKEND_500)
  })

  it('an answered request returns the approvals: the token changed, the user did not', async () => {
    const { inFlight, listing } = await listingOutlivesHop()
    inFlight.release()
    expect(await listing).toEqual({ items: [OWN_APPROVAL, OTHER_TEAM_APPROVAL] })
  })
})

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
      await selectSavedLocalhost(runtimeConfig)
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

describe('deciding an approval of another team', () => {
  it('sends the decision with the home team token and no team hop', async () => {
    const { app, rest, signIn } = await signedIn()
    await signIn()
    const events: WorkflowNotificationStreamEvent[] = []
    app.startWorkflowNotificationStream('stream-1', 1, event => events.push(event))
    try {
      await vi.waitFor(() => expect(events).toEqual([{ type: 'open' }]))
      rest.notify(
        USER_ID,
        approvalRequestedEvent(
          pendingApproval({ id: OTHER_TEAM_APPROVAL, target: { team: OTHER } })
        )
      )
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe('approval.requested'))

      expect(await app.decideWorkflowApproval(OTHER_TEAM_APPROVAL, 'approve')).toEqual({ ok: true })
    } finally {
      app.stopWorkflowNotificationStream('stream-1')
    }

    expect(rest.log.filter(isTeamSwitch)).toEqual([])
    expect(rest.log.filter(isApprovalDecision)).toEqual([
      expect.objectContaining({ userId: USER_ID, teamId: HOME.id }),
    ])
  })
})

describe('what a decision tells the backend', () => {
  it('a denial is sent as a denial, with its note', async () => {
    const { app, rest, signIn } = await signedIn()
    await signIn()

    await app.decideWorkflowApproval(OWN_APPROVAL, 'deny', 'not this release')

    expect(rest.log.filter(isApprovalDecision)).toEqual([
      expect.objectContaining({
        path: `/api/v1/workflow-approvals/${OWN_APPROVAL}/decide`,
        body: { decision: 'deny', note: 'not this release' },
      }),
    ])
  })
})

describe('deciding an approval while the session changes', () => {
  it('leaves at once with the token of the user who decided, though the team queue is held', async () => {
    const { app, rest, signIn, signInNextUser } = await signedIn()
    await signIn()
    // A request of the current team holds the team queue and not the auth owner,
    // so a logout and a login can finish meanwhile.
    const queued = rest.hold(isWorkflowsListing)
    const workflows = app.listWorkflows().catch(() => undefined)
    await queued.reached

    const decision = decided(app.decideWorkflowApproval(OTHER_TEAM_APPROVAL, 'approve'))
    await app.logout()
    await signInNextUser()
    queued.release()
    await workflows
    const outcome = await decision

    expect(app.me?.id).toBe(NEXT_USER_ID)
    expect(rest.log.filter(isApprovalDecision)).toEqual([
      expect.objectContaining({ userId: USER_ID, teamId: HOME.id }),
    ])
    expect(outcome).toEqual({ result: { ok: true } })
  })

  it('survives a change to another profile of the same backend while it waits', async () => {
    const { app, rest, runtimeConfig, signIn } = await signedIn()
    await selectSavedLocalhost(runtimeConfig)
    await signIn()
    const inHop = rest.hold(request => isWorkflowsListing(request) && request.teamId === OTHER.id)
    // The change of profile ends the workflows listing, which is not under test.
    const workflows = app.listWorkflows().catch(() => undefined)
    await inHop.reached
    const generation = app.getSessionGeneration()

    // Both wait for the hop, the change first.
    const change = app.selectRuntimeConfig('__localhost__')
    const decision = decided(app.decideWorkflowApproval(OTHER_TEAM_APPROVAL, 'approve'))
    inHop.release()
    await Promise.all([workflows, change])

    expect(await decision).toEqual({ result: { ok: true } })
    expect(rest.log.filter(isApprovalDecision)).toEqual([
      expect.objectContaining({ userId: USER_ID, teamId: HOME.id }),
    ])
    // Witness: the change did run, and the session outlived it.
    expect(runtimeConfig.getDesktopRuntimeConfigState().activeOptionId).toBe('__localhost__')
    expect(app.getSessionGeneration()).toBeGreaterThan(generation)
  })

  it("is not sent with the next user's token when their login was already waiting", async () => {
    const { app, rest, signIn, signInNextUser } = await signedIn()
    await signIn()
    // The login leaves before the hop opens: a login asked during the hop would
    // wait for it, and the decision would go first.
    const loginAnswer = rest.hold(request => request.path === '/api/v1/auth/password-login')
    const login = signInNextUser()
    await loginAnswer.reached
    const inHop = rest.hold(request => isWorkflowsListing(request) && request.teamId === OTHER.id)
    const workflows = app.listWorkflows().catch(() => undefined)
    await inHop.reached
    loginAnswer.release()
    // The login now waits for the hop to install its session.
    await pause(50)
    expect(app.me?.id).toBe(USER_ID)

    const decision = decided(app.decideWorkflowApproval(OTHER_TEAM_APPROVAL, 'approve'))
    await pause(50)
    inHop.release()
    await Promise.all([workflows, login])
    const outcome = await decision

    expect(app.me?.id).toBe(NEXT_USER_ID)
    expect(rest.log.filter(isApprovalDecision)).toEqual([])
    expect(outcome).toEqual({
      error: 'stale_auth_epoch: the session changed before the decision',
    })
  })

  it('a session with a token and no committed user rejects without a request', async () => {
    const { app, rest, signIn } = await signedIn()
    await signIn()
    app.me = null

    expect(await decided(app.decideWorkflowApproval(OWN_APPROVAL, 'approve'))).toEqual({
      error: 'stale_auth_epoch: no committed principal for the decision',
    })
    expect(rest.log.filter(isApprovalDecision)).toEqual([])
  })
})
