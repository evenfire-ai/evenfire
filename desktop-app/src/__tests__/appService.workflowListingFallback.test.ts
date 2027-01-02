import { describe, expect, it, vi } from 'vitest'
import { exitsTo } from '../../testSupport/sessionExits.js'
import { sessionUuid, testSessionToken } from '../../testSupport/sessionTokens.js'
import { AppService } from '../appService.js'

// passwordLogin refuses to run until the desktop runtime is configured.
vi.hoisted(() => {
  process.env.EXTERNAL_REST_API_BASE_URL = 'https://api.example.test'
  process.env.RPC_PROXY_BASE_URL = 'https://rpc.example.test'
})

vi.mock('electron', () => ({
  app: { isReady: vi.fn(() => false), getPath: vi.fn(() => '/tmp/clerum-desktop-test') },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  shell: { openExternal: vi.fn() },
}))
vi.mock('../chatStoreBinding.js', () => ({
  bindChatStoreForUser: vi.fn(),
  getChatStore: vi.fn(),
  unbindChatStore: vi.fn(),
}))

const sessionMe = (id: string, teamId: string | null) => ({
  id,
  email: `${id}@example.test`,
  name: id,
  picture: null,
  teamId,
  teamName: teamId,
  role: 'member',
})

function createService() {
  const tokenStore = {
    clearSessionToken: vi.fn().mockResolvedValue({ tokenLeft: false }),
    getSessionToken: vi.fn().mockResolvedValue(null),
    setSessionToken: vi.fn().mockResolvedValue(undefined),
  }
  const onSessionEnded = vi.fn()
  const service = new AppService({
    tokenStore: tokenStore as never,
    ...exitsTo(onSessionEnded),
  }) as any
  service.sessionToken = testSessionToken('token-a')
  service.me = sessionMe(sessionUuid('user-a'), 'team-a')
  service.beginWakeAuthTransition = () => () => undefined
  service.bindCurrentChatStore = vi.fn().mockResolvedValue(undefined)
  service.activateGfsAuthScope = vi.fn()
  service.suspendDesktopGfsUploadsForAuthBoundary = vi.fn().mockResolvedValue(undefined)
  return { service, tokenStore, onSessionEnded }
}

describe('AppService workflow listing fallback when the session is replaced (K4d-C04)', () => {
  const recipe = (name: string) => ({ metadata: { namespace: 'sandbox-recipes', name } })
  type TeamOutcome = 'error' | 'empty'
  const settleTeams = (
    outcome: TeamOutcome,
    settle: { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  ) =>
    outcome === 'error'
      ? settle.reject(new Error('teams unavailable'))
      : settle.resolve({ currentTeamId: 'team-a', items: [] })

  function listingService() {
    const built = createService()
    const { service } = built
    service.workflowTeamByKey.set('sandbox-recipes/a-old', 'team-a')
    service.authClient = {
      listTeams: vi.fn(),
      listWorkflows: vi.fn(),
      passwordLogin: vi.fn().mockResolvedValue({
        token: testSessionToken('token-b', { userId: 'user-b' }),
        me: sessionMe(sessionUuid('user-b'), 'team-c'),
      }),
    }
    // A login replaces A, and B's own listing publishes B's map.
    const replaceWithSessionB = async () => {
      await service.passwordLogin('user-a@example.test', 'synthetic-password')
      expect(service.sessionToken).toBe(testSessionToken('token-b', { userId: 'user-b' }))
      service.workflowTeamByKey.set('sandbox-recipes/b-own', 'team-c')
    }
    return { ...built, replaceWithSessionB }
  }

  it.each<TeamOutcome>(['error', 'empty'])(
    'rejects the fallback when B is installed before teams answer (%s)',
    async outcome => {
      const { service, replaceWithSessionB } = listingService()
      let teams!: { resolve: (value: unknown) => void; reject: (error: unknown) => void }
      service.authClient.listTeams.mockImplementation(
        () => new Promise((resolve, reject) => (teams = { resolve, reject }))
      )
      const listing = service.listWorkflows()
      listing.catch(() => undefined)
      await vi.waitFor(() => expect(service.authClient.listTeams).toHaveBeenCalledTimes(1))
      expect(service.authClient.listTeams).toHaveBeenCalledWith(testSessionToken('token-a'))

      await replaceWithSessionB()
      settleTeams(outcome, teams)

      // Liveness: the listing ran to the session check and rejected there.
      await expect(listing).rejects.toThrow('stale_auth_epoch')
      expect(service.authClient.listWorkflows).not.toHaveBeenCalled()
      expect([...service.workflowTeamByKey]).toEqual([['sandbox-recipes/b-own', 'team-c']])
    }
  )

  it.each<TeamOutcome>(['error', 'empty'])(
    'rejects the fallback result when B is installed while it is in flight (%s)',
    async outcome => {
      const { service, replaceWithSessionB } = listingService()
      service.authClient.listTeams.mockImplementation(
        () => new Promise((resolve, reject) => settleTeams(outcome, { resolve, reject }))
      )
      let releaseA!: () => void
      service.authClient.listWorkflows.mockImplementation(async () => {
        await new Promise<void>(resolve => (releaseA = resolve))
        return { items: [recipe('from-a')], count: 1 }
      })
      const listing = service.listWorkflows()
      listing.catch(() => undefined)
      // Liveness: the fallback dispatched A's request.
      await vi.waitFor(() => expect(service.authClient.listWorkflows).toHaveBeenCalledTimes(1))
      expect(service.authClient.listWorkflows).toHaveBeenCalledWith(testSessionToken('token-a'))

      await replaceWithSessionB()
      releaseA()

      await expect(listing).rejects.toThrow('stale_auth_epoch')
      expect(service.authClient.listWorkflows).toHaveBeenCalledTimes(1)
      expect([...service.workflowTeamByKey]).toEqual([['sandbox-recipes/b-own', 'team-c']])
    }
  )

  it.each<TeamOutcome>(['error', 'empty'])(
    'still returns the fallback list for the same session (%s)',
    async outcome => {
      const { service } = listingService()
      service.authClient.listTeams.mockImplementation(
        () => new Promise((resolve, reject) => settleTeams(outcome, { resolve, reject }))
      )
      service.authClient.listWorkflows.mockResolvedValue({ items: [recipe('from-a')], count: 1 })

      await expect(service.listWorkflows()).resolves.toEqual({
        items: [recipe('from-a')],
        count: 1,
      })
      expect(service.authClient.listWorkflows).toHaveBeenCalledWith(testSessionToken('token-a'))
      expect(service.workflowTeamByKey.size).toBe(0)
    }
  )
})
