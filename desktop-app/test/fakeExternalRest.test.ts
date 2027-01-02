import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { AuthClient } from '../src/authClient.js'
import { config } from '../src/config.js'
import type { WorkflowNotificationStreamEvent } from '../src/types.js'
import {
  type FakePrincipal,
  ROTATION_OVERLAP_MS,
  createFakeExternalRest,
  isApprovalsListing,
} from '../testSupport/fakeExternalRest.js'
import { sessionUuid } from '../testSupport/sessionTokens.js'
import { approvalRequestedEvent, pendingApproval } from '../testSupport/workflowApprovalFixtures.js'

const TEAM = { id: '11111111-1111-4111-8111-111111111111', name: 'home' }
const APPROVAL = pendingApproval({
  id: 'aaaaaaaa-0000-4000-8000-000000000001',
  target: { team: TEAM },
})

const OTHER_TEAM = { id: '22222222-2222-4222-8222-222222222222', name: 'other' }

const principal = (name: string): FakePrincipal => ({
  id: sessionUuid(`user-${name}`),
  email: `${name}@example.test`,
  homeTeam: TEAM,
  teams: [TEAM],
  approvals: name === 'a' ? [APPROVAL] : [],
})
const A = principal('a')
const B = principal('b')

const thisHost = () => new URL(config.externalRestApiBaseUrl).origin

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the fake external-rest-api behind a real AuthClient', () => {
  it('each sign-in answers its own principal, and an unknown email is refused', async () => {
    const rest = createFakeExternalRest({ principals: [A, B] })
    const client = new AuthClient()
    const signedInA = await client.passwordLogin(A.email, 'synthetic-password')
    const signedInB = await client.passwordLogin(B.email, 'synthetic-password')

    expect((await client.getMe(signedInA.token)).id).toBe(A.id)
    expect((await client.getMe(signedInB.token)).id).toBe(B.id)
    expect((await client.listPendingWorkflowApprovals(signedInA.token)).items).toEqual([APPROVAL])
    expect((await client.listPendingWorkflowApprovals(signedInB.token)).items).toEqual([])
    await expect(client.passwordLogin('nobody@example.test', 'x')).rejects.toThrow()
    expect(rest.log.at(-1)).toMatchObject({ userId: null, environment: null })
  })

  it('a renewed token still works in the overlap, and ends its session when presented later', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => void vi.useRealTimers())
    const rest = createFakeExternalRest({ principals: [A, B] })
    const client = new AuthClient()
    const first = rest.mint(A, TEAM, thisHost())
    const elsewhere = rest.mint(A, TEAM, thisHost())
    const second = rest.rotate(first)!
    expect(rest.rotate(first)).toBe(second)
    expect(rest.rotate(second)).toBe(second)

    vi.setSystemTime(Date.now() + ROTATION_OVERLAP_MS)
    expect((await client.getMe(first)).id).toBe(A.id)
    expect((await client.getMe(second)).id).toBe(A.id)
    expect(rest.endedByReuse()).toEqual([])

    vi.setSystemTime(Date.now() + 1)
    await expect(client.getMe(first)).rejects.toMatchObject({ status: 401 })
    await expect(client.getMe(second)).rejects.toMatchObject({ status: 401 })
    expect(rest.endedByReuse()).toEqual([A.id])
    expect(rest.rotate(second)).toBeNull()
    expect((await client.getMe(elsewhere)).id).toBe(A.id)
  })

  it('remembers one replaced token, and ends the session when an older one is renewed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => void vi.useRealTimers())
    const rest = createFakeExternalRest({ principals: [A, B] })
    const client = new AuthClient()
    const first = rest.mint(A, TEAM, thisHost())
    const second = rest.rotate(first)!
    vi.setSystemTime(Date.now() + ROTATION_OVERLAP_MS + 1)
    const third = rest.rotate(second)!

    expect(third).not.toBe(second)
    expect((await client.getMe(second)).id).toBe(A.id)
    expect(rest.rotate(first)).toBeNull()
    await expect(client.getMe(third)).rejects.toMatchObject({ status: 401 })
  })

  it('a token is refused at a host that did not issue it, and the log names both', async () => {
    const rest = createFakeExternalRest({ principals: [A] })
    const elsewhere = 'https://other-backend.example.test'
    const token = rest.mint(A, TEAM, elsewhere)

    await expect(new AuthClient().getMe(token)).rejects.toMatchObject({ status: 401 })
    expect(rest.log).toEqual([
      expect.objectContaining({ host: thisHost(), userId: A.id, environment: elsewhere }),
    ])
  })

  it('a decision is refused for a malformed, an unknown and another user’s approval', async () => {
    const rest = createFakeExternalRest({ principals: [A, B] })
    const client = new AuthClient()
    const tokenOfA = rest.mint(A, TEAM, thisHost())
    const tokenOfB = rest.mint(B, TEAM, thisHost())
    const unknown = 'aaaaaaaa-0000-4000-8000-00000000ffff'

    const refused = (token: string, id: string) =>
      expect(client.decideWorkflowApproval(token, id, 'approve')).rejects
    await refused(tokenOfA, 'approval-a').toMatchObject({ status: 400 })
    await refused(tokenOfA, unknown).toMatchObject({ status: 404 })
    await refused(tokenOfB, APPROVAL.id).toMatchObject({ status: 403 })
    expect(await client.decideWorkflowApproval(tokenOfA, APPROVAL.id, 'approve')).toEqual({
      ok: true,
    })
  })

  it('a team switch needs a team id and a membership, and answers the team by name', async () => {
    const user = { ...A, teams: [TEAM, OTHER_TEAM] }
    const rest = createFakeExternalRest({ principals: [user, B] })
    const client = new AuthClient()

    const tokenOfB = rest.mint(B, TEAM, thisHost())
    await expect(client.switchTeam(tokenOfB, '')).rejects.toMatchObject({ status: 400 })
    await expect(client.switchTeam(tokenOfB, OTHER_TEAM.id)).rejects.toMatchObject({ status: 403 })

    const switched = await client.switchTeam(rest.mint(user, TEAM, thisHost()), OTHER_TEAM.id)
    expect(switched.team).toMatchObject(OTHER_TEAM)
    expect((await client.getMe(switched.token)).teamId).toBe(OTHER_TEAM.id)
  })

  it('an approvals listing refuses a limit that is not positive and clamps a small one', async () => {
    const rest = createFakeExternalRest({ principals: [A] })
    const client = new AuthClient()
    const token = rest.mint(A, TEAM, thisHost())
    await expect(client.listPendingWorkflowApprovals(token, 0)).rejects.toMatchObject({
      status: 400,
    })
    expect((await client.listPendingWorkflowApprovals(token, 0.5)).items).toEqual([APPROVAL])
  })

  it('a held request is released with its own answer or with the chosen HTTP status', async () => {
    const rest = createFakeExternalRest({ principals: [A] })
    const token = rest.mint(A, TEAM, thisHost())
    const client = new AuthClient()

    const failing = rest.hold(isApprovalsListing)
    const failed = expect(client.listPendingWorkflowApprovals(token)).rejects.toMatchObject({
      status: 500,
    })
    await failing.reached
    failing.release({ status: 500 })
    await failed

    const passing = rest.hold(isApprovalsListing)
    const listed = client.listPendingWorkflowApprovals(token)
    await passing.reached
    passing.release()
    expect((await listed).items).toEqual([APPROVAL])
  })

  it('a notification stream delivers to its own user and ends with the test', async () => {
    let streamOfA: Promise<void> | undefined
    // Registered before the fake, so it runs after the fake's own cleanup.
    onTestFinished(async () => {
      await expect(streamOfA).resolves.toBeUndefined()
    })
    const rest = createFakeExternalRest({ principals: [A, B] })
    const client = new AuthClient()
    const seen: Record<'a' | 'b', WorkflowNotificationStreamEvent[]> = { a: [], b: [] }
    const abortB = new AbortController()
    streamOfA = client.openWorkflowNotificationStream(
      rest.mint(A, TEAM, thisHost()),
      event => seen.a.push(event),
      new AbortController().signal
    )
    const streamOfB = client.openWorkflowNotificationStream(
      rest.mint(B, TEAM, thisHost()),
      event => seen.b.push(event),
      abortB.signal
    )
    await vi.waitFor(() => expect([seen.a.length, seen.b.length]).toEqual([1, 1]))

    const requested = approvalRequestedEvent(APPROVAL)
    rest.notify(A.id, requested)
    await vi.waitFor(() => expect(seen.a).toEqual([{ type: 'open' }, requested]))
    expect(seen.b).toEqual([{ type: 'open' }])

    abortB.abort()
    await expect(streamOfB).rejects.toThrow()
    expect(() => rest.notify(B.id, requested)).toThrow(/no notification stream is open/)
  })
})
