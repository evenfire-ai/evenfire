import { afterEach, expect, it, vi } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../../testSupport/authTestFixtures.js'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
import { desktopQueryKeys } from '../../ui/src/hooks/domain/queryKeys'

afterEach(cleanupNativeCommitTestHarness)

it('delivers the real Main affordance projection through the existing scoped query observer', async () => {
  const { service } = await createNativeCommitTestHarness()
  service.sessionToken = testSessionToken('fixture-session-token')
  const held = vi.fn().mockResolvedValue({ held: [], isOperator: false })
  ;(service as unknown as { gfsClient: { affordances: typeof held } }).gfsClient = {
    affordances: held,
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: () => service.gfsAffordances('resource', 'main'),
    enabled: false,
  })
  const events: unknown[] = []
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if (event.type === 'updated' && event.action.type === 'success' && !event.action.manual)
      events.push(event.action.data)
  })
  const result = await observer.refetch()
  expect(held).toHaveBeenCalledWith('resource', testSessionToken('fixture-session-token'), 'main')
  expect(result.data).toEqual({
    held: [],
    canDelegate: false,
    grantableBits: [],
    canCreateShare: false,
  })
  expect(events).toEqual([result.data])
  unsubscribe()
})

it('shows a delayed old-token result remains on its original scoped query key', async () => {
  const { service } = await createNativeCommitTestHarness()
  service.sessionToken = testSessionToken('fixture-old-token')
  let release!: (value: { held: string[]; isOperator: boolean }) => void
  const held = vi.fn(
    () =>
      new Promise<{ held: string[]; isOperator: boolean }>(resolve => {
        release = resolve
      })
  )
  ;(service as unknown as { gfsClient: { affordances: typeof held } }).gfsClient = {
    affordances: held,
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const oldKey = desktopQueryKeys.gfsAffordances('old-scope', 'resource', 'main', 1)
  const currentKey = desktopQueryKeys.gfsAffordances('new-scope', 'resource', 'main', 2)
  const observer = new QueryObserver(client, {
    queryKey: oldKey,
    queryFn: () => service.gfsAffordances('resource', 'main'),
    enabled: false,
  })
  const fetch = observer.refetch()
  expect(held).toHaveBeenCalledWith('resource', testSessionToken('fixture-old-token'), 'main')
  service.sessionToken = testSessionToken('fixture-new-token')
  release({ held: [], isOperator: false })
  const result = await fetch
  expect(result.data?.held).toEqual([])
  expect(client.getQueryData(oldKey)).toEqual(result.data)
  expect(client.getQueryData(currentKey)).toBeUndefined()
})

it('shows a renderer-keyed query can execute after Main switches token', async () => {
  const { service } = await createNativeCommitTestHarness()
  service.sessionToken = testSessionToken('fixture-old-token')
  const held = vi.fn(async (_resource: string, token: string) => ({
    held: token === testSessionToken('fixture-new-token') ? [] : ['read'],
    isOperator: false,
  }))
  ;(service as unknown as { gfsClient: { affordances: typeof held } }).gfsClient = {
    affordances: held,
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rendererOldKey = desktopQueryKeys.gfsAffordances('old-scope', 'resource', 'main', 1)
  let deliverIpc!: () => void
  const ipcGate = new Promise<void>(resolve => {
    deliverIpc = resolve
  })
  const observer = new QueryObserver(client, {
    queryKey: rendererOldKey,
    queryFn: async () => {
      await ipcGate
      return service.gfsAffordances('resource', 'main')
    },
    enabled: false,
  })
  const pending = observer.refetch()
  service.sessionToken = testSessionToken('fixture-new-token')
  deliverIpc()
  const result = await pending
  expect(held).toHaveBeenCalledWith('resource', testSessionToken('fixture-new-token'), 'main')
  expect(result.data?.held).toEqual([])
  expect(client.getQueryData(rendererOldKey)).toEqual(result.data)
})

it('shows a real transient team hop can deliver hop-team bits under the unchanged home query key', async () => {
  const { service } = await createNativeCommitTestHarness()
  const probe = service as unknown as {
    sessionToken: string
    me: ReturnType<typeof testSessionMe>
    authClient: unknown
    runWithTeamContext<T>(teamId: string, work: (token: string) => Promise<T>): Promise<T>
    gfsClient: unknown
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
  const held = vi.fn(async (_resource: string, token: string) => ({
    held: token === testSessionToken('team-b-fixture-token') ? [] : ['read'],
    isOperator: false,
  }))
  probe.gfsClient = { affordances: held }
  const initialGeneration = service.getSessionGeneration()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const homeKey = desktopQueryKeys.gfsAffordances(
    'home-scope',
    'resource',
    'main',
    initialGeneration
  )
  const observer = new QueryObserver(client, {
    queryKey: homeKey,
    queryFn: () => service.gfsAffordances('resource', 'main'),
    enabled: false,
  })
  const deliveries: unknown[] = []
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if (event.type === 'updated' && event.action.type === 'success' && !event.action.manual)
      deliveries.push(event.action.data)
  })
  held.mockResolvedValueOnce({ held: [], isOperator: false })
  const genuineHomeDenial = (await observer.refetch()).data
  expect(held).toHaveBeenCalledWith('resource', testSessionToken('team-a-fixture-token'), 'main')
  const started = deferred<void>()
  const finish = deferred<void>()
  const hop = probe.runWithTeamContext('team-b', async () => {
    started.resolve()
    await finish.promise
  })
  await started.promise
  expect(service.getSessionGeneration()).toBe(initialGeneration)
  const result = await observer.refetch()
  expect(held).toHaveBeenCalledWith('resource', testSessionToken('team-b-fixture-token'), 'main')
  expect(result.data?.held).toEqual([])
  expect(result.data).toEqual(genuineHomeDenial)
  expect(deliveries).toEqual([genuineHomeDenial, genuineHomeDenial])
  expect(client.getQueryData(homeKey)).toEqual(result.data)
  expect(service.getSessionGeneration()).toBe(initialGeneration)
  finish.resolve()
  await hop
  unsubscribe()
})
