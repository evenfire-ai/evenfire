import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  testLoginResult,
  testSessionMe,
  testTeamSwitchResult,
} from '../../testSupport/authTestFixtures.js'
import { testSessionToken } from '../../testSupport/sessionTokens.js'

afterEach(cleanupNativeCommitTestHarness)

type Probe = {
  authClient: Record<string, ReturnType<typeof vi.fn>>
  tokenStore: { getSessionToken: ReturnType<typeof vi.fn> }
  sessionToken: string | null
  me: ReturnType<typeof testSessionMe> | null
  interactiveLoginAttempts: number
  sandboxUiSessionEpoch: number
  resolveRuntimeConfigIfNeeded: () => Promise<void>
  restoreSavedSession: () => Promise<unknown>
  suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void>
  activateGfsAuthScope: () => void
}

async function harness() {
  const context = await createNativeCommitTestHarness()
  const probe = context.service as unknown as Probe
  probe.resolveRuntimeConfigIfNeeded = vi.fn(async () => undefined)
  probe.suspendDesktopGfsUploadsForAuthBoundary = vi.fn(async () => undefined)
  probe.activateGfsAuthScope = vi.fn()
  const expectedService = {
    environmentKey: context.runtimeConfig.getActiveEnvKey(),
    restRouteBase: context.restA.replace(/\/+$/, ''),
    configuredRpcOrigin: new URL(context.runtimeConfig.config.rpcProxyBaseUrl).origin,
  }
  return { ...context, probe, expectedService }
}

function expectProjection(state: unknown, probe: Probe, expectedService: object) {
  expect(state).toMatchObject({
    authenticated: true,
    sandboxUiSessionEpoch: probe.sandboxUiSessionEpoch,
    editorService: expectedService,
  })
}

describe('editor session projection', () => {
  it('projects the active lifetime and exact configured service from passwordLogin', async () => {
    const { service, probe, expectedService } = await harness()
    const login = vi
      .fn()
      .mockResolvedValue(testLoginResult(testSessionToken('fixture-session'), testSessionMe()))
    probe.authClient = { passwordLogin: login }
    const state = await service.passwordLogin('user-a@example.test', 'synthetic-password')
    expect(login).toHaveBeenCalledOnce()
    expectProjection(state, probe, expectedService)
  })

  it('projects the saved-session restore', async () => {
    const { probe, expectedService } = await harness()
    probe.tokenStore.getSessionToken.mockResolvedValue(testSessionToken('fixture-saved-session'))
    probe.authClient = { getMe: vi.fn().mockResolvedValue(testSessionMe()) }
    const state = await probe.restoreSavedSession()
    expect(probe.authClient.getMe).toHaveBeenCalledOnce()
    expectProjection(state, probe, expectedService)
  })

  it.each(['already-live restore', 'live session reload'] as const)(
    'projects the %s',
    async path => {
      const { service, probe, expectedService } = await harness()
      probe.sessionToken = testSessionToken('fixture-live-session')
      probe.me = testSessionMe()
      probe.interactiveLoginAttempts = 1
      const state =
        path === 'already-live restore'
          ? await probe.restoreSavedSession()
          : await service.getSessionState()
      expect(probe.tokenStore.getSessionToken).not.toHaveBeenCalled()
      expectProjection(state, probe, expectedService)
    }
  )

  it('projects a team switch without replacing the authenticated lifetime', async () => {
    const { service, probe, expectedService } = await harness()
    const teamA = testSessionMe()
    const teamB = testSessionMe({ teamId: 'team-b', teamName: 'Team B' })
    probe.authClient = {
      passwordLogin: vi
        .fn()
        .mockResolvedValue(testLoginResult(testSessionToken('fixture-team-a'), teamA)),
      switchTeam: vi
        .fn()
        .mockResolvedValue(testTeamSwitchResult('team-b', testSessionToken('fixture-team-b'))),
      getMe: vi.fn().mockResolvedValue(teamB),
    }
    await service.passwordLogin('user-a@example.test', 'synthetic-password')
    const epoch = probe.sandboxUiSessionEpoch
    const state = await (
      service as unknown as { switchTeam(teamId: string): Promise<unknown> }
    ).switchTeam('team-b')
    expect(probe.authClient.switchTeam).toHaveBeenCalledOnce()
    expect(probe.authClient.getMe).toHaveBeenCalledOnce()
    expect(probe.sandboxUiSessionEpoch).toBe(epoch)
    expectProjection(state, probe, expectedService)
  })
})
