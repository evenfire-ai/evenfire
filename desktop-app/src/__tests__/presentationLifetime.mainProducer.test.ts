import { afterEach, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testLoginResult, testSessionMe } from '../../testSupport/authTestFixtures.js'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
import { PresentationLifetime } from '../../ui/src/lib/presentationLifetime'

afterEach(cleanupNativeCommitTestHarness)

it('fences a same-account replacement using the real Main epoch and invalidation producer', async () => {
  const { service } = await createNativeCommitTestHarness()
  const probe = service as unknown as {
    authClient: Record<string, ReturnType<typeof vi.fn>>
    sandboxUiSessionEpoch: number
    resolveRuntimeConfigIfNeeded: () => Promise<void>
    suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void>
    activateGfsAuthScope: () => void
    onSandboxUiSessionInvalidated: () => void
  }
  probe.resolveRuntimeConfigIfNeeded = vi.fn(async () => undefined)
  probe.suspendDesktopGfsUploadsForAuthBoundary = vi.fn(async () => undefined)
  probe.activateGfsAuthScope = vi.fn()
  probe.authClient = {
    passwordLogin: vi
      .fn()
      .mockResolvedValue(testLoginResult(testSessionToken('fixture-session'), testSessionMe())),
  }
  const lifetime = new PresentationLifetime()
  const events: { generation: number; epoch: number }[] = []
  probe.onSandboxUiSessionInvalidated = () => {
    const event = { generation: service.getSessionGeneration(), epoch: probe.sandboxUiSessionEpoch }
    events.push(event)
    lifetime.invalidate(event.generation)
  }
  await service.passwordLogin('user-a@example.test', 'synthetic-password')
  const first = await service.getSessionState()
  expect(first.authenticated && first.me).toBeTruthy()
  const original = lifetime.publish(
    {
      epoch: first.sandboxUiSessionEpoch!,
      generation: first.sessionGeneration!,
      account: first.me!.id,
    },
    lifetime.capture()
  )
  expect(original).not.toBeNull()
  const staleReceipt = lifetime.capture()
  await service.passwordLogin('user-a@example.test', 'synthetic-password')
  expect(events).toHaveLength(1)
  expect(events[0]!.epoch).toBeGreaterThan(first.sandboxUiSessionEpoch!)
  expect(lifetime.current()).toBeNull()
  expect(
    lifetime.publish(
      {
        epoch: first.sandboxUiSessionEpoch!,
        generation: first.sessionGeneration!,
        account: first.me!.id,
      },
      staleReceipt
    )
  ).toBeNull()
  const current = await service.getSessionState()
  expect(current.me?.id).toBe(first.me?.id)
  expect(current.sandboxUiSessionEpoch).toBe(events[0]!.epoch)
  expect(current.sessionGeneration).toBeGreaterThanOrEqual(events[0]!.generation)
  const replacement = lifetime.publish(
    {
      epoch: current.sandboxUiSessionEpoch!,
      generation: current.sessionGeneration!,
      account: current.me!.id,
    },
    lifetime.capture()
  )
  expect(replacement).not.toBeNull()
  expect(replacement).not.toBe(original)
})

it('reports the borrowed team during a real transient hop while the chat store stays on its home team', async () => {
  const { service } = await createNativeCommitTestHarness()
  const probe = service as unknown as {
    sessionToken: string
    me: ReturnType<typeof testSessionMe>
    authClient: unknown
    chatStoreTeamId(): string | null
    runWithTeamContext<T>(teamId: string, operation: (token: string) => Promise<T>): Promise<T>
  }
  probe.sessionToken = testSessionToken('team-a-fixture-token')
  probe.me = testSessionMe({ teamId: 'team-a' })
  probe.authClient = {
    switchTeam: vi.fn(async (_token: string, teamId: string) => ({
      token: testSessionToken(`${teamId}-fixture-token`),
      team: { id: teamId, name: teamId, role: 'member' },
    })),
    getMe: vi.fn(async (token: string) =>
      testSessionMe({
        teamId: token === testSessionToken('team-b-fixture-token') ? 'team-b' : 'team-a',
      })
    ),
  }
  const before = await service.getSessionState()
  const entered = deferred<void>()
  const release = deferred<void>()
  const hop = probe.runWithTeamContext('team-b', async () => {
    entered.resolve()
    await release.promise
  })
  try {
    await entered.promise
    const during = await service.getSessionState()
    expect(before.me?.teamId).toBe('team-a')
    expect(during.me?.teamId).toBe('team-b')
    expect(during.sessionGeneration).toBe(before.sessionGeneration)
    expect(during.sandboxUiSessionEpoch).toBe(before.sandboxUiSessionEpoch)
    expect(probe.chatStoreTeamId()).toBe('team-a')
  } finally {
    release.resolve()
    await hop
  }
  expect((await service.getSessionState()).me?.teamId).toBe('team-a')
})
