// @vitest-environment jsdom
/**
 * What selecting an agent asks the servers for, and what it leaves behind.
 *
 * The renderer's real coordinator runs on top of the real main-process
 * AppService, AuthClient, RpcTokenManager and RpcProxyClient. Only `fetch` (the
 * servers), Electron and the chat store on disk are doubles.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import type { AppService } from '../../../../../src/appService'
import type { SessionMe } from '../../../../../src/types'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../../../../testSupport/appService.nativeCommitTestHarness'
import {
  testLoginResult,
  testSessionMe,
  testTeamSwitchResult,
} from '../../../../../testSupport/authTestFixtures'
import { testSessionToken } from '../../../../../testSupport/sessionTokens'
import {
  installAppControllerClerum,
  renderAppController,
} from './__fixtures__/appControllerHarness'
import { wrapLikeElectronIpc } from './__fixtures__/ipcErrors'
import { uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../../../../src/profileOriginDiscovery.js', () => ({
  getDiscoveredProfileUiOrigin: () => null,
  refreshProfileOrigin: vi.fn(async () => undefined),
  retainProfileOriginsForRestUrls: vi.fn(),
}))

const A = 'agent-a'
const B = 'agent-b'
const TEAM = 'team-a'

/** The edge's `/me`; without a team it also has no team name and no role. */
const meIn = (teamId: string | null): SessionMe =>
  testSessionMe(teamId ? { teamId } : { teamId: null, teamName: null, role: null })

type World = {
  /** The team `me` carried at login. */
  loginTeam: string | null
  /** The team the servers report now. */
  liveTeam: string | null
  /** Who the agents are granted to. */
  grant: 'user' | 'team'
}

/** The servers behind `fetch`, recording every request main makes. */
function installServers(world: World): string[] {
  const requests: string[] = []
  let tokens = 0
  const agents = (granted: boolean) => ({ agentNames: granted ? [A, B] : [], agents: [] })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init: RequestInit = {}) => {
      const route = new URL(String(input)).pathname.replace('/api/v1', '')
      const body = init.body ? JSON.parse(String(init.body)) : {}
      requests.push([init.method, route, ...(body.scopes ?? [])].join(' '))
      switch (route) {
        case '/auth/password-login':
          return Response.json(
            testLoginResult(testSessionToken('session-0'), meIn(world.loginTeam))
          )
        case '/me':
          return Response.json(meIn(world.liveTeam))
        case '/me/switch-team':
          return Response.json(testTeamSwitchResult(body.teamId))
        case '/me/agents':
          return Response.json({ userId: 'user-a', ...agents(world.grant === 'user') })
        case '/team/agents':
          return Response.json({ teamId: TEAM, ...agents(world.grant === 'team') })
        case '/me/contexts':
          return Response.json({ userId: 'user-a', contextIds: [] })
        case '/team/contexts':
          return Response.json({ teamId: TEAM, contextIds: [] })
        case '/me/teams/directory':
          return Response.json({
            currentTeamId: world.liveTeam ?? '',
            truncated: false,
            complete: true,
            partialErrors: [],
            items: world.liveTeam
              ? [
                  {
                    team: { id: world.liveTeam, name: 'Team A', role: 'member' },
                    members: [],
                    contextIds: [],
                    agentNames: agents(world.grant === 'team').agentNames,
                  },
                ]
              : [],
          })
        case '/rpc/token':
          return Response.json({
            token: `rpc-${(tokens += 1)}`,
            accessScope: world.liveTeam ? 'team' : 'user',
            teamId: world.liveTeam,
            scopes: body.scopes,
            hostRefs: body.hostRefs,
            expiresInSeconds: 300,
          })
        case '/rpc/servers':
          return Response.json({ userId: 'user-a', contextIds: [], servers: [] })
        case '/rpc/connectors':
          return Response.json({ userId: 'user-a', agents: [] })
      }
      if (route.endsWith('/status/stream')) {
        // Accepted and silent until main aborts it.
        const silent = new ReadableStream({
          start: controller =>
            init.signal?.addEventListener('abort', () => controller.error(new Error('aborted'))),
        })
        return new Response(silent, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (route.endsWith('/wake')) return Response.json({ status: 'active' })
      return Response.json({ error: 'Not Found' }, { status: 404 })
    })
  )
  return requests
}

let unmount: (() => void) | null = null
afterEach(async () => {
  unmount?.()
  unmount = null
  uninstallMockClerum()
  vi.unstubAllGlobals()
  await cleanupNativeCommitTestHarness()
  vi.restoreAllMocks()
})

async function boot(world: World) {
  const { service: raw } = await createNativeCommitTestHarness()
  const service = raw as unknown as AppService
  const requests = installServers(world)
  await service.passwordLogin('user-a@example.test', 'synthetic-password')
  const { bindChatStoreForUser } = await import('../../../../../src/chatStoreBinding.js')

  const { clerum } = installAppControllerClerum({
    agentNames: [A, B],
    me: meIn(world.loginTeam) as never,
  })
  // The handlers of `ipc.ts`: each forwards to AppService, and Electron
  // re-creates a rejection from its text.
  const wire = (channel: string, call: (...args: never[]) => Promise<unknown>) =>
    vi.fn(async (...args: unknown[]) => {
      try {
        return await call(...(args as never[]))
      } catch (error) {
        throw wrapLikeElectronIpc(channel, error as Error)
      }
    })
  let streams = 0
  const bridge = clerum as unknown as Record<string, Record<string, unknown>>
  // The bridge no longer has this namespace. It is offered here, still wired to
  // main, so that a coordinator that queried the agent's screen again would be
  // counted instead of failing to mount.
  const screenQuery = wire('desktop:getStatus', ({ hostRef }: { hostRef: string }) =>
    (
      service as unknown as { getDesktopStatus: (hostRef: string) => Promise<unknown> }
    ).getDesktopStatus(hostRef)
  )
  bridge.desktop = { getStatus: screenQuery, onWindowClosed: () => () => undefined }
  Object.assign(bridge.auth!, {
    getSessionState: wire('auth:getSessionState', () => service.getSessionState()),
  })
  Object.assign(bridge.access!, {
    refreshCatalog: wire('access:refreshCatalog', () => service.refreshAccessCatalog()),
  })
  Object.assign(bridge.team!, {
    directory: wire('team:directory', () => service.getInitialTeamsDirectory()),
  })
  Object.assign(bridge.rpc!, {
    listServers: wire('rpc:listServers', (hostRefs: string[]) =>
      service.listAccessibleMcpServers(hostRefs)
    ),
    listConnectors: wire('rpc:listConnectors', () => service.getConnectors()),
    subscribeHostStatus: wire(
      'rpc:hostStatusStreamStart',
      async (hostRef: string, hostRefs: string[], onEvent: (event: unknown) => void) => {
        const streamId = `stream-${(streams += 1)}`
        service.startHostStatusStream(streamId, 1, hostRef, hostRefs, onEvent)
        return async () => void service.stopHostStatusStream(streamId, 1)
      }
    ),
    wakeHost: wire('rpc:wakeHost', (hostRef: string, options?: { fresh?: boolean }) =>
      service.wakeHost(hostRef, options)
    ),
  })

  /** Returns once a whole window has passed without a new request. */
  const settle = async () => {
    let seen = -1
    while (seen !== requests.length) {
      seen = requests.length
      await act(async () => void (await new Promise(resolve => setTimeout(resolve, 200))))
    }
  }

  const app = renderAppController()
  unmount = app.unmount
  await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
  await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
  await settle()

  const binds = vi.mocked(bindChatStoreForUser).mock.calls
  let requestsRead = requests.length
  let bindsRead = binds.length
  return {
    service,
    screenQuery,
    async pick(agent: string, how: 'chat picker' | 'agent workspace') {
      act(() => {
        if (how === 'chat picker') app.result.current.handleSelectChatAgent(agent)
        else app.result.current.handleOpenAgentWorkspace(agent)
      })
      expect(app.result.current.selectedAgent).toBe(agent)
      await settle()
    },
    /** Every request since the last call; concurrent ones have no fixed order. */
    newRequests() {
      const since = requests.slice(requestsRead).sort()
      requestsRead = requests.length
      return since
    },
    newChatStoreBinds() {
      const since = binds.length - bindsRead
      bindsRead = binds.length
      return since
    },
    /** The session main holds, the chat in front and what the user reads. */
    snapshot: () => ({
      presence: service.getSessionPresence(),
      generation: service.getSessionGeneration(),
      sessionToken: (service as unknown as { sessionToken: string | null }).sessionToken,
      team: (service as unknown as { me: SessionMe | null }).me?.teamId ?? null,
      chatStore: binds.at(-1),
      activeChatId: app.result.current.activeChatId,
      authenticated: app.result.current.isAuthenticated,
      toasts: app.result.current.toasts,
      statusText: app.result.current.statusText,
    }),
  }
}

const WAKE_TOKEN = 'POST /rpc/token host:message:invoke host:task:read host:wake:write'
const STATUS_TOKEN = 'POST /rpc/token host:status:read'

const SESSIONS: Array<[string, World]> = [
  ['team session, agent granted to the team', { loginTeam: TEAM, liveTeam: TEAM, grant: 'team' }],
  [
    'teamless session, agent granted to the user',
    { loginTeam: null, liveTeam: null, grant: 'user' },
  ],
]

describe.each(SESSIONS)('%s', (_name, world) => {
  it('picking an agent in the chat only wakes it, once while the wake is fresh', async () => {
    const run = await boot({ ...world })
    const before = run.snapshot()

    await run.pick(A, 'chat picker')
    expect(run.newRequests()).toEqual([`POST /rpc/hosts/${A}/wake`, WAKE_TOKEN])
    await run.pick(B, 'chat picker')
    expect(run.newRequests()).toEqual([`POST /rpc/hosts/${B}/wake`, WAKE_TOKEN])
    await run.pick(A, 'chat picker')
    expect(run.newRequests()).toEqual([])

    expect(run.screenQuery).not.toHaveBeenCalled()
    expect(run.newChatStoreBinds()).toBe(0)
    expect(run.snapshot()).toEqual(before)
    expect(before).toMatchObject({ authenticated: true, toasts: [], team: world.loginTeam })
  })

  it("opening an agent's workspace only subscribes to its status", async () => {
    const run = await boot({ ...world })
    const before = run.snapshot()

    for (const agent of [A, B, A]) {
      await run.pick(agent, 'agent workspace')
      expect(run.newRequests()).toEqual([`GET /rpc/hosts/${agent}/status/stream`, STATUS_TOKEN])
    }

    expect(run.screenQuery).not.toHaveBeenCalled()
    expect(run.newChatStoreBinds()).toBe(0)
    expect(run.snapshot()).toEqual(before)
    expect(before).toMatchObject({ authenticated: true, toasts: [], team: world.loginTeam })
  })
})

// Main learns the team of a session that has none from its next token request,
// and a pick whose wake is still cached requests no token.
it('joined a team mid-session: main learns it from the next agent request, not from a cached pick', async () => {
  const world: World = { loginTeam: null, liveTeam: null, grant: 'user' }
  const run = await boot(world)
  await run.pick(A, 'chat picker')
  await run.pick(B, 'chat picker')
  world.liveTeam = TEAM
  await run.service.getInitialTeamsDirectory()
  run.newRequests()

  await run.pick(A, 'chat picker')
  expect(run.snapshot().team).toBeNull()
  expect(run.newRequests()).toEqual([])
  expect(run.newChatStoreBinds()).toBe(0)

  await run.pick(A, 'agent workspace')
  expect(run.snapshot()).toMatchObject({ team: TEAM, authenticated: true, toasts: [] })
  expect(run.newRequests()).toEqual(['GET /me', `GET /rpc/hosts/${A}/status/stream`, STATUS_TOKEN])
  expect(run.newChatStoreBinds()).toBe(1)
})
