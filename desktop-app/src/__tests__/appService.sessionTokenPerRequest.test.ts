/**
 * Every request of main leaves with the session token of the instant it is sent. A token that a
 * renewal replaced still works for a few seconds; presented later, the server takes it for a
 * stolen one and ends the session. Here the token is renewed in the middle of each operation that
 * makes several requests, and the session must still be alive when it finishes.
 *
 * AppService and its clients are real; only `fetch` is faked, and the test stands for the renewal
 * by asking the server for the successor and writing it to the session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  type FakeExternalRestOptions,
  type FakePrincipal,
  type FakeTeam,
  type LoggedRequest,
  ROTATION_OVERLAP_MS,
  type RouteReply,
  createFakeExternalRest,
  isApprovalDecision,
  isTeamSwitch,
  isWorkflowsListing,
} from '../../testSupport/fakeExternalRest.js'
import { pendingApproval } from '../../testSupport/workflowApprovalFixtures.js'
import type { AppService } from '../appService.js'
import type { WorkflowNotificationStreamEvent } from '../types.js'

/** The private state a renewal or a boundary touches; everything else goes through the public API. */
type Internals = {
  sessionToken: string | null
  me: { id: string } | null
  gfsAuthEpoch: number
  workflowTeamByKey: Map<string, string>
  suspendDesktopGfsUploadsForAuthBoundary: (...args: unknown[]) => Promise<void>
  readDesktopGfsUploadState: () => Promise<unknown>
}

const HOME: FakeTeam = { id: '11111111-1111-4111-8111-111111111111', name: 'home' }
const OTHER: FakeTeam = { id: '22222222-2222-4222-8222-222222222222', name: 'other' }
const USER_ID = '0b9f6a4e-6d1c-4c3e-9a51-2f0d3c8e7a10'
const NEXT_USER_ID = '5d2c7b18-93fe-4a06-8c4d-71e0b6a9f325'
const APPROVAL = 'aaaaaaaa-0000-4000-8000-000000000001'
const RID = 'b'.repeat(32)
const URI = `gfs://main/${RID}`
const UPLOAD_ID = 'cccccccc-0000-4000-8000-000000000001'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
})

type Options = Pick<FakeExternalRestOptions<string>, 'routes' | 'otherServices'> & {
  homeTeam?: FakeTeam | null
  teams?: FakeTeam[]
}

async function signedIn({ homeTeam = HOME, teams = [HOME], ...routes }: Options = {}) {
  const user: FakePrincipal = {
    id: USER_ID,
    email: 'user-a@example.test',
    homeTeam,
    teams,
    approvals: [pendingApproval({ id: APPROVAL, target: { userId: USER_ID } })],
  }
  const nextUser: FakePrincipal = {
    id: NEXT_USER_ID,
    email: 'user-b@example.test',
    homeTeam: OTHER,
    teams: [OTHER],
    approvals: [],
  }
  const rest = createFakeExternalRest({ principals: [user, nextUser], ...routes })
  const harness = await createNativeCommitTestHarness()
  const app = harness.service as unknown as AppService
  const internals = harness.service as unknown as Internals
  await app.passwordLogin(user.email, 'synthetic-password')
  const signedInAt = rest.log.length
  return {
    ...harness,
    app,
    internals,
    rest,
    /** Requests since the sign-in, without the background lookup of the Profile UI address. */
    requests: () =>
      rest.log.slice(signedInAt).filter(({ path }) => path !== '/api/v1/desktop/environment'),
    signInNextUser: () => app.passwordLogin(nextUser.email, 'synthetic-password'),
    /** Renews the token, long enough ago for the server to refuse the old one. */
    renew() {
      const successor = rest.rotate(internals.sessionToken)
      if (!successor) throw new Error('the session cannot be renewed')
      internals.sessionToken = successor
      vi.setSystemTime(Date.now() + ROTATION_OVERLAP_MS + 1_000)
    },
  }
}

type SignedIn = Awaited<ReturnType<typeof signedIn>>

/** The damage a late token does, read where the user would notice it: the next request. */
async function expectSessionAlive({ app, rest }: SignedIn) {
  expect(rest.endedByReuse()).toEqual([])
  await expect(app.listPendingWorkflowApprovals()).resolves.toHaveLength(1)
}

const isPath = (suffix: string) => (request: LoggedRequest) => request.path.endsWith(suffix)
const ok = (body: unknown): RouteReply => ({ status: 200, body })
const failure = (operation: Promise<unknown>) =>
  operation.then(
    () => null,
    (error: Error) => error.message
  )

describe('a listing with a renewal in the middle', () => {
  const routes = {
    'GET /api/v1/workflows': () =>
      ok({ items: [{ metadata: { namespace: 'recipes', name: 'daily' } }], count: 1 }),
    'GET /api/v1/me/contexts': () => ok({ userId: USER_ID, contextIds: ['ctx'] }),
    'GET /api/v1/me/agents': () => ok({ userId: USER_ID, agentNames: ['agent-a'] }),
    'GET /api/v1/team/contexts': () => ok({ teamId: HOME.id, contextIds: [] }),
    'GET /api/v1/team/agents': () => ok({ teamId: HOME.id, agentNames: [] }),
  }

  it.each([
    ['answers', undefined],
    ['fails', { status: 500 }],
  ] as const)('lists the workflows when the team list %s', async (_outcome, answer) => {
    const session = await signedIn({ routes })
    const teams = session.rest.hold(isPath('/me/teams'))
    const listing = session.app.listWorkflows()
    await teams.reached
    session.renew()
    teams.release(answer)

    expect((await listing).items).toHaveLength(1)
    await expectSessionAlive(session)
  })

  it('publishes the catalog, and an error of a request is that error', async () => {
    const session = await signedIn({ routes })
    const generation = session.app.getSessionGeneration()
    for (const answer of [undefined, { status: 500 }]) {
      const contexts = session.rest.hold(isPath('/me/contexts'))
      const catalog = session.app.getAccessCatalog().then(
        ({ agentNames }) => agentNames,
        (error: { status?: number }) => error.status
      )
      await contexts.reached
      session.renew()
      contexts.release(answer)
      expect(await catalog).toEqual(answer ? 500 : ['agent-a'])
    }

    expect(session.app.getSessionGeneration()).toBe(generation)
    await expectSessionAlive(session)
  })
})

describe('a download with a renewal between finding the file and reading it', () => {
  const routes = {
    'GET /api/v1/me/gfs/resolve': () =>
      ok({ ok: true, data: { rid: RID, resourceId: RID, drive: 'main', gfsUri: URI } }),
    [`GET /api/v1/me/gfs/proxy/${RID}`]: () => ok('file'),
  }
  const downloads: [string, (app: AppService) => Promise<unknown>][] = [
    ['whole', app => app.downloadGfsUri(URI)],
    ['bounded', app => app.downloadGfsUri(URI, 1024)],
    ['streamed', app => app.downloadGfsUriInto(URI, 1024, undefined, async () => undefined)],
  ]

  it.each(downloads)('reads the bytes, %s', async (_kind, download) => {
    const session = await signedIn({ routes })
    const resolve = session.rest.hold(isPath('/gfs/resolve'))
    const downloading = failure(download(session.app))
    await resolve.reached
    session.renew()
    resolve.release()

    expect(await downloading).toBeNull()
    await expectSessionAlive(session)
  })

  it('stops when another user signed in meanwhile', async () => {
    const session = await signedIn({ routes })
    const resolve = session.rest.hold(isPath('/gfs/resolve'))
    const downloading = failure(session.app.downloadGfsUri(URI))
    await resolve.reached
    await session.signInNextUser()
    resolve.release()

    expect(await downloading).toMatch(/^stale_auth_epoch:/)
    expect(session.requests().filter(isPath(`/proxy/${RID}`))).toEqual([])
  })
})

describe('an upload that outlives its token', () => {
  const PART_BYTES = 4
  const CONTENT = 'two parts'.slice(0, 8)
  const upload = (state: string) => ({
    uploadId: UPLOAD_ID,
    drive: 'main',
    operation: 'create',
    expectedBytes: CONTENT.length,
    partBytes: PART_BYTES,
    partCount: 2,
    state,
    contiguousBytes: 0,
    committedBytes: state === 'completed' ? CONTENT.length : 0,
    committedPartCount: 0,
    activePartCount: 0,
    expiresAt: '2030-01-01T00:00:00.000Z',
  })
  const uploads = '/api/v1/me/gfs/uploads'
  const resumable = {
    'GET /api/v1/me/gfs/capabilities': () =>
      ok({ upload: { resumableV2: { enabled: true, maxConcurrentPartsPerSession: 1 } } }),
    [`POST ${uploads}`]: () => ok({ ok: true, data: upload('uploading') }),
    [`PUT ${uploads}/${UPLOAD_ID}/parts/0`]: () => ok({}),
    [`PUT ${uploads}/${UPLOAD_ID}/parts/1`]: () => ok({}),
    [`POST ${uploads}/${UPLOAD_ID}/complete`]: () => ok({ ok: true, data: upload('completed') }),
  }

  async function sourceFile({ userDataDir }: SignedIn) {
    const filePath = path.join(userDataDir, 'source.txt')
    await fsp.writeFile(filePath, CONTENT)
    return filePath
  }

  it.each([
    ['a part', '/parts/0'],
    ['the last part', '/parts/1'],
  ])('finishes after a renewal during %s', async (_when, heldPath) => {
    const session = await signedIn({ routes: resumable })
    const epoch = session.internals.gfsAuthEpoch
    const held = session.rest.hold(isPath(heldPath))
    const uploading = session.app.createGfsFileFromPath(RID, 'a.txt', await sourceFile(session))
    await held.reached
    session.renew()
    held.release()

    expect(await uploading).toMatchObject({ state: 'completed' })
    expect(session.internals.gfsAuthEpoch).toBe(epoch)
    await expectSessionAlive(session)
  })

  it('finishes through the older writer after a renewal while the file is read', async () => {
    const session = await signedIn({
      routes: {
        'GET /api/v1/me/gfs/capabilities': () =>
          ok({ upload: { resumableV2: { enabled: false } } }),
        [`POST /api/v1/me/gfs/resources/${RID}/children`]: () =>
          ok({ ok: true, data: { resourceId: RID, rid: RID, version: 1, bytes: CONTENT.length } }),
      },
    })
    const filePath = await sourceFile(session)
    const open = fs.promises.open.bind(fs.promises)
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (args[0] === filePath) session.renew()
      return open(...args)
    })

    expect(await session.app.createGfsFileFromPath(RID, 'a.txt', filePath)).toMatchObject({
      state: 'completed',
    })
    await expectSessionAlive(session)
  })

  it('does not cancel a saved upload in the session of another user', async () => {
    const session = await signedIn({ routes: resumable })
    const held = session.rest.hold(isPath('/parts/0'))
    const uploading = failure(
      session.app.createGfsFileFromPath(RID, 'a.txt', await sourceFile(session))
    )
    await held.reached
    await vi.waitFor(async () =>
      expect(await session.app.listGfsUploadSessions('main')).toHaveLength(1)
    )
    // The upload is saved and suspended, and its owner is signed in again.
    const suspended = session.app.passwordLogin('user-a@example.test', 'synthetic-password')
    await vi.waitFor(() => expect(session.internals.gfsAuthEpoch).toBeGreaterThan(1))
    held.release()
    await suspended
    await uploading
    const read = session.internals.readDesktopGfsUploadState.bind(session.app)
    vi.spyOn(session.internals, 'readDesktopGfsUploadState').mockImplementationOnce(async () => {
      const state = await read()
      await session.signInNextUser()
      return state
    })

    expect(await failure(session.app.cancelGfsUpload(UPLOAD_ID, 'main'))).toMatch(
      /^stale_auth_epoch:/
    )
    expect(session.requests().filter(({ method }) => method === 'DELETE')).toEqual([])
  })
})

describe('an app request whose RPC token is refused after a renewal', () => {
  it('asks for another RPC token with the new session token', async () => {
    let refusals = 1
    const session = await signedIn({
      routes: {
        'POST /api/v1/rpc/token': () =>
          ok({
            token: 'synthetic-rpc-token',
            accessScope: 'user',
            teamId: null,
            scopes: [],
            hostRefs: [],
            expiresInSeconds: 300,
          }),
      },
      otherServices: {
        'GET /api/v1/sandbox-ui/apps': () =>
          refusals-- > 0 ? { status: 401, body: { error: 'Unauthorized' } } : ok({ apps: [] }),
      },
    })
    const apps = session.rest.hold(isPath('/sandbox-ui/apps'))
    const listing = failure(session.app.listSandboxUiApps())
    await apps.reached
    session.renew()
    apps.release()

    expect(await listing).toBeNull()
    await expectSessionAlive(session)
  })

  it('does not ask for it in the session of another user', async () => {
    const session = await signedIn({
      routes: { 'POST /api/v1/rpc/token': () => ok({ token: 'rpc', expiresInSeconds: 300 }) },
      otherServices: {
        'GET /api/v1/sandbox-ui/apps': () => ({ status: 401, body: { error: 'Unauthorized' } }),
      },
    })
    const apps = session.rest.hold(isPath('/sandbox-ui/apps'))
    const listing = failure(session.app.listSandboxUiApps())
    await apps.reached
    await session.signInNextUser()
    apps.release()

    expect(await listing).toMatch(/^stale_auth_epoch:/)
    expect(
      session
        .requests()
        .filter(isPath('/rpc/token'))
        .map(({ userId }) => userId)
    ).toEqual([USER_ID])
  })
})

describe('while a read of a team gets no answer', () => {
  const DAILY = '/api/v1/workflows/recipes/daily'

  async function withStalledRead() {
    const session = await signedIn({
      routes: {
        [`GET ${DAILY}`]: () => ok({}),
        'GET /api/v1/workflows': () => ok({ items: [], count: 0 }),
        'POST /api/v1/rpc/token': () =>
          ok({ token: 'synthetic-rpc-token', scopes: [], hostRefs: [], expiresInSeconds: 300 }),
      },
      otherServices: { 'GET /api/v1/sandbox-ui/apps': () => ok({ apps: [] }) },
    })
    session.internals.workflowTeamByKey.set('recipes/daily', HOME.id)
    const stalled = session.rest.hold(isPath('/daily'))
    const reading = session.app.readWorkflow('recipes', 'daily')
    await stalled.reached
    return { ...session, finish: () => (stalled.release(), reading) }
  }

  const settled = (operation: Promise<unknown>) =>
    Promise.race([
      operation.then(
        () => 'answered',
        () => 'answered'
      ),
      new Promise(resolve => setTimeout(() => resolve('waiting'), 500)),
    ])
  const app = { recipeNs: 'recipes', recipeName: 'notes' }

  it.each<[string, (service: AppService) => Promise<unknown>]>([
    ['lists the apps', service => service.listSandboxUiApps()],
    ['asks for the session of an app', service => service.mintSandboxUiSession('recipes', 'notes')],
    [
      'opens and closes an app',
      async service => {
        const opening = service.openSandboxUi(app as Parameters<AppService['openSandboxUi']>[0])
        await Promise.allSettled([opening, service.closeSandboxUi()])
      },
    ],
  ])('%s', async (_what, operation) => {
    const session = await withStalledRead()
    expect(await settled(operation(session.app))).toBe('answered')
    await session.finish()
  })

  it('lists the workflows when there is no team list', async () => {
    const session = await withStalledRead()
    const teams = session.rest.hold(isPath('/me/teams'))
    const listing = session.app.listWorkflows()
    await teams.reached
    teams.release({ status: 500 })
    expect(await settled(listing)).toBe('answered')
    await session.finish()
  })
})

describe('the notification stream after a renewal', () => {
  it('ends when another user signs in, who gets the events of a stream of their own', async () => {
    const session = await signedIn()
    const events = { first: [] as string[], next: [] as string[] }
    const open = (streamId: 'first' | 'next') =>
      session.app.startWorkflowNotificationStream(streamId, 1, event =>
        events[streamId].push(event.type)
      )
    open('first')
    await vi.waitFor(() => expect(events.first).toEqual(['open']))
    await session.signInNextUser()
    session.rest.endStreams(USER_ID)
    open('next')

    await vi.waitFor(() => expect(events.first.at(-1)).toBe('closed'), 5_000)
    expect(events.next).toEqual(['open'])
    expect(session.app.getWorkflowNotificationStreamStatus()).toMatchObject({ active: 1, open: 1 })
    const streams = session.requests().filter(isPath('/notifications/stream'))
    expect(streams.map(({ userId }) => userId)).toEqual([USER_ID, NEXT_USER_ID])
    session.app.stopWorkflowNotificationStream('next')
  })

  it('reconnects and goes on delivering', async () => {
    const session = await signedIn()
    const events: string[] = []
    session.app.startWorkflowNotificationStream(
      'stream',
      1,
      (event: WorkflowNotificationStreamEvent) => events.push(event.type)
    )
    await vi.waitFor(() => expect(events).toEqual(['open']))
    session.renew()
    session.rest.endStreams(USER_ID)

    await vi.waitFor(() => expect(events.filter(type => type === 'open')).toHaveLength(2), 5_000)
    session.app.stopWorkflowNotificationStream('stream')
    await expectSessionAlive(session)
  })
})

describe('a request repeated after the network failed', () => {
  const DAILY = '/api/v1/workflows/recipes/daily'
  const keys: (string | null)[] = []
  const routes = {
    [`GET ${DAILY}`]: () => ok({ name: 'daily' }),
    [`POST ${DAILY}/trigger`]: ({ headers }: { headers: Headers }) => {
      keys.push(headers.get('idempotency-key'))
      return ok({ runId: 'run-1' })
    },
  }

  it('is sent again with the new token', async () => {
    const session = await signedIn({ routes })
    const first = session.rest.hold(isPath('/daily'))
    const reading = session.app.readWorkflow('recipes', 'daily')
    await first.reached
    session.renew()
    first.release('network')

    expect(await reading).toEqual({ name: 'daily' })
    await expectSessionAlive(session)
  })

  it('does not end the session when it names the team the session is on', async () => {
    const session = await signedIn({ routes })
    session.internals.workflowTeamByKey.set('recipes/daily', HOME.id)
    const first = session.rest.hold(isPath('/daily'))
    const reading = failure(session.app.readWorkflow('recipes', 'daily'))
    await first.reached
    session.renew()
    first.release('network')
    await reading

    await expectSessionAlive(session)
  })

  it('is not sent in the session of another user', async () => {
    const session = await signedIn({ routes })
    const first = session.rest.hold(isPath('/daily'))
    const reading = failure(session.app.readWorkflow('recipes', 'daily'))
    await first.reached
    await session.signInNextUser()
    first.release('network')

    expect(await reading).toMatch(/^stale_auth_epoch:/)
    expect(session.requests().filter(isPath('/daily'))).toHaveLength(1)
  })

  it('is not sent to another environment, where the same user signed in', async () => {
    const session = await signedIn({ routes })
    const first = session.rest.hold(isPath('/daily'))
    const reading = failure(session.app.readWorkflow('recipes', 'daily'))
    await first.reached
    await session.app.logout()
    await session.app.selectRuntimeConfig(session.optionB.id)
    await session.app.passwordLogin('user-a@example.test', 'synthetic-password')
    first.release('network')

    expect(await reading).toMatch(/^stale_auth_epoch:/)
    expect(session.requests().filter(isPath('/daily'))).toHaveLength(1)
  })

  it('is not sent for another user when the first one was not known yet', async () => {
    const session = await signedIn({ routes })
    session.internals.me = null
    const first = session.rest.hold(isPath('/daily'))
    const reading = failure(session.app.readWorkflow('recipes', 'daily'))
    await first.reached
    await session.signInNextUser()
    first.release('network')

    expect(await reading).toMatch(/^stale_auth_epoch:/)
    expect(session.requests().filter(isPath('/daily'))).toHaveLength(1)
  })

  it('keeps the key of a run, and without a key the run is not asked for twice', async () => {
    const session = await signedIn({ routes })
    const lose = async (operation: () => Promise<unknown>) => {
      const first = session.rest.hold(isPath('/trigger'))
      const outcome = failure(operation())
      await first.reached
      first.release('network')
      return outcome
    }

    expect(
      await lose(() => session.app.triggerWorkflow('recipes', 'daily', {}, 'one-run'))
    ).toBeNull()
    expect(keys).toEqual(['one-run'])
    expect(session.requests().filter(isPath('/trigger'))).toHaveLength(2)
    expect(await lose(() => session.app.triggerWorkflow('recipes', 'daily'))).toBe('fetch failed')
    expect(session.requests().filter(isPath('/trigger'))).toHaveLength(3)
  })
})

describe('each kind of request that is repeated after the network failed', () => {
  const DAILY = '/api/v1/workflows/recipes/daily'
  const RUN = `${DAILY}/runs/run-1/artifacts`
  const routes = {
    [`GET ${DAILY}`]: () => ok({}),
    [`GET ${DAILY}/health`]: () => ok({}),
    [`GET ${DAILY}/runs`]: () => ok({}),
    [`GET ${RUN}`]: () => ok({}),
    [`POST ${DAILY}/trigger`]: () => ok({}),
  }
  const reads: [string, string, (app: AppService) => Promise<unknown>][] = [
    ['a workflow', DAILY, app => app.readWorkflow('recipes', 'daily')],
    ['its health', `${DAILY}/health`, app => app.getWorkflowHealth('recipes', 'daily')],
    ['its runs', `${DAILY}/runs`, app => app.listWorkflowRuns('recipes', 'daily')],
    ['the files of a run', RUN, app => app.listWorkflowRunArtifacts('recipes', 'daily', 'run-1')],
    ['the workflows of a team', '/api/v1/workflows', app => app.listWorkflows()],
  ]
  const run = (app: AppService) => app.triggerWorkflow('recipes', 'daily', {}, 'key')

  /** Runs `operation` and loses the first request to `target`; returns the teams that asked. */
  async function teamsAsking(
    session: SignedIn,
    target: string,
    operation: (app: AppService) => Promise<unknown>
  ) {
    const first = session.rest.hold(isPath(target))
    const outcome = operation(session.app)
    await first.reached
    first.release('network')
    await outcome
    return session
      .requests()
      .filter(isPath(target))
      .map(({ teamId }) => teamId)
  }

  it.each(reads)('reads %s', async (_what, target, read) => {
    const session = await signedIn({ routes })
    expect(await teamsAsking(session, target, read)).toEqual([HOME.id, HOME.id])
  })

  it('reads the workflows when there is no team list', async () => {
    const session = await signedIn({ routes, teams: [] })
    const teams = await teamsAsking(session, '/api/v1/workflows', app => app.listWorkflows())
    expect(teams).toEqual([HOME.id, HOME.id])
  })

  it.each([
    ['reads on the team of the session', HOME, reads[0]![2], DAILY],
    ['runs on the team of the session', HOME, run, `${DAILY}/trigger`],
    ['reads on a borrowed team', OTHER, reads[0]![2], DAILY],
    ['runs on a borrowed team', OTHER, run, `${DAILY}/trigger`],
  ])('%s', async (_what, team, operation, target) => {
    const session = await signedIn({ routes, teams: [HOME, OTHER] })
    session.internals.workflowTeamByKey.set('recipes/daily', team.id)
    expect(await teamsAsking(session, target, operation)).toEqual([team.id, team.id])
  })

  it('waits for a team that was borrowed meanwhile', async () => {
    const session = await signedIn({
      teams: [HOME, OTHER],
      routes: { ...routes, 'GET /api/v1/workflows/recipes/other': () => ok({}) },
    })
    session.internals.workflowTeamByKey.set('recipes/other', OTHER.id)
    const first = session.rest.hold(isPath('/daily'))
    const reading = session.app.readWorkflow('recipes', 'daily')
    await first.reached
    const inHop = session.rest.hold(isPath('/recipes/other'))
    const borrowing = session.app.readWorkflow('recipes', 'other')
    await inHop.reached
    first.release('network')
    // Longer than the pause before the second request.
    await new Promise(resolve => setTimeout(resolve, 350))
    inHop.release()
    await Promise.all([reading, borrowing])

    expect(
      session
        .requests()
        .filter(isPath('/daily'))
        .map(({ teamId }) => teamId)
    ).toEqual([HOME.id, HOME.id])
  })

  it('is not sent for the next user when it names the team of the session', async () => {
    const session = await signedIn({ routes })
    session.internals.workflowTeamByKey.set('recipes/daily', HOME.id)
    const first = session.rest.hold(isPath('/daily'))
    const reading = failure(session.app.readWorkflow('recipes', 'daily'))
    await first.reached
    await session.signInNextUser()
    first.release('network')

    expect(await reading).toMatch(/^stale_auth_epoch:/)
    expect(session.requests().filter(isPath('/daily'))).toHaveLength(1)
  })
})

describe('the environment and the user a token belongs to', () => {
  it('sends nothing while the environment changes and the old session is still there', async () => {
    const session = await signedIn()
    let finishWrite!: () => void
    const written = new Promise<void>(resolve => {
      finishWrite = resolve
    })
    const writeFile = fsp.writeFile.bind(fsp)
    let writing = false
    vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => {
      // The upload state is saved first, while the old environment is still the active one.
      if (!String(args[0]).includes('gfs-upload-sessions.json')) {
        writing = true
        await written
      }
      return writeFile(...args)
    })
    const selecting = session.app.selectRuntimeConfig(session.optionB.id)
    await vi.waitFor(() => expect(writing).toBe(true))
    const before = session.requests().length

    expect(await failure(session.app.listMyAgents())).toMatch(/^stale_auth_epoch:/)
    expect(session.requests().slice(before)).toEqual([])
    finishWrite()
    await selecting
  })

  it('goes on in another profile of the same backend', async () => {
    const session = await signedIn()
    await session.app.logout()
    await session.runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: 'http://127.0.0.1:8091',
      rpcProxyBaseUrl: 'http://127.0.0.1:8094',
      appName: 'Local copy',
    })
    await session.app.passwordLogin('user-a@example.test', 'synthetic-password')
    await session.app.selectRuntimeConfig('__localhost__')

    await expectSessionAlive(session)
  })

  it('does not start in the session of the next user a run that was waiting', async () => {
    const session = await signedIn()
    const login = session.rest.hold(isPath('/auth/password-login'))
    const signingIn = session.signInNextUser()
    await login.reached
    // The run waits for the auth owner behind the login that replaces the session.
    let suspended!: () => void
    const gate = new Promise<void>(resolve => {
      suspended = resolve
    })
    vi.spyOn(session.internals, 'suspendDesktopGfsUploadsForAuthBoundary').mockImplementationOnce(
      () => gate
    )
    login.release()
    await vi.waitFor(() =>
      expect(session.internals.suspendDesktopGfsUploadsForAuthBoundary).toHaveBeenCalled()
    )
    const run = failure(session.app.triggerWorkflow('recipes', 'daily', {}, 'key'))
    await new Promise(resolve => setTimeout(resolve, 5))
    suspended()
    await signingIn

    expect(await run).toMatch(/^stale_auth_epoch:/)
    expect(session.requests().filter(isPath('/trigger'))).toEqual([])
  })
})

describe('requests sent while their operation holds the session', () => {
  it('lists a borrowed team and decides an approval after a renewal, without waiting for it', async () => {
    const session = await signedIn({ homeTeam: null, teams: [OTHER] })
    session.renew()
    const inHop = session.rest.hold(
      request => isWorkflowsListing(request) && request.teamId === OTHER.id
    )
    const listing = session.app.listWorkflows()
    await inHop.reached
    const decision = session.app.decideWorkflowApproval(APPROVAL, 'approve')
    inHop.release()

    await expect(listing).resolves.toMatchObject({ items: [] })
    await expect(decision).resolves.toEqual({ ok: true })
    expect(session.requests().filter(isTeamSwitch)).toHaveLength(1)
    expect(session.requests().filter(isApprovalDecision)).toHaveLength(1)
    await expectSessionAlive(session)
  })
})

describe('a boundary that suspends uploads while the token is renewed', () => {
  function renewWhileSuspending(session: SignedIn, outcome: () => void = () => undefined) {
    const suspend = session.internals.suspendDesktopGfsUploadsForAuthBoundary.bind(session.app)
    vi.spyOn(session.internals, 'suspendDesktopGfsUploadsForAuthBoundary').mockImplementationOnce(
      async (...args) => {
        await suspend(...args)
        session.renew()
        outcome()
      }
    )
  }

  it('signs the next user in', async () => {
    const session = await signedIn()
    renewWhileSuspending(session)

    expect(await session.signInNextUser()).toMatchObject({ authenticated: true })
    expect(session.app.getCachedUserId()).toBe(NEXT_USER_ID)
  })

  it('gives the uploads back to the session when the sign-in fails', async () => {
    const session = await signedIn()
    renewWhileSuspending(session, () => {
      throw new Error('disk full')
    })

    expect(await failure(session.signInNextUser())).toBe('disk full')
    await expect(session.app.listGfsUploadSessions('main')).resolves.toEqual([])
  })

  it('gives the uploads back to the session when the environment does not change', async () => {
    const session = await signedIn()
    renewWhileSuspending(session)

    expect(await failure(session.app.selectRuntimeConfig('missing'))).toBe(
      'runtime configuration not found'
    )
    await expect(session.app.listGfsUploadSessions('main')).resolves.toEqual([])
  })
})
