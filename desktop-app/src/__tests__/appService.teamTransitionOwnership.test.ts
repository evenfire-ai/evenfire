import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  testLoginResult,
  testSessionMe,
  testTeamSwitchResult,
} from '../../testSupport/authTestFixtures.js'
import {
  type FakePrincipal,
  createFakeExternalRest,
  isApprovalDecision,
} from '../../testSupport/fakeExternalRest.js'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
import { pendingApproval } from '../../testSupport/workflowApprovalFixtures.js'
import type { AuthClient } from '../authClient.js'

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  await cleanupNativeCommitTestHarness()
})

describe('AppService deliberate team transition ownership', () => {
  const APPROVAL_ID = 'aaaaaaaa-0000-4000-8000-000000000001'
  type MutatingApp = {
    authClient: AuthClient
    sessionToken: string | null
    decideWorkflowApproval: (id: string, decision: 'approve') => Promise<unknown>
    runWithTeamContext: <T>(
      teamId: string,
      operation: (token: string) => Promise<T>,
      options: { mutation: true }
    ) => Promise<T>
  }
  it.each<[string, (app: MutatingApp) => Promise<unknown>]>([
    ['approval decision', app => app.decideWorkflowApproval(APPROVAL_ID, 'approve')],
    [
      'mutation routed to the current team',
      app =>
        app.runWithTeamContext(
          'team-a',
          token => app.authClient.decideWorkflowApproval(token, APPROVAL_ID, 'approve'),
          { mutation: true }
        ),
    ],
  ])('returns a committed %s before a queued logout', async (_name, mutate) => {
    const team = { id: 'team-a', name: 'Team A' }
    const user: FakePrincipal = {
      id: 'user-a',
      email: 'user-a@example.test',
      homeTeam: team,
      teams: [team],
      approvals: [pendingApproval({ id: APPROVAL_ID, target: { team } })],
    }
    const rest = createFakeExternalRest({ principals: [user] })
    const { service } = await createNativeCommitTestHarness()
    const app = service as unknown as MutatingApp
    await service.passwordLogin(user.email, 'synthetic-password')

    const sent = rest.hold(isApprovalDecision)
    const mutation = mutate(app)
    await sent.reached
    const settled: string[] = []
    void mutation.finally(() => settled.push('mutation'))
    const logout = service.logout().finally(() => settled.push('logout'))
    await new Promise(resolve => setTimeout(resolve, 50))
    // The logout has not cleared the session while the mutation is in flight.
    expect(app.sessionToken).not.toBeNull()

    sent.release()
    await expect(mutation).resolves.toEqual({ ok: true })
    await expect(logout).resolves.toMatchObject({ savedTokenLeft: false })
    expect(settled).toEqual(['mutation', 'logout'])
    expect(app.sessionToken).toBeNull()
    expect(rest.log.filter(isApprovalDecision)).toEqual([
      expect.objectContaining({ userId: 'user-a', teamId: 'team-a' }),
    ])
  })

  it('keeps a saved-session restore when RPC discovery completes before getMe', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    const discovery = deferred<{
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      appName: string
    }>()
    const discoveryStarted = deferred<void>()
    const getMeResponse = deferred<ReturnType<typeof testSessionMe>>()
    const getMeStarted = deferred<void>()
    const me = testSessionMe()
    const app = service as unknown as {
      authClient: unknown
      rpcClient: unknown
      tokenStore: { getSessionToken: ReturnType<typeof vi.fn> }
      getDependenciesHealth(): Promise<unknown>
    }
    app.tokenStore.getSessionToken.mockResolvedValue(testSessionToken('saved-session-a'))
    const getMe = vi.fn(() => {
      getMeStarted.resolve()
      return getMeResponse.promise
    })
    const getDesktopEnvironment = vi.fn(() => {
      discoveryStarted.resolve()
      return discovery.promise
    })
    app.authClient = {
      getDesktopEnvironment,
      getMe,
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
    }
    app.rpcClient = { health: vi.fn().mockResolvedValue({ status: 'ok' }) }

    const healthRequest = app.getDependenciesHealth()
    await discoveryStarted.promise
    const restore = service.getSessionState()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getMe).not.toHaveBeenCalled()
    discovery.resolve({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
      appName: 'Environment A',
    })
    await healthRequest
    await getMeStarted.promise
    getMeResponse.resolve(me)

    await expect(restore).resolves.toEqual({
      sessionRenewal: 'ok',
      authenticated: true,
      me,
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 0,
      editorService: {
        environmentKey: runtimeConfig.getActiveEnvKey(),
        restRouteBase: restA,
        configuredRpcOrigin: 'https://rpc-discovered.example.test',
      },
    })
  })

  it('accepts password login when RPC discovery enriches its captured REST profile', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    const discovery = deferred<{
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      appName: string
    }>()
    const discoveryStarted = deferred<void>()
    const getDesktopEnvironment = vi.fn(() => {
      discoveryStarted.resolve()
      return discovery.promise
    })
    const loginResponse = deferred<ReturnType<typeof testLoginResult>>()
    const loginStarted = deferred<void>()
    const me = testSessionMe()
    const app = service as unknown as {
      authClient: unknown
      rpcClient: unknown
      getDependenciesHealth(): Promise<unknown>
    }
    const passwordLogin = vi.fn(() => {
      loginStarted.resolve()
      return loginResponse.promise
    })
    app.authClient = {
      getDesktopEnvironment,
      passwordLogin,
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
    }
    app.rpcClient = { health: vi.fn().mockResolvedValue({ status: 'ok' }) }

    const login = service.passwordLogin('user-a@example.test', 'synthetic-password')
    const healthRequest = app.getDependenciesHealth()
    await discoveryStarted.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(passwordLogin).not.toHaveBeenCalled()
    discovery.resolve({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
      appName: 'Environment A',
    })
    await healthRequest
    await loginStarted.promise
    loginResponse.resolve(testLoginResult(testSessionToken('synthetic-session-a'), me))

    await expect(login).resolves.toEqual({
      authenticated: true,
      me,
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 0,
      editorService: {
        environmentKey: runtimeConfig.getActiveEnvKey(),
        restRouteBase: restA,
        configuredRpcOrigin: 'https://rpc-discovered.example.test',
      },
    })
  })

  it('persists RPC discovery after a saved-session restore advances the generation', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    const discovery = deferred<{
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      appName: string
    }>()
    const discoveryStarted = deferred<void>()
    const me = testSessionMe()
    const app = service as unknown as {
      authClient: unknown
      rpcClient: unknown
      tokenStore: { getSessionToken: ReturnType<typeof vi.fn> }
      getDependenciesHealth(): Promise<unknown>
      saveRuntimeConfig(config: {
        externalRestApiBaseUrl: string
        rpcProxyBaseUrl: string
        appName: string
      }): Promise<unknown>
    }
    app.tokenStore.getSessionToken.mockResolvedValue(testSessionToken('saved-session-a'))
    const getMe = vi.fn().mockResolvedValue(me)
    const getDesktopEnvironment = vi.fn(() => {
      discoveryStarted.resolve()
      return discovery.promise
    })
    app.authClient = {
      getDesktopEnvironment,
      getMe,
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
    }
    app.rpcClient = { health: vi.fn().mockResolvedValue({ status: 'ok' }) }

    const save = app.saveRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    await discoveryStarted.promise
    const restore = service.getSessionState()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getMe).not.toHaveBeenCalled()
    discovery.resolve({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
      appName: 'Environment A',
    })
    await save
    await expect(restore).resolves.toEqual({
      sessionRenewal: 'ok',
      authenticated: true,
      me,
      sessionGeneration: 3,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: runtimeConfig.getActiveEnvKey(),
        restRouteBase: restA,
        configuredRpcOrigin: 'https://rpc-discovered.example.test',
      },
    })
    expect(getDesktopEnvironment).toHaveBeenCalledOnce()

    expect(runtimeConfig.getDesktopRuntimeConfigState().currentConfig.rpcProxyBaseUrl).toBe(
      'https://rpc-discovered.example.test'
    )
  })

  it('keeps the public session generation stable through transient team hops', async () => {
    const { service } = await createNativeCommitTestHarness()
    const workflowResponse = deferred<{ workflow: string }>()
    const workflowStarted = deferred<void>()
    const meA = testSessionMe()
    const meB = testSessionMe({ teamId: 'team-b', teamName: 'Team B' })
    const app = service as unknown as {
      authClient: unknown
      rpcClient: unknown
      rpcTokenManager: unknown
      readWorkflow(ns: string, name: string): Promise<unknown>
      workflowTeamByKey: Map<string, string>
      workflowKey(ns: string, name: string): string
      getSessionGeneration(): number
    }
    let currentTeamId = 'team-a'
    app.authClient = {
      passwordLogin: vi
        .fn()
        .mockResolvedValue(testLoginResult(testSessionToken('synthetic-session-a'), meA)),
      switchTeam: vi.fn(async (_token: string, teamId: string) => {
        currentTeamId = teamId
        return testTeamSwitchResult(teamId)
      }),
      getMe: vi.fn(async () => (currentTeamId === 'team-a' ? meA : meB)),
      readWorkflow: vi.fn(() => {
        workflowStarted.resolve()
        return workflowResponse.promise
      }),
    }
    const wakeHost = vi.fn().mockResolvedValue({ status: 'wake-requested' })
    app.rpcClient = { wakeHost }
    app.rpcTokenManager = {
      clear: vi.fn(),
      getOrIssue: vi.fn().mockResolvedValue({ token: 'synthetic-rpc-token' }),
    }
    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    app.workflowTeamByKey.set(app.workflowKey('team-a', 'flow-a'), 'team-b')
    const sessionGeneration = app.getSessionGeneration()
    vi.useFakeTimers()

    await expect(service.wakeHost('chatllm')).resolves.toMatchObject({
      status: 'wake-requested',
    })
    expect(wakeHost).toHaveBeenCalledTimes(1)
    const workflowRead = app.readWorkflow('team-a', 'flow-a')
    await workflowStarted.promise
    await vi.advanceTimersByTimeAsync(10_000)

    workflowResponse.resolve({ workflow: 'result' })
    await expect(workflowRead).resolves.toEqual({ workflow: 'result' })

    expect(app.getSessionGeneration()).toBe(sessionGeneration)
    // A transient team hop is not an auth transition: the wake cache survives it.
    await expect(service.wakeHost('chatllm')).resolves.toMatchObject({
      status: 'wake-requested',
    })
    expect(wakeHost).toHaveBeenCalledTimes(1)
  })

  it('advances session generation when a failed restore leaves the borrowed team active', async () => {
    const { service } = await createNativeCommitTestHarness()
    const meA = testSessionMe()
    const meB = testSessionMe({ teamId: 'team-b', teamName: 'Team B' })
    const app = service as unknown as {
      authClient: unknown
      rpcClient: unknown
      rpcTokenManager: unknown
      me: { teamId: string } | null
      sessionToken: string | null
      readWorkflow(ns: string, name: string): Promise<unknown>
      workflowTeamByKey: Map<string, string>
      workflowKey(ns: string, name: string): string
      getSessionGeneration(): number
    }
    let currentTeamId = 'team-a'
    app.authClient = {
      passwordLogin: vi
        .fn()
        .mockResolvedValue(testLoginResult(testSessionToken('synthetic-session-a'), meA)),
      switchTeam: vi.fn(async (_token: string, teamId: string) => {
        if (teamId === 'team-a' && currentTeamId === 'team-b') {
          throw new Error('restore rejected')
        }
        currentTeamId = teamId
        return testTeamSwitchResult(teamId)
      }),
      getMe: vi.fn(async () => (currentTeamId === 'team-a' ? meA : meB)),
      readWorkflow: vi.fn().mockResolvedValue({ workflow: 'result' }),
    }
    const wakeHost = vi.fn().mockResolvedValue({ status: 'active' })
    app.rpcClient = { wakeHost }
    app.rpcTokenManager = {
      clear: vi.fn(),
      getOrIssue: vi.fn().mockResolvedValue({ token: 'synthetic-rpc-token' }),
    }
    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    await service.wakeHost('chatllm')
    expect(wakeHost).toHaveBeenCalledTimes(1)
    app.workflowTeamByKey.set(app.workflowKey('team-a', 'flow-a'), 'team-b')
    const previousGeneration = app.getSessionGeneration()

    await expect(app.readWorkflow('team-a', 'flow-a')).rejects.toThrow('restore rejected')

    expect(app.me?.teamId).toBe('team-b')
    expect(app.sessionToken).toBe(testSessionToken('session-team-b'))
    expect(app.getSessionGeneration()).toBe(previousGeneration + 1)
    // The team-a wake answer does not carry over to the team-b session.
    await service.wakeHost('chatllm')
    expect(wakeHost).toHaveBeenCalledTimes(2)
  })

  it('password login continues when optional RPC discovery fails', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    const me = testSessionMe()
    const getDesktopEnvironment = vi.fn().mockRejectedValue(new Error('RPC discovery unavailable'))
    const passwordLogin = vi
      .fn()
      .mockResolvedValue(testLoginResult(testSessionToken('password-session-a'), me))
    const app = service as unknown as { authClient: unknown }
    app.authClient = { getDesktopEnvironment, passwordLogin }

    const result = await service.passwordLogin('user-a@example.test', 'synthetic-password')

    expect(result).toMatchObject({ authenticated: true, me })
    expect(getDesktopEnvironment).toHaveBeenCalledOnce()
    expect(passwordLogin).toHaveBeenCalledWith('user-a@example.test', 'synthetic-password')
  })

  it('rejects a stale handoff generation after a public login advances the session', async () => {
    const { service, runtimeConfig, optionA } = await createNativeCommitTestHarness()
    const app = service as unknown as {
      authClient: unknown
      selectRuntimeConfigForHandoff(optionId: string, generation: number): Promise<unknown>
    }
    app.authClient = {
      passwordLogin: vi
        .fn()
        .mockResolvedValue(testLoginResult(testSessionToken('fixture-session-a'))),
    }
    const previousGeneration = service.getSessionGeneration()
    await service.passwordLogin('user-a@example.test', 'synthetic-password')

    await expect(app.selectRuntimeConfigForHandoff(optionA.id, previousGeneration)).rejects.toThrow(
      'stale_session_generation'
    )
    expect(runtimeConfig.getDesktopRuntimeConfigState().activeOptionId).toBe(optionA.id)
  })

  it('keeps REST discovery for the same profile when logout advances session generation', async () => {
    const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
    const discovery = deferred<{
      externalRestApiBaseUrl: string
      rpcProxyBaseUrl: string
      appName: string
    }>()
    const discoveryStarted = deferred<void>()
    const getDesktopEnvironment = vi.fn(() => {
      discoveryStarted.resolve()
      return discovery.promise
    })
    const app = service as unknown as {
      sessionToken: string | null
      me: { id: string; email: string; name: string; picture: null; teamId: string; role: string }
      authClient: unknown
      rpcClient: unknown
      suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void>
      getDependenciesHealth(): Promise<unknown>
    }
    app.authClient = {
      passwordLogin: vi.fn().mockResolvedValue(testLoginResult()),
      getDesktopEnvironment,
      health: vi.fn().mockResolvedValue({ status: 'ok' }),
    }
    app.rpcClient = { health: vi.fn().mockResolvedValue({ status: 'ok' }) }
    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    await runtimeConfig.saveDesktopRuntimeConfig({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    app.suspendDesktopGfsUploadsForAuthBoundary = vi.fn().mockResolvedValue(undefined)

    const healthRequest = app.getDependenciesHealth()
    await discoveryStarted.promise
    await expect(service.logout()).resolves.toMatchObject({ savedTokenLeft: false })
    discovery.resolve({
      externalRestApiBaseUrl: restA,
      rpcProxyBaseUrl: 'https://rpc-discovered.example.test',
      appName: 'Environment A',
    })
    await healthRequest

    expect(app.sessionToken).toBeNull()
    expect(runtimeConfig.getDesktopRuntimeConfigState().currentConfig.rpcProxyBaseUrl).toBe(
      'https://rpc-discovered.example.test'
    )
  })

  it('lets logout commit while a same-team request is pending and rejects its stale result', async () => {
    const { service } = await createNativeCommitTestHarness()
    const request = deferred<string>()
    const requestStarted = deferred<void>()
    const app = service as unknown as {
      sessionToken: string | null
      me: {
        id: string
        email: string
        name: string
        picture: null
        teamId: string
        teamName: string
        role: string
      } | null
      runWithTeamContext<T>(teamId: string, operation: (token: string) => Promise<T>): Promise<T>
      suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void>
    }
    app.authClient = {
      passwordLogin: vi.fn().mockResolvedValue(testLoginResult()),
    }
    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    app.suspendDesktopGfsUploadsForAuthBoundary = vi.fn().mockResolvedValue(undefined)
    const operation = app.runWithTeamContext('team-a', async () => {
      requestStarted.resolve()
      return request.promise
    })
    await requestStarted.promise

    await expect(service.logout()).resolves.toMatchObject({ savedTokenLeft: false })
    request.resolve('old-session-result')

    await expect(operation).rejects.toThrow(/stale_(auth_epoch|session_generation)/)
    expect(app.sessionToken).toBeNull()
  })

  it('lets logout commit during teamless session scope discovery', async () => {
    const { service } = await createNativeCommitTestHarness()
    const meResponse = deferred<ReturnType<typeof testSessionMe>>()
    const discoveryStarted = deferred<void>()
    const logoutStarted = deferred<void>()
    const app = service as unknown as {
      sessionToken: string | null
      me: {
        id: string
        email: string
        name: string
        picture: null
        teamId: string | null
        teamName: string | null
        role: string
      } | null
      authClient: unknown
      runWithTeamContext<T>(teamId: string, operation: (token: string) => Promise<T>): Promise<T>
      suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void>
    }
    app.authClient = {
      passwordLogin: vi.fn().mockResolvedValue(
        testLoginResult(
          testSessionToken('synthetic-session-a'),
          testSessionMe({
            teamId: null,
            teamName: null,
          })
        )
      ),
      getMe: vi.fn(() => {
        discoveryStarted.resolve()
        return meResponse.promise
      }),
    }
    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    app.suspendDesktopGfsUploadsForAuthBoundary = vi.fn(async () => logoutStarted.resolve())
    const operation = vi.fn(async () => 'team result')
    const contextRequest = app.runWithTeamContext('team-a', operation)
    await discoveryStarted.promise

    const logout = service.logout()
    const logoutWasResponsive = await Promise.race([
      logoutStarted.promise.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 50)),
    ])
    meResponse.resolve(testSessionMe())

    await expect(contextRequest).rejects.toThrow(/stale_(auth_epoch|session_generation)/)
    await expect(logout).resolves.toMatchObject({ savedTokenLeft: false })
    expect(logoutWasResponsive).toBe(true)
    expect(operation).not.toHaveBeenCalled()
    expect(app.sessionToken).toBeNull()
  })

  it('finishes GFS activation before a queued workflow read borrows another team', async () => {
    const { service, restA } = await createNativeCommitTestHarness()
    const teamBResponse = deferred<ReturnType<typeof testTeamSwitchResult>>()
    const switchStarted = deferred<void>()
    const tokenTeams = new Map<string, string>([
      [testSessionToken('synthetic-session-a'), 'team-a'],
    ])
    let issuedToken = 0
    const user = testSessionMe()
    const authClient = {
      passwordLogin: vi
        .fn()
        .mockResolvedValue(testLoginResult(testSessionToken('synthetic-session-a'), user)),
      switchTeam: vi.fn(async (_token: string, teamId: string) => {
        if (teamId === 'team-b') {
          switchStarted.resolve()
          const response = await teamBResponse.promise
          tokenTeams.set(response.token, teamId)
          return response
        }
        const token = testSessionToken(`synthetic-${teamId}-${++issuedToken}`)
        tokenTeams.set(token, teamId)
        return testTeamSwitchResult(teamId, token)
      }),
      getMe: vi.fn(async (token: string) => {
        const teamId = tokenTeams.get(token) || 'team-a'
        return { ...user, teamId, teamName: teamId === 'team-b' ? 'Team B' : 'Team A' }
      }),
      readWorkflow: vi.fn(async (token: string) => ({ token })),
    }
    const app = service as unknown as {
      authClient: typeof authClient
      passwordLogin: (email: string, password: string) => Promise<unknown>
      switchTeam: (teamId: string) => Promise<unknown>
      readWorkflow: (namespace: string, name: string) => Promise<unknown>
      workflowKey: (namespace: string, name: string) => string
      workflowTeamByKey: Map<string, string>
      me: { teamId: string } | null
      gfsScopeIdentity: { teamId: string | null; baseUrl: string } | null
      gfsDispatchBlocked: boolean
      gfsTransientTeamHopDepth: number
    }
    app.authClient = authClient
    await app.passwordLogin('user-a@example.test', 'synthetic-password')
    app.workflowTeamByKey.set(app.workflowKey('workflows', 'approval'), 'team-a')

    const switching = app.switchTeam('team-b')
    await switchStarted.promise
    const workflowRead = app.readWorkflow('workflows', 'approval')
    teamBResponse.resolve(testTeamSwitchResult('team-b', testSessionToken('synthetic-session-b')))

    const [switchResult, workflowResult] = await Promise.all([switching, workflowRead])

    expect(switchResult).toMatchObject({ authenticated: true, me: { teamId: 'team-b' } })
    expect(tokenTeams.get(authClient.readWorkflow.mock.calls[0][0])).toBe('team-a')
    expect(workflowResult).toMatchObject({ token: expect.any(String) })
    expect(app.me?.teamId).toBe('team-b')
    expect(app.gfsScopeIdentity).toMatchObject({ teamId: 'team-b', baseUrl: restA })
    expect(app.gfsDispatchBlocked).toBe(false)
    expect(app.gfsTransientTeamHopDepth).toBe(0)
  })
})
