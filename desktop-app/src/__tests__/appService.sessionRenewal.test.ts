/**
 * AppService with a session that expires and is renewed. The core that renews it has its own tests;
 * these are about what the app does with it: which requests wait, which do not, what each caller is
 * told, and that nothing waits for a renewal while it holds the queue the renewal needs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  type AppSession,
  type AppSessionOptions,
  LOGOUT,
  ME,
  OTHER_TEAM,
  RENEW,
  RENEWAL_AT_MS,
  TEAM,
  TOKEN_LIFE_MS,
  createAppSession,
  outcomeOf,
  settledOutcome,
} from '../../testSupport/session/appServiceSession.js'
import { sessionUuid, testSessionToken } from '../../testSupport/sessionTokens.js'
import type { AppService } from '../appService.js'
import type { EditorWorkspaceFence } from '../gfs/editorAuthority.js'
import { SESSION_UNCONFIRMED_TEXT } from '../sessionUnconfirmed.js'

const UNCONFIRMED = `session_unconfirmed: ${SESSION_UNCONFIRMED_TEXT}`
const SIGNED_OUT = { sessionGeneration: expect.any(Number), savedTokenLeft: false }
const HOUR = 60 * 60_000
const RID = 'b'.repeat(32)
const RESOURCE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const EDITOR_RID = RESOURCE_ID.replace(/-/g, '')
const FILES = 'GET /api/v1/me/gfs/resources'
const APPROVAL = 'aaaaaaaa-0000-4000-8000-000000000001'
const DAILY = '/api/v1/workflows/recipes/daily'

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
})

const catalogRoutes: AppSessionOptions['routes'] = {
  'GET /api/v1/me/contexts': () => ({ status: 200, body: { contextIds: [] } }),
  'GET /api/v1/me/agents': () => ({ status: 200, body: { agentNames: ['agent-a'] } }),
}

const RPC_TOKEN = 'POST /api/v1/rpc/token'
const cacheRoutes: AppSessionOptions['routes'] = {
  'GET /api/v1/me/teams/directory': () => ({
    status: 200,
    body: { currentTeamId: '', items: [] },
  }),
  [RPC_TOKEN]: body => ({
    status: 200,
    body: {
      token: 'rpc',
      accessScope: 'user',
      teamId: null,
      hostRefs: [],
      ...(body as { scopes: string[]; hostRefs: string[] }),
      expiresInSeconds: 300,
    },
  }),
}
/** What every call to an agent does first. */
const issueRpcToken = ({ internals }: AppSession) =>
  internals.issueRpcTokenForHostRefs(['host:activity:read'], ['agent-a'])

async function signedIn(options?: AppSessionOptions): Promise<AppSession> {
  const session = await createAppSession(options)
  await session.signIn()
  return session
}

const listFiles = (app: AppService) => app.listAccessibleGfsResources('main')
const readDaily = (app: AppService) => app.readWorkflow('recipes', 'daily')

/** The app still works: something that needs the commit queue gets its turn. */
async function expectNotBlocked(session: AppSession) {
  expect(
    await settledOutcome(
      session,
      session.internals.withNativeAuthEnvironmentCommit(async () => 'free')
    )
  ).toBe('free')
}

describe('a renewal nobody asked for', () => {
  it('changes the token and nothing else', async () => {
    const session = await signedIn({ routes: { ...catalogRoutes, ...cacheRoutes } })
    const { app, internals, server } = session
    const published = await app.getAccessCatalog()
    const directory = await app.getInitialTeamsDirectory()
    const agents = session.hold('GET /api/v1/me/agents')
    const catalog = app.getAccessCatalog()
    await agents.reached
    await issueRpcToken(session)
    const before = {
      generation: app.getSessionGeneration(),
      gfsAuthEpoch: internals.gfsAuthEpoch,
      dispatchBlocked: internals.gfsDispatchBlocked,
      appEpoch: internals.sandboxUiSessionEpoch,
      watch: app.gfsWatch.inspect().epoch,
      rpc: app.getTokenMetadata(),
    }
    const old = internals.sessionToken!
    session.tokenStore.setSessionToken.mockClear()
    await session.advance(RENEWAL_AT_MS)
    expect(internals.accessCatalog).toBe(published)
    expect(internals.teamDirectoryCache).toBe(directory)
    await issueRpcToken(session)
    expect(session.count(RPC_TOKEN)).toBe(1)
    agents.release()

    // A listing that the renewal crossed is still published.
    expect((await catalog).agentNames).toEqual(['agent-a'])
    expect(session.renewals()).toBe(1)
    expect(internals.sessionToken).not.toBe(old)
    expect(session.tokenStore.setSessionToken.mock.calls).toEqual([
      [internals.sessionToken, session.runtimeConfig.getActiveEnvKey()],
    ])
    expect({
      generation: app.getSessionGeneration(),
      gfsAuthEpoch: internals.gfsAuthEpoch,
      dispatchBlocked: internals.gfsDispatchBlocked,
      appEpoch: internals.sandboxUiSessionEpoch,
      watch: app.gfsWatch.inspect().epoch,
      rpc: app.getTokenMetadata(),
    }).toEqual(before)
    expect(session.sessionEnded).not.toHaveBeenCalled()
    expect(session.renewalStates).toEqual([])

    await session.advance(HOUR / 2)
    await listFiles(app)
    expect(session.requests().at(-1)!.token).toBe(internals.sessionToken)
    expect(server.reuses).toEqual([])
  })

  it('waits for a large body that is still being sent', async () => {
    const session = await signedIn()
    const { app } = session
    const large = 'A'.repeat(300 * 1024)
    const uploads: [string, () => Promise<unknown>][] = [
      [`POST /api/v1/me/gfs/resources/${RID}/children`, () => app.createGfsFile(RID, 'a', large)],
      [
        `PUT /api/v1/me/gfs/resources/${RID}/content`,
        () => app.replaceGfsFile(RID, large, 'main', 1),
      ],
    ]
    for (const [index, [route, upload]] of uploads.entries()) {
      const body = session.hold(route)
      const uploading = upload()
      await body.reached
      await session.advance(RENEWAL_AT_MS + 60_000)
      expect(session.renewals(), route).toBe(index)
      body.release()
      await outcomeOf(uploading)
      await session.settle()
      expect(session.renewals(), route).toBe(index + 1)
      await session.advance(60_000)
    }
    expect(session.server.reuses).toEqual([])
  })
})

describe('with a token that expired while the machine slept', () => {
  const flows: [string, (session: AppSession) => Promise<unknown>][] = [
    ['lists the files', ({ app }) => listFiles(app)],
    [
      'asks which account it is',
      ({ app, internals }) => {
        internals.me = null
        return app.listAccessibleMcpServers([])
      },
    ],
    [
      'reads a workflow of a team',
      ({ app, internals }) => {
        internals.workflowTeamByKey.set('recipes/daily', TEAM.id)
        return readDaily(app)
      },
    ],
    [
      'starts a workflow of a team',
      ({ app, internals }) => {
        internals.workflowTeamByKey.set('recipes/daily', TEAM.id)
        return app.triggerWorkflow('recipes', 'daily')
      },
    ],
    ['starts a workflow', ({ app }) => app.triggerWorkflow('recipes', 'daily')],
    ['switches team', ({ app }) => app.switchTeam(TEAM.id)],
    ['decides an approval', ({ app }) => app.decideWorkflowApproval(APPROVAL, 'approve')],
    [
      'builds the catalog when it does not know the account',
      ({ app, internals }) => {
        internals.me = null
        return app.getAccessCatalog()
      },
    ],
    ['lists the workflows of every team', ({ app }) => app.listWorkflows()],
  ]

  it.each(flows)('%s after one renewal', async (_what, flow) => {
    const session = await signedIn({
      routes: {
        ...catalogRoutes,
        'GET /api/v1/me/teams': () => ({
          status: 200,
          body: { currentTeamId: '', items: [TEAM, OTHER_TEAM] },
        }),
      },
    })
    session.clock.sleep(2 * HOUR)
    const sent = session.requests().length

    const outcome = await settledOutcome(session, flow(session))
    expect(outcome).not.toBe('blocked')
    expect(typeof outcome, String(outcome)).toBe('object')
    // Nothing presented the expired token but the renewal itself.
    expect(session.requests()[sent]!.route).toBe(RENEW)
    expect(session.requests().filter(({ status }) => status === 401)).toEqual([])
    expect(session.renewals()).toBe(1)
    await expectNotBlocked(session)
  })

  it('renews once for the wake-up and everything that starts with it', async () => {
    const session = await signedIn()
    session.clock.sleep(2 * HOUR)
    session.app.onWake()
    const listings = await Promise.all([1, 2, 3].map(() => outcomeOf(listFiles(session.app))))

    expect(listings.every(listing => typeof listing === 'object')).toBe(true)
    expect(session.renewals()).toBe(1)
    expect(session.sessionEnded).not.toHaveBeenCalled()
  })
})

describe('a refused token', () => {
  const teamsRoute = {
    'GET /api/v1/me/teams': () => ({
      status: 200,
      body: { currentTeamId: '', items: [TEAM, OTHER_TEAM] },
    }),
  }

  it.each<[string, string, (app: AppService) => Promise<unknown>]>([
    ['a listing of files', FILES, listFiles],
    ['a file', `GET /api/v1/me/gfs/resolve`, app => app.resolveGfsUri(`gfs://main/${RID}`)],
    [
      'an approval',
      `POST /api/v1/workflow-approvals/${APPROVAL}/decide`,
      app => app.decideWorkflowApproval(APPROVAL, 'approve'),
    ],
    ['the chats', 'GET /api/v1/me/sessions', app => app.listCatalogSessions({} as never)],
    ['an RPC token', 'POST /api/v1/rpc/token', app => app.listSandboxUiApps()],
    [
      'the start of a workflow',
      `POST ${DAILY}/trigger`,
      app => app.triggerWorkflow('recipes', 'daily'),
    ],
  ])('does not end a live session: %s', async (_what, route, operation) => {
    const session = await signedIn()
    session.server.faults.refusingRoutes = new Set([route])

    expect(await settledOutcome(session, operation(session.app))).toBe(UNCONFIRMED)
    await session.settle()
    expect(session.count(route)).toBe(1)
    expect(session.renewals()).toBe(1)
    expect(session.count(ME)).toBeLessThanOrEqual(2)
    expect(session.sessionEnded).not.toHaveBeenCalled()
    await expectNotBlocked(session)
  })

  it('ends a session that ended somewhere else, once, and is then a refusal', async () => {
    const session = await signedIn()
    session.server.endElsewhere(session.sid())

    const outcomes = await Promise.all([
      outcomeOf(listFiles(session.app)),
      outcomeOf(session.app.getNotificationPreferences()),
    ])
    expect(outcomes).toEqual([expect.stringMatching(/401/), expect.stringMatching(/^401/)])
    expect(session.renewals()).toBe(1)
    expect(session.sessionEnded).toHaveBeenCalledTimes(1)
    expect(session.internals.sessionToken).toBeNull()
    expect(session.tokenStore.clearSessionToken).toHaveBeenCalledTimes(1)
  })

  it.each<[string, (app: AppService) => Promise<unknown>]>([
    ['deciding an approval', app => app.decideWorkflowApproval(APPROVAL, 'approve')],
    ['starting a workflow', app => app.triggerWorkflow('recipes', 'daily')],
    ['building the catalog', app => app.getAccessCatalog()],
  ])('ends it behind the request that holds the queue: %s', async (_what, operation) => {
    const session = await signedIn()
    session.server.endElsewhere(session.sid())

    expect(await settledOutcome(session, operation(session.app))).toBe(UNCONFIRMED)
    await vi.waitFor(() => expect(session.sessionEnded).toHaveBeenCalledTimes(1))
    await expectNotBlocked(session)
  })

  it('does not end the session when the lookup of a team hop is refused', async () => {
    const session = await signedIn()
    session.internals.workflowTeamByKey.set('recipes/daily', TEAM.id)
    const lookup = session.hold(ME)
    const reading = outcomeOf(readDaily(session.app))
    await lookup.reached
    lookup.release()
    await reading
    // This lookup leaves with a live token that expires on the server before it arrives there.
    session.server.faults.policyOff = 'acceptance'
    session.setOffline(false)
    const renew = session.hold(RENEW)
    const refused = outcomeOf(readDaily(session.app))
    await renew.reached
    session.server.faults.policyOff = null
    renew.release('network')
    await session.advance(10_000)

    expect(await refused).toBe(UNCONFIRMED)
    expect(session.sessionEnded).not.toHaveBeenCalled()
    expect(session.internals.sessionToken).not.toBeNull()
  })

  it('finishes a team hop that a refusal elsewhere crossed', async () => {
    const session = await signedIn()
    session.internals.workflowTeamByKey.set('recipes/daily', TEAM.id)
    session.server.faults.refusingRoutes = new Set([FILES])
    const exchange = session.hold('POST /api/v1/me/switch-team')
    const reading = readDaily(session.app)
    await exchange.reached
    // Its renewal waits for the queue that the hop holds until it has sent everything.
    const listing = outcomeOf(listFiles(session.app))
    await session.settle()
    exchange.release()

    expect(await settledOutcome(session, reading)).toBeTypeOf('object')
    expect(await settledOutcome(session, listing)).toBe(UNCONFIRMED)
    await expectNotBlocked(session)
  })

  it.each([403, 410])('takes a %i of the lookup of a team hop for a refusal too', async status => {
    const session = await signedIn()
    session.internals.workflowTeamByKey.set('recipes/daily', TEAM.id)
    session.overrides.set(ME, { status })
    session.overrides.set(RENEW, { status: 426 })
    expect(await settledOutcome(session, readDaily(session.app))).toMatch(`${status}`)
    expect(session.renewals()).toBe(1)
    expect(session.sessionEnded).not.toHaveBeenCalled()

    const ended = await signedIn()
    ended.internals.workflowTeamByKey.set('recipes/daily', TEAM.id)
    ended.overrides.set(ME, { status })
    ended.overrides.set(RENEW, { status: 401 })
    expect(await outcomeOf(readDaily(ended.app))).toMatch(`${status}`)
    expect(ended.sessionEnded).toHaveBeenCalledTimes(1)
  })

  it.each<[string, (app: AppService) => Promise<unknown>]>([
    ['whole', app => app.downloadGfsUri(`gfs://main/${RID}`)],
    [
      'streamed',
      app => app.downloadGfsUriInto(`gfs://main/${RID}`, 1024, undefined, async () => undefined),
    ],
  ])('is told as such for the bytes of a file too: %s', async (_how, download) => {
    const bytes = `GET /api/v1/me/gfs/proxy/${RID}`
    const session = await signedIn({
      routes: {
        'GET /api/v1/me/gfs/resolve': () => ({
          status: 200,
          body: { ok: true, data: { rid: RID, resourceId: RID, drive: 'main' } },
        }),
      },
    })
    session.server.faults.refusingRoutes = new Set([bytes])
    expect(await settledOutcome(session, download(session.app))).toBe(UNCONFIRMED)
    expect(session.count(bytes)).toBe(1)
  })

  it('belongs to the user of the token, however `/me` writes the id', async () => {
    const session = await signedIn()
    session.internals.me = {
      ...session.internals.me!,
      id: session.internals.me!.id.toUpperCase(),
    }
    expect(await outcomeOf(listFiles(session.app))).toBeTypeOf('object')
    expect(await outcomeOf(session.app.decideWorkflowApproval(APPROVAL, 'approve'))).toBeTypeOf(
      'object'
    )
  })

  it.each([
    ['the first call', 'GET /api/v1/me/teams'],
    ['the call of a team', 'GET /api/v1/workflows'],
  ])('rejects the whole list of workflows: %s', async (_what, route) => {
    const session = await signedIn({ routes: teamsRoute })
    session.server.faults.refusingRoutes = new Set([route])
    expect(await settledOutcome(session, session.app.listWorkflows())).toBe(UNCONFIRMED)
  })

  it('costs one renewal however often the caller insists', async () => {
    const session = await signedIn()
    session.server.faults.refusingRoutes = new Set([FILES])
    for (let second = 0; second < 8; second += 1) {
      expect(await outcomeOf(listFiles(session.app))).toBe(UNCONFIRMED)
      await session.advance(1_000)
    }
    expect(session.renewals()).toBe(1)
    expect(session.count(ME)).toBeLessThanOrEqual(2)
  })
})

describe('the notification stream', () => {
  const STREAM = 'GET /api/v1/notifications/stream'

  it('reports a refusal without ending, and ends with the session', async () => {
    const session = await signedIn()
    session.server.faults.refusingRoutes = new Set([STREAM])
    const events: { type: string; message?: string }[] = []
    session.app.startWorkflowNotificationStream('stream', 1, event => events.push(event as never))
    await vi.waitFor(() => expect(events).toEqual([{ type: 'error', message: UNCONFIRMED }]))
    expect(session.renewals()).toBe(1)
    expect(session.app.getWorkflowNotificationStreamStatus().active).toBe(1)

    await session.advance(31_000)
    session.server.endElsewhere(session.sid())
    await vi.waitFor(() => expect(session.sessionEnded).toHaveBeenCalledTimes(1), 5_000)
    expect(session.app.getWorkflowNotificationStreamStatus().active).toBe(0)
  })
})

describe('the session changes while a request waits for its token', () => {
  /** `change` takes its turn in the commit queue before the renewal that the request waits for. */
  async function changedWhileWaiting(change: (session: AppSession) => Promise<unknown>) {
    const session = await signedIn()
    session.clock.sleep(2 * HOUR)
    const commits = session.holdCommits()
    const from = session.requests().length
    const changing = change(session)
    await session.settle()
    const listing = outcomeOf(listFiles(session.app))
    commits.release()
    const outcome = await listing
    await changing
    return { session, outcome, sent: session.requests().slice(from) }
  }

  it('is not sent after a logout', async () => {
    const { outcome, sent } = await changedWhileWaiting(({ app }) => app.logout())
    expect(outcome).toBe('Not authenticated')
    expect(sent).toMatchObject([{ route: LOGOUT }])
  })

  it.each(['user-b', 'user-a'])('is not sent in the new session of %s', async userName => {
    const session = await signedIn()
    const login = session.hold('POST /api/v1/auth/password-login')
    const signingIn = session.signIn(userName)
    await login.reached
    session.clock.sleep(2 * HOUR)
    const commits = session.holdCommits()
    login.release()
    await session.settle()
    const from = session.requests().length
    const listing = outcomeOf(listFiles(session.app))
    commits.release()

    expect(await listing).toMatch(/^stale_auth_epoch:/)
    await signingIn
    expect(session.count(FILES, from)).toBe(0)
    expect(session.app.getCachedUserId()).toBe(sessionUuid(userName))
  })

  it('is not sent to the environment that replaces the one of the session', async () => {
    const session = await signedIn()
    const from = session.requests().length
    let finishClearing!: () => void
    session.tokenStore.clearSessionToken.mockImplementationOnce(
      () => new Promise(resolve => (finishClearing = () => resolve({ tokenLeft: false })))
    )
    const commits = session.holdCommits()
    const changing = session.app.selectRuntimeConfig(session.optionB.id)
    session.clock.sleep(2 * HOUR)
    const listing = outcomeOf(listFiles(session.app))
    commits.release()
    await vi.waitFor(() => expect(finishClearing).toBeTypeOf('function'))
    finishClearing()
    await changing

    expect(await listing).toMatch(/^(Not authenticated|stale_auth_epoch:)/)
    expect(session.requests().slice(from)).toEqual([])
  })

  it('does not move a file for a gesture of an earlier generation', async () => {
    const session = await signedIn()
    session.clock.sleep(2 * HOUR)
    const generation = session.app.getSessionGeneration()
    const commits = session.holdCommits()
    // The same environment again: the session goes on, and what was asked before it does not.
    const selecting = session.app.selectRuntimeConfig(session.optionA.id)
    const moving = outcomeOf(session.app.moveGfsResource(RID, RID, generation, 'main', 1))
    commits.release()

    expect(await moving).toBe('stale_session_generation')
    await selecting
    expect(session.requests().filter(({ route }) => route.startsWith('PATCH'))).toEqual([])
  })
})

describe('a request that the window gives up on', () => {
  it.each<[string, (app: AppService, signal: AbortSignal) => Promise<unknown>]>([
    ['a file', (app, signal) => app.downloadGfsUri(`gfs://main/${RID}`, 1024, signal)],
    [
      'a file of a zip',
      (app, signal) =>
        app.downloadGfsUriInto(`gfs://main/${RID}`, 1024, signal, async () => undefined),
    ],
    ['a folder', (app, signal) => app.listGfsChildren(RID, 'main', undefined, signal)],
  ])('stops waiting for its token: %s', async (_what, read) => {
    const session = await signedIn()
    session.clock.sleep(2 * HOUR)
    const commits = session.holdCommits()
    const controller = new AbortController()
    const reading = read(session.app, controller.signal)
    controller.abort(new Error('closed'))
    expect(await settledOutcome(session, reading)).toBe('closed')
    commits.release()
  })
})

describe('an upload that the end of the session suspends', () => {
  const UPLOAD_ID = 'cccccccc-0000-4000-8000-000000000001'
  const CAPABILITIES = 'GET /api/v1/me/gfs/capabilities'
  const PART = `PUT /api/v1/me/gfs/uploads/${UPLOAD_ID}/parts/0`
  const upload = (state: string, bytes = 4) => ({
    ok: true,
    data: {
      uploadId: UPLOAD_ID,
      drive: 'main',
      operation: 'create',
      expectedBytes: bytes,
      partBytes: bytes,
      partCount: 1,
      state,
      contiguousBytes: 0,
      committedBytes: state === 'completed' ? bytes : 0,
      committedPartCount: 0,
      activePartCount: 0,
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
  })
  const resumable = (enabled: boolean, bytes = 4): AppSessionOptions['routes'] => ({
    [CAPABILITIES]: () => ({
      status: 200,
      body: { upload: { resumableV2: { enabled, maxConcurrentPartsPerSession: 1 } } },
    }),
    'POST /api/v1/me/gfs/uploads': () => ({ status: 200, body: upload('uploading', bytes) }),
    [`HEAD /api/v1/me/gfs/uploads/${UPLOAD_ID}`]: () => ({ status: 200 }),
    [`GET /api/v1/me/gfs/uploads/${UPLOAD_ID}/status`]: () => ({
      status: 200,
      body: {
        ok: true,
        data: { session: upload('uploading').data, parts: [], nextCursor: null },
      },
    }),
    [`POST /api/v1/me/gfs/uploads/${UPLOAD_ID}/complete`]: () => ({
      status: 200,
      body: upload('completed', bytes),
    }),
  })
  const LEGACY = `POST /api/v1/me/gfs/resources/${RID}/children`
  const LEGACY_REPLACE = `PUT /api/v1/me/gfs/resources/${RID}/content`

  async function uploading(enabled: boolean, heldRoute: string) {
    const session = await signedIn({ routes: resumable(enabled) })
    const filePath = path.join(session.userDataDir, 'source.txt')
    await fsp.writeFile(filePath, 'part')
    const held = session.hold(heldRoute)
    const running = outcomeOf(session.app.createGfsFileFromPath(RID, 'a.txt', filePath))
    await held.reached
    return { ...session, held, running }
  }

  it.each([
    ['a resumable one', true, PART],
    ['an older one', false, LEGACY],
  ])('does not block a session that ended elsewhere: %s', async (_kind, enabled, route) => {
    const session = await uploading(enabled, route)
    session.server.endElsewhere(session.sid())
    // Its request was accepted; another one learns that the session is over and ends it.
    expect(await outcomeOf(listFiles(session.app))).toMatch(/401/)
    expect(session.sessionEnded).toHaveBeenCalledTimes(1)
    await session.running
    await expectNotBlocked(session)
  })

  it.each([
    ['a resumable one', true, CAPABILITIES],
    ['an older one', false, LEGACY],
  ])('leaves while it asks whether its own refusal ends it: %s', async (_kind, enabled, route) => {
    const session = await signedIn({ routes: resumable(enabled) })
    const filePath = path.join(session.userDataDir, 'source.txt')
    await fsp.writeFile(filePath, 'part')
    session.server.faults.refusingRoutes = new Set([route])
    const me = session.hold(ME)
    const running = outcomeOf(session.app.createGfsFileFromPath(RID, 'a.txt', filePath))
    await me.reached

    expect(await settledOutcome(session, session.app.logout())).toEqual(SIGNED_OUT)
    expect(await settledOutcome(session, running)).not.toBe('blocked')
    me.release()
  })

  it.each([
    ['a resumable one', true, 'POST /api/v1/me/gfs/uploads'],
    ['an older one', false, CAPABILITIES],
  ])('leaves while it waits for a token: %s', async (_kind, enabled, route) => {
    const session = await uploading(enabled, route)
    session.clock.sleep(2 * HOUR)
    const from = session.requests().length
    const commits = session.holdCommits()
    const leaving = session.app.logout()
    session.held.release()
    await session.settle()
    commits.release()

    expect(await settledOutcome(session, leaving)).toEqual(SIGNED_OUT)
    expect(await settledOutcome(session, session.running)).not.toBe('blocked')
    expect(session.requests().slice(from)).toMatchObject([{ route: LOGOUT }])
  })

  it('keeps the token until a large part arrives', async () => {
    const session = await signedIn({ routes: resumable(true, 300 * 1024) })
    const filePath = path.join(session.userDataDir, 'source.txt')
    await fsp.writeFile(filePath, Buffer.alloc(300 * 1024))
    const part = session.hold(PART)
    const running = outcomeOf(session.app.createGfsFileFromPath(RID, 'a.txt', filePath))
    await part.reached
    await session.advance(RENEWAL_AT_MS + 60_000)
    expect(session.renewals()).toBe(0)
    part.release()
    expect(await running).toMatchObject({ state: 'completed' })
    await vi.waitFor(() => expect(session.renewals()).toBe(1))
    expect(session.server.reuses).toEqual([])
  })

  it('says that the session was not confirmed when it is refused before it starts', async () => {
    const session = await signedIn({ routes: resumable(true) })
    const filePath = path.join(session.userDataDir, 'source.txt')
    await fsp.writeFile(filePath, 'part')
    session.server.faults.refusingRoutes = new Set([CAPABILITIES])
    expect(await outcomeOf(session.app.createGfsFileFromPath(RID, 'a.txt', filePath))).toBe(
      UNCONFIRMED
    )
  })

  it.each<[string, string, (app: AppService, filePath: string) => Promise<unknown>]>([
    ['a new file', LEGACY, (app, file) => app.startGfsFileUpload(RID, 'a.txt', file, 'main')],
    ['a file from disk', LEGACY, (app, file) => app.createGfsFileFromPath(RID, 'a.txt', file)],
    ['a replacement', LEGACY_REPLACE, (app, file) => app.startGfsFileReplace(RID, file, 'main', 1)],
    [
      'a replacement from disk',
      LEGACY_REPLACE,
      (app, file) => app.replaceGfsFileFromPath(RID, file, 'main', 1),
    ],
  ])('keeps the token until a large file reaches an older writer: %s', async (_w, route, send) => {
    const session = await signedIn({ routes: resumable(false) })
    const filePath = path.join(session.userDataDir, 'source.txt')
    await fsp.writeFile(filePath, Buffer.alloc(300 * 1024))
    const body = session.hold(route)
    const running = outcomeOf(send(session.app, filePath))
    await body.reached
    await session.advance(RENEWAL_AT_MS + 60_000)
    expect(session.renewals()).toBe(0)
    body.release()
    await running
    await vi.waitFor(() => expect(session.renewals()).toBe(1))
    expect(session.server.reuses).toEqual([])
  })

  it('can be resumed after its token was refused', async () => {
    const session = await uploading(true, 'POST /api/v1/me/gfs/uploads')
    session.server.faults.refusingRoutes = new Set([PART])
    session.held.release()

    expect(await session.running).toBe(UNCONFIRMED)
    expect(session.count(PART)).toBe(1)
    expect(session.renewals()).toBe(1)
    await vi.waitFor(async () =>
      expect(await session.app.listGfsUploadSessions('main')).toHaveLength(1)
    )
    expect(session.sessionEnded).not.toHaveBeenCalled()
    session.server.faults.refusingRoutes = new Set()
    await session.app.resumeGfsUpload(UPLOAD_ID, 'main')
    await vi.waitFor(() => expect(session.count(PART)).toBe(2))
    await vi.waitFor(async () =>
      expect(await session.app.listGfsUploadSessions('main')).toEqual([])
    )
  })
})

describe('a finished upload whose last request is refused', () => {
  it('is not looked up as if its answer had been lost', async () => {
    const uploadId = 'dddddddd-0000-4000-8000-000000000001'
    const base = `/api/v1/me/gfs/uploads/${uploadId}`
    const created = {
      uploadId,
      drive: 'main',
      operation: 'create',
      expectedBytes: 0,
      partBytes: 4,
      partCount: 0,
      state: 'uploading',
      contiguousBytes: 0,
      committedBytes: 0,
      committedPartCount: 0,
      activePartCount: 0,
      expiresAt: '2030-01-01T00:00:00.000Z',
    }
    const session = await signedIn({
      routes: {
        'GET /api/v1/me/gfs/capabilities': () => ({
          status: 200,
          body: { upload: { resumableV2: { enabled: true, maxConcurrentPartsPerSession: 1 } } },
        }),
        'POST /api/v1/me/gfs/uploads': () => ({ status: 200, body: { ok: true, data: created } }),
      },
    })
    const filePath = path.join(session.userDataDir, 'empty.txt')
    await fsp.writeFile(filePath, '')
    session.server.faults.refusingRoutes = new Set([`POST ${base}/complete`])

    expect(await outcomeOf(session.app.createGfsFileFromPath(RID, 'a.txt', filePath))).toBe(
      UNCONFIRMED
    )
    expect(session.count(`POST ${base}/complete`)).toBe(1)
    expect(session.count(`HEAD ${base}`)).toBe(0)

    // Its cancellation waits for a token while another change suspends the uploads of the session.
    session.clock.sleep(2 * HOUR)
    const commits = session.holdCommits()
    const changing = outcomeOf(
      session.internals.withNativeAuthEnvironmentCommit(() =>
        session.internals.applyRuntimeEnvironmentChange(async () => {
          throw new Error('not saved')
        })
      )
    )
    const reads = vi.spyOn(session.internals, 'readDesktopGfsUploadState')
    const canceling = outcomeOf(session.app.cancelGfsUpload(uploadId, 'main'))
    await vi.waitFor(() => expect(reads.mock.results).toHaveLength(1))
    await reads.mock.results[0]!.value
    await session.settle()
    commits.release()
    expect(await changing).toBe('not saved')
    expect(await canceling).toMatch(/^stale_auth_epoch:/)
    expect(session.count(`DELETE ${base}`)).toBe(0)
  })
})

describe('quitting while a renewed token is being saved', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  afterEach(() => Object.defineProperty(process, 'platform', platform))

  it('waits for the keychain', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
    const session = await signedIn()
    let finishSaving!: () => void
    const saved: string[] = []
    vi.doMock('keytar', () => {
      const keytar = {
        getPassword: async () => null,
        deletePassword: async () => true,
        setPassword: (_service: string, _account: string, token: string) =>
          new Promise<void>(resolve => {
            finishSaving = () => {
              saved.push(token)
              resolve()
            }
          }),
      }
      return { ...keytar, default: keytar }
    })
    const { TokenStore, closeTokenStoreAdmission, waitForTokenStoreOperations } =
      await import('../tokenStore.js')
    session.service.tokenStore = new TokenStore() as never
    await session.advance(RENEWAL_AT_MS)
    await vi.waitFor(() => expect(finishSaving).toBeTypeOf('function'))

    expect(closeTokenStoreAdmission()).toBe(true)
    let drained = false
    const draining = waitForTokenStoreOperations().then(() => (drained = true))
    await session.settle()
    expect(drained).toBe(false)
    finishSaving()
    await draining
    expect(saved).toEqual([session.internals.sessionToken])
    vi.doUnmock('keytar')
  })
})

describe('the state that the window shows', () => {
  const shown = async (session: AppSession) => (await session.app.getSessionState()).sessionRenewal

  it('says that the session is not renewed, stops the requests and recovers by itself', async () => {
    const session = await signedIn()
    const generation = session.app.getSessionGeneration()
    session.setOffline(true)
    await session.advance(TOKEN_LIFE_MS + 60_000)

    expect(session.renewalStates).toEqual(['unrenewed'])
    expect(await session.app.getSessionState()).toMatchObject({
      authenticated: true,
      sessionRenewal: 'unrenewed',
    })
    // The first one asks for a renewal, which nobody answers. The rest are told at once.
    const first = outcomeOf(listFiles(session.app))
    await session.advance(3_000)
    expect(await first).toBe(UNCONFIRMED)
    const sent = session.requests().length
    session.internals.workflowTeamByKey.set('recipes/daily', TEAM.id)
    for (const operation of [
      listFiles,
      readDaily,
      (app: AppService) => app.triggerWorkflow('recipes', 'daily'),
      (app: AppService) => app.decideWorkflowApproval(APPROVAL, 'deny'),
      (app: AppService) => app.getAccessCatalog(),
      (app: AppService) => app.switchTeam(TEAM.id),
      (app: AppService) => app.listWorkflows(),
    ])
      expect(await settledOutcome(session, operation(session.app))).toBe(UNCONFIRMED)
    expect(session.requests()).toHaveLength(sent)

    session.setOffline(false)
    await session.advance(5 * 60_000)
    expect(session.renewalStates).toEqual(['unrenewed', 'ok'])
    expect(await listFiles(session.app)).toBeTypeOf('object')
    expect(session.app.getSessionGeneration()).toBe(generation)
    expect(session.sessionEnded).not.toHaveBeenCalled()
  })

  it('is read when the answer goes out, after the session was looked for again', async () => {
    const session = await signedIn()
    session.server.faults.minimumVersion = true
    await session.advance(RENEWAL_AT_MS)
    expect(await shown(session)).toBe('upgrade')
    session.internals.me = null
    // No token was saved, so the answer is that nobody is signed in.
    expect(await session.app.getSessionState()).toMatchObject({
      authenticated: false,
      sessionRenewal: 'ok',
    })
  })

  it('follows the session through an outdated app, a logout and another sign-in', async () => {
    const session = await signedIn()
    session.server.faults.minimumVersion = true
    await session.advance(RENEWAL_AT_MS)
    expect([await shown(session), ...session.renewalStates]).toEqual(['upgrade', 'upgrade'])
    // It still says how to get out once the token has expired too.
    await session.advance(HOUR / 2)
    expect([await shown(session), ...session.renewalStates]).toEqual(['upgrade', 'upgrade'])
    expect(await outcomeOf(session.signIn('user-b'))).toMatch(/426/)
    expect(await shown(session)).toBe('upgrade')

    await session.app.logout()
    expect(session.renewalStates).toEqual(['upgrade', 'ok'])
    session.server.faults.minimumVersion = false
    await session.signIn('user-b')
    expect(await shown(session)).toBe('ok')
    expect(session.renewalStates).toEqual(['upgrade', 'ok'])
  })
})

describe('a sign-in over a session that ended', () => {
  async function refusedDuringSignIn() {
    const session = await signedIn()
    const login = session.hold('POST /api/v1/auth/password-login')
    const signingIn = outcomeOf(session.signIn('user-b'))
    await login.reached
    session.server.endElsewhere(session.sid())
    expect(await outcomeOf(listFiles(session.app))).toBe(UNCONFIRMED)
    expect(session.sessionEnded).not.toHaveBeenCalled()
    return { ...session, login, signingIn }
  }

  it('replaces it when it succeeds', async () => {
    const session = await refusedDuringSignIn()
    session.login.release()
    expect(await session.signingIn).toMatchObject({ authenticated: true })
    await session.settle()
    expect(session.sessionEnded).not.toHaveBeenCalled()
    expect(session.app.getCachedUserId()).toBe(sessionUuid('user-b'))
  })

  it('is not ended again after a logout, which also cancels the sign-in', async () => {
    const session = await refusedDuringSignIn()
    await session.app.logout()
    session.login.release()
    expect(await session.signingIn).toMatch(/stale_session_generation/)
    await session.settle()
    expect(session.tokenStore.clearSessionToken).toHaveBeenCalledTimes(1)
    expect(session.sessionEnded.mock.calls.map(([exit]) => exit.reason)).toEqual(['logout'])
    expect(session.internals.sessionToken).toBeNull()
  })

  it('stays while another sign-in is on its way', async () => {
    const session = await refusedDuringSignIn()
    const second = session.hold('POST /api/v1/auth/password-login')
    const alsoSigningIn = outcomeOf(session.signIn('user-b'))
    await second.reached
    session.login.release('network')
    await session.signingIn
    await session.settle()
    expect(session.sessionEnded).not.toHaveBeenCalled()

    second.release('network')
    await alsoSigningIn
    await vi.waitFor(() => expect(session.sessionEnded).toHaveBeenCalledTimes(1))
  })

  it('lets it end when it fails', async () => {
    const session = await refusedDuringSignIn()
    session.login.release('network')
    await session.signingIn
    await vi.waitFor(() => expect(session.sessionEnded).toHaveBeenCalledTimes(1))
    expect(session.internals.sessionToken).toBeNull()
  })
})

describe('the editor', () => {
  const RESOLVE = 'GET /api/v1/me/gfs/resolve'
  const CONTENT = `GET /api/v1/me/gfs/proxy/${RESOURCE_ID}`
  const SAVE = `PUT /api/v1/me/gfs/resources/${RESOURCE_ID}/content`
  const uri = `gfs://main/${EDITOR_RID}`
  const resolved = {
    ok: true,
    data: {
      resourceId: RESOURCE_ID,
      rid: EDITOR_RID,
      drive: 'main',
      gfsUri: uri,
      name: 'notes.md',
      kind: 'file',
      version: 1,
      bytes: 4,
      parentResourceId: null,
    },
  }

  async function editing() {
    const session = await signedIn({
      routes: { [RESOLVE]: () => ({ status: 200, body: resolved }) },
    })
    const state = await session.app.getSessionState()
    const workspace: EditorWorkspaceFence = {
      rendererDocumentId: 'document',
      workspaceIncarnation: 'workspace',
      sandboxUiSessionEpoch: state.sandboxUiSessionEpoch!,
      accountId: state.me!.id,
      birthSessionGeneration: state.sessionGeneration!,
      editorService: state.editorService!,
    }
    const budget = () => ({ remainingMs: 30_000, wallCutoffMs: Date.now() + 30_000 })
    const invocation = () => ({
      workspace,
      entryIncarnation: 'entry',
      requestId: 'request',
      drive: 'main',
      resourceId: RESOURCE_ID,
      ...budget(),
    })
    const isCurrent = () => true
    return {
      ...session,
      resolve: () =>
        session.app.resolveEditorCandidate(
          { workspace, requestId: 'request', uri, ...budget() },
          isCurrent
        ),
      read: () => session.app.readEditorFile({ ...invocation(), uri }, isCurrent),
      save: (text = 'text') =>
        session.app.saveEditorFile(
          { ...invocation(), text, codec: { bom: false, newline: 'lf' } as never, ifMatch: 1 },
          isCurrent
        ),
    }
  }
  const retryable = { kind: 'failure', reason: 'retryable' }

  it.each(['resolve', 'read'] as const)('can %s again after a refusal', async operation => {
    const session = await editing()
    session.server.faults.refusingRoutes = new Set([RESOLVE])
    expect(await session[operation]()).toEqual(retryable)
    await session.settle()
    expect(session.renewals()).toBe(1)
    expect(session.sessionEnded).not.toHaveBeenCalled()
  })

  it('can read again after the refusal of the content', async () => {
    const session = await editing()
    session.server.faults.refusingRoutes = new Set([CONTENT])
    expect(await session.read()).toEqual(retryable)
    expect(session.count(CONTENT)).toBe(1)
  })

  it('waits for a token again when the first one expired before the content', async () => {
    const session = await editing()
    const resolve = session.hold(RESOLVE)
    const reading = session.read()
    await resolve.reached
    session.clock.sleep(2 * HOUR)
    resolve.release()
    await reading
    expect(session.renewals()).toBe(1)
    expect(session.requests().at(-1)).toMatchObject({ route: CONTENT, status: 200 })
  })

  it('reports a save that was refused, and one that was not sent', async () => {
    const session = await editing()
    session.server.faults.refusingRoutes = new Set([SAVE])
    expect(await session.save()).toEqual({ kind: 'refused', reason: 'session_unconfirmed' })
    await session.settle()
    expect(session.renewals()).toBe(1)

    session.setOffline(true)
    await session.advance(TOKEN_LIFE_MS + 60_000)
    const sent = session.count(SAVE)
    const saving = session.save()
    await session.advance(3_000)
    expect(await saving).toEqual({ kind: 'no_launch', reason: 'session_unconfirmed' })
    expect(await session.resolve()).toEqual(retryable)
    expect(await session.read()).toEqual(retryable)
    expect(session.count(SAVE)).toBe(sent)
  })

  it('leaves nothing pending when its time ran out before it could wait for a token', async () => {
    const session = await editing()
    session.setOffline(true)
    await session.advance(TOKEN_LIFE_MS + 60_000)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    // The clock passes the deadline between the request and the first wait.
    const now = performance.now.bind(performance)
    let reads = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now() + (reads++ === 0 ? 0 : 60_000))
    try {
      expect(await session.save()).toEqual({ kind: 'no_launch' })
      await session.settle()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it.each(['resolve', 'save'] as const)('waits for the renewal to %s', async operation => {
    const session = await editing()
    session.clock.sleep(2 * HOUR)
    const outcome = await settledOutcome(session, session[operation]())
    expect(outcome).not.toBe('blocked')
    expect(session.requests().filter(({ status }) => status === 401)).toEqual([])
    expect(session.count(operation === 'save' ? SAVE : RESOLVE)).toBe(1)
  })

  it('keeps the token until a large save arrives', async () => {
    const session = await editing()
    const body = session.hold(SAVE)
    const saving = session.save('a'.repeat(300 * 1024))
    await body.reached
    await session.advance(RENEWAL_AT_MS + 60_000)
    expect(session.renewals()).toBe(0)
    body.release()
    await saving
    await session.settle()
    expect(session.renewals()).toBe(1)
  })
})

describe('the file watch', () => {
  const refusal = (status: number, code: string) =>
    new Response(null, { status, headers: { 'x-watch-error': code } })

  it('keeps to the limit of questions next to a refused request', async () => {
    const opens: number[] = []
    const session: AppSession = await signedIn({
      watchFetch: async () => {
        opens.push(1)
        return refusal(426, 'upgrade_required')
      },
    })
    const from = session.requests().length
    session.server.faults.refusingRoutes = new Set([FILES])
    expect(await outcomeOf(listFiles(session.app))).toBe(UNCONFIRMED)
    await session.advance(30_000)

    expect(session.count(ME, from)).toBeLessThanOrEqual(4)
    expect(opens.length).toBeGreaterThan(1)
    expect(session.renewals()).toBe(1)
    expect(session.sessionEnded).not.toHaveBeenCalled()
  })

  it('renews an expired token that the server refused, and opens again', async () => {
    const presented: string[] = []
    let refuse = true
    const session = await signedIn({
      watchFetch: async (_url, init) => {
        presented.push(new Headers(init?.headers).get('authorization')!)
        if (refuse) return refusal(401, 'session_invalid')
        return new Promise<Response>((_, reject) =>
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))
        )
      },
    })
    refuse = false
    await session.settle()
    expect(session.renewals()).toBe(1)
    await session.advance(10_000)
    expect(presented.at(-1)).toBe(`Bearer ${session.internals.sessionToken}`)
    expect(session.app.gfsWatch.inspect().stop).toBeNull()
    expect(session.sessionEnded).not.toHaveBeenCalled()
  })

  it('is told of a renewal without closing or emptying anything', async () => {
    const opened: AbortSignal[] = []
    const session = await signedIn({
      watchFetch: (_url, init) => {
        opened.push(init!.signal!)
        return new Promise<Response>(() => undefined)
      },
    })
    const token = session.internals.sessionToken
    const before = session.app.gfsWatch.inspect().session!
    session.server.faults.refusingRoutes = new Set([FILES])
    await outcomeOf(listFiles(session.app))
    const after = session.app.gfsWatch.inspect().session!

    expect(session.internals.sessionToken).not.toBe(token)
    expect(after.binding).toEqual(before.binding)
    expect(after.generation).toBe(before.generation + 1)
    expect(opened.map(signal => signal.aborted)).toEqual([false])
  })

  it('ends a session that is over', async () => {
    let refuse: () => void = () => undefined
    const session = await signedIn({
      watchFetch: () =>
        new Promise<Response>(resolve => (refuse = () => resolve(refusal(401, 'x')))),
    })
    session.server.endElsewhere(session.sid())
    refuse()
    await vi.waitFor(() => expect(session.sessionEnded).toHaveBeenCalledTimes(1))
    expect(session.internals.sessionToken).toBeNull()
  })
})

it('decides an approval ahead of a logout asked for right after', async () => {
  const session = await signedIn()
  const token = session.internals.sessionToken
  const route = `POST /api/v1/workflow-approvals/${APPROVAL}/decide`
  const decision = session.hold(route)
  const deciding = outcomeOf(session.app.decideWorkflowApproval(APPROVAL, 'approve'))
  const leaving = session.app.logout()
  await session.settle()
  expect(session.count(route)).toBe(1)
  // The logout waits for its answer.
  expect(session.internals.sessionToken).toBe(token)
  decision.release()
  expect(await deciding).toBeTypeOf('object')
  await leaving
  expect(session.requests().slice(-2)).toMatchObject([
    { route, token, status: 200 },
    { route: LOGOUT, token, status: 200 },
  ])
  expect(session.internals.sessionToken).toBeNull()
})

describe('the network after an outage', () => {
  /** Everything of the app that may ask for the session, every `everyMs` for `ms`. */
  async function insist(session: AppSession, ms: number, everyMs = 1_000) {
    for (let passed = 0; passed < ms; passed += everyMs) {
      void outcomeOf(listFiles(session.app))
      session.app.onWake()
      await session.advance(everyMs)
    }
  }
  const renewalsAt = async (session: AppSession, ms: number) => {
    const from = session.renewals()
    await insist(session, ms)
    return session.renewals() - from
  }
  /** The machine wakes up without network, with a token that expired meanwhile. */
  async function awakeOffline() {
    const session = await signedIn()
    session.clock.sleep(TOKEN_LIFE_MS + 60_000)
    session.setOffline(true)
    session.app.onWake()
    await session.advance(3_000)
    return session
  }

  it('serves the first request, however long it was away', async () => {
    const session = await awakeOffline()
    await session.advance(12 * 60_000)
    expect(session.renewalStates).toEqual(['unrenewed'])
    session.setOffline(false)
    expect(await settledOutcome(session, listFiles(session.app))).toBeTypeOf('object')
    expect(session.renewalStates).toEqual(['unrenewed', 'ok'])
    expect(session.server.reuses).toEqual([])
  })

  it('is not asked more than once every 5 s while it is away', async () => {
    const session = await awakeOffline()
    // An episode without network has four attempts, 500 ms apart.
    expect(await renewalsAt(session, 60_000)).toBeLessThanOrEqual((60 / 5) * 4)
    expect(session.sessionEnded).not.toHaveBeenCalled()
  })

  it.each([
    ['a 503 with `Retry-After`', { status: 503, headers: { 'retry-after': '100' } }, 100_000],
    ['a 429', { status: 429 }, 60_000],
    ['a 426', { status: 426 }, 5 * 60_000],
  ])('after %s nobody asks before its time', async (_what, answer, wait) => {
    const session = await awakeOffline()
    session.setOffline(false)
    session.overrides.set(RENEW, answer)
    await insist(session, 7_000)
    const from = session.renewals()
    expect(await renewalsAt(session, wait - 10_000)).toBe(0)
    session.overrides.delete(RENEW)
    await session.advance(20_000)
    expect(session.renewals()).toBe(from + 1)
    expect(session.renewalStates.at(-1)).toBe('ok')
  })
})

it('tells a click on a location that the session could not be confirmed', async () => {
  const session = await signedIn()
  session.server.faults.refusingRoutes = new Set(['GET /api/v1/me/gfs/resolve'])
  expect(await session.app.resolveGfsUriForNavigation(`gfs://main/${RID}`)).toEqual({
    status: 'session_unconfirmed',
  })
})

/** The rest of this file brings its own clock. */
describe('the clock and the timers that the app uses', () => {
  const soonExpired = () =>
    testSessionToken('own clock', { exp: Math.ceil(Date.now() / 1000) + 60 })

  type WithToken = { sessionToken: string | null } & Pick<AppService, 'onWake'>

  async function withOwnClock() {
    const { service } = await createNativeCommitTestHarness()
    const renewals = vi.fn(async (): Promise<Response> => {
      throw new TypeError('fetch failed')
    })
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).endsWith('/auth/session/renew') ? renewals() : new Response('{}', { status: 503 })
    )
    return { service: service as unknown as WithToken, renewals }
  }

  it('wait on a clock that a change of the date does not move', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    try {
      const { service, renewals } = await withOwnClock()
      service.sessionToken = soonExpired()
      await vi.advanceTimersByTimeAsync(3_000)
      const tried = renewals.mock.calls.length
      expect(tried).toBeGreaterThan(0)

      // 5 s must pass before another try, and only the date says that they did.
      vi.setSystemTime(Date.now() + 10_000)
      service.onWake()
      await vi.advanceTimersByTimeAsync(0)
      expect(renewals).toHaveBeenCalledTimes(tried)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(renewals.mock.calls.length).toBeGreaterThan(tried)
    } finally {
      vi.useRealTimers()
    }
  })

  it('do not keep the process alive, and go away with the session', async () => {
    const { service } = await withOwnClock()
    const armed: NodeJS.Timeout[] = []
    const real = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms: number
    ) => {
      const timer = real(fn, ms)
      if (ms === 5 * 60_000) armed.push(timer)
      return timer
    }) as typeof setTimeout)
    service.sessionToken = testSessionToken('own timers')
    spy.mockRestore()
    expect(armed).toHaveLength(1)
    expect(armed[0]!.hasRef()).toBe(false)
    const cleared = vi.spyOn(globalThis, 'clearTimeout')
    service.sessionToken = null
    expect(cleared).toHaveBeenCalledWith(armed[0])
  })
})
