import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../../testSupport/authTestFixtures.js'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
import type { EditorRequestReceipt, EditorWorkspaceFence } from '../gfs/editorAuthority.js'

afterEach(async () => {
  vi.unstubAllGlobals()
  await cleanupNativeCommitTestHarness()
})

async function setup(sessionToken: (label: string) => string = testSessionToken) {
  const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
  const probe = service as unknown as {
    sessionToken: string | null
    me: ReturnType<typeof testSessionMe> | null
    sandboxUiSessionEpoch: number
    gfsTransientTeamHopDepth: number
    chatStoreHomeTeamId: string | null
    captureEditorReceipt(
      fence: EditorWorkspaceFence,
      current: () => boolean
    ): EditorRequestReceipt | null
    editorReceiptMatches(receipt: EditorRequestReceipt): boolean
    sessionGeneration: number
    withNativeAuthEnvironmentCommit<T>(work: () => Promise<T>): Promise<T>
    runWithTeamContext<T>(teamId: string, work: (token: string) => Promise<T>): Promise<T>
    authClient: unknown
    runEditorRead<T>(
      receipt: EditorRequestReceipt,
      deadline: number,
      work: (token: string, signal: AbortSignal) => Promise<T>
    ): Promise<unknown>
    runEditorSave<T>(
      receipt: EditorRequestReceipt,
      deadline: number,
      work: (token: string, signal: AbortSignal) => Promise<T>
    ): Promise<unknown>
  }
  probe.sessionToken = sessionToken('fixture-token')
  probe.me = testSessionMe({ teamId: 'team-a' })
  const workspace: EditorWorkspaceFence = {
    rendererDocumentId: 'fixture-document',
    workspaceIncarnation: 'fixture-workspace',
    sandboxUiSessionEpoch: probe.sandboxUiSessionEpoch,
    accountId: probe.me.id,
    birthSessionGeneration: 0,
    editorService: {
      environmentKey: runtimeConfig.getActiveEnvKey(),
      restRouteBase: restA,
      configuredRpcOrigin: new URL(runtimeConfig.config.rpcProxyBaseUrl).origin,
    },
  }
  return { service, probe, workspace, runtimeConfig }
}

/**
 * The refusal that is evidence by itself. A 401 is not: the session is asked about first, and one
 * that is over leaves no receipt to match.
 */
const retiredResponse = () =>
  new Response(JSON.stringify({ error: 'desktop_user_retired' }), { status: 403 })

it('retains the legacy resolve error while projecting only current original-route authority evidence', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
  const uri = `gfs://main/${'a'.repeat(32)}`
  const makeResponse = (redirected = false) => {
    const response = new Response(JSON.stringify({ error: 'desktop_user_retired' }), {
      status: 403,
    })
    Object.defineProperties(response, {
      url: {
        value: `${workspace.editorService.restRouteBase}/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`,
      },
      redirected: { value: redirected },
    })
    return response
  }
  const fetcher = vi.fn().mockImplementation(async () => makeResponse())
  vi.stubGlobal('fetch', fetcher)
  let legacyMessage = ''
  try {
    await service.resolveGfsUri(uri)
  } catch (error) {
    legacyMessage = (error as Error).message
  }
  expect(legacyMessage).toContain('desktop_user_retired')
  const result = await service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
  expect(result).toEqual({
    legacy: { kind: 'error', message: legacyMessage },
    editorEvidence: 'session_expired',
  })
  fetcher.mockImplementation(async () => makeResponse(true))
  expect(
    (await service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)).editorEvidence
  ).toBeNull()
  probe.sessionGeneration += 1
  expect(
    (
      await service.resolveGfsUriWithEditorEvidence(
        uri,
        { ...workspace, accountId: 'other' },
        () => true
      )
    ).editorEvidence
  ).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(4)
})

it('withholds preview evidence for lookalike errors and authority changes while a response is pending', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
  const uri = `gfs://main/${'a'.repeat(32)}`
  const url = `${workspace.editorService.restRouteBase}/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`
  const response = (status: number, body: unknown) => {
    const value = new Response(JSON.stringify(body), { status })
    Object.defineProperty(value, 'url', { value: url })
    return value
  }
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      response(403, { error: 'not_forbidden', message: 'desktop_user_retired' })
    )
  vi.stubGlobal('fetch', fetcher)
  const lookalike = await service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
  expect(lookalike.legacy).toMatchObject({ kind: 'error' })
  expect(lookalike.editorEvidence).toBeNull()
  const pending = deferred<Response>()
  fetcher.mockReturnValueOnce(pending.promise)
  const result = service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
  probe.sessionGeneration += 1
  pending.resolve(response(403, { error: 'desktop_user_retired' }))
  expect((await result).editorEvidence).toBeNull()
  fetcher.mockResolvedValueOnce(response(403, { error: 'desktop_user_retired' }))
  expect(
    (await service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)).editorEvidence
  ).toBe('session_expired')
  expect(fetcher).toHaveBeenCalledTimes(3)
})

it('preserves a successful legacy resource and declines evidence for a replaced document', async () => {
  const { service, workspace } = await setup(testSessionToken)
  const uri = `gfs://main/${'a'.repeat(32)}`
  const url = `${workspace.editorService.restRouteBase}/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`
  const response = (status: number, value: unknown) => {
    const result = new Response(JSON.stringify(value), { status })
    Object.defineProperty(result, 'url', { value: url })
    return result
  }
  const { toView } = await import('../../../gfs-controller/src/api/read.js')
  const resource = toView({
    resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    drive: 'main',
    parentResourceId: null,
    name: 'fixture.txt',
    kind: 'file',
    pathCache: '/fixture.txt',
    version: 1,
    bytes: 0,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  const fetcher = vi
    .fn()
    .mockImplementationOnce(async () => response(200, { ok: true, data: resource }))
    .mockImplementationOnce(async () => response(200, { ok: true, data: resource }))
  vi.stubGlobal('fetch', fetcher)
  const baseline = await service.resolveGfsUri(uri)
  expect(await service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)).toEqual({
    legacy: { kind: 'resolved', resource: baseline },
    editorEvidence: null,
  })
  const pending = deferred<Response>()
  fetcher.mockReturnValueOnce(pending.promise)
  let current = true
  const result = service.resolveGfsUriWithEditorEvidence(uri, workspace, () => current)
  current = false
  pending.resolve(response(403, { error: 'gfs_operator_link_invalid' }))
  expect((await result).editorEvidence).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(3)
})

it('does not treat a preview request started with a borrowed team token as committed authority', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
  const uri = `gfs://main/${'a'.repeat(32)}`
  const pending = deferred<Response>()
  const fetcher = vi.fn(() => pending.promise)
  vi.stubGlobal('fetch', fetcher)
  probe.chatStoreHomeTeamId = 'team-a'
  probe.gfsTransientTeamHopDepth = 1
  probe.me = testSessionMe({ teamId: 'team-b' })
  const result = service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
  probe.me = testSessionMe({ teamId: 'team-a' })
  probe.gfsTransientTeamHopDepth = 0
  const response = retiredResponse()
  Object.defineProperty(response, 'url', {
    value: `${workspace.editorService.restRouteBase}/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`,
  })
  pending.resolve(response)
  expect((await result).editorEvidence).toBeNull()
  expect(fetcher).toHaveBeenCalledOnce()
})

it('returns the legacy preview denial promptly while a temporary team hop is active', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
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
  const uri = `gfs://main/${'a'.repeat(32)}`
  const wire = deferred<Response>()
  const fetcher = vi.fn(() => wire.promise)
  vi.stubGlobal('fetch', fetcher)
  const pending = service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
  expect(fetcher).toHaveBeenCalledOnce()
  const entered = deferred<void>()
  const release = deferred<void>()
  const hop = probe.runWithTeamContext('team-b', async () => {
    entered.resolve()
    await release.promise
  })
  await entered.promise
  const denied = retiredResponse()
  Object.defineProperty(denied, 'url', {
    value: `${workspace.editorService.restRouteBase}/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`,
  })
  wire.resolve(denied)
  const result = await pending
  expect(result.legacy).toMatchObject({
    kind: 'error',
    message: expect.stringContaining('httpStatus=403'),
  })
  expect(result.editorEvidence).toBeNull()
  release.resolve()
  await hop
  expect(fetcher).toHaveBeenCalledOnce()
})

it('does not issue editor expiry evidence for a borrowed token installed before its team identity', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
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
  const persisted = deferred<void>()
  const release = deferred<void>()
  service.tokenStore.setSessionToken.mockImplementation(async (token: string) => {
    if (token === testSessionToken('team-b-fixture-token')) {
      persisted.resolve()
      await release.promise
    }
  })
  const hop = probe.runWithTeamContext('team-b', async () => undefined)
  await persisted.promise
  expect(probe.me?.teamId).toBe('team-a')
  expect(probe.sessionToken).toBe(testSessionToken('team-b-fixture-token'))
  const uri = `gfs://main/${'a'.repeat(32)}`
  const wire = deferred<Response>()
  const fetcher = vi.fn((_url: string | URL | Request, _init?: RequestInit) => wire.promise)
  vi.stubGlobal('fetch', fetcher)
  const pending = service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
  expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({
    authorization: `Bearer ${testSessionToken('team-b-fixture-token')}`,
  })
  release.resolve()
  await hop
  const denied = retiredResponse()
  Object.defineProperty(denied, 'url', {
    value: `${workspace.editorService.restRouteBase}/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`,
  })
  wire.resolve(denied)
  const result = await pending
  expect(result.legacy).toMatchObject({
    kind: 'error',
    message: expect.stringContaining('httpStatus=403'),
  })
  expect(result.editorEvidence).toBeNull()
  expect(fetcher).toHaveBeenCalledOnce()
})

it('withholds an earlier preview denial while a borrowed token is installed before the team identity', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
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
  const uri = `gfs://main/${'a'.repeat(32)}`
  const wire = deferred<Response>()
  const fetcher = vi.fn(() => wire.promise)
  vi.stubGlobal('fetch', fetcher)
  const pending = service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
  const persisted = deferred<void>()
  const release = deferred<void>()
  service.tokenStore.setSessionToken.mockImplementation(async (token: string) => {
    if (token === testSessionToken('team-b-fixture-token')) {
      persisted.resolve()
      await release.promise
    }
  })
  const hop = probe.runWithTeamContext('team-b', async () => undefined)
  await persisted.promise
  expect(probe.me?.teamId).toBe('team-a')
  expect(probe.sessionToken).toBe(testSessionToken('team-b-fixture-token'))
  const denied = retiredResponse()
  Object.defineProperty(denied, 'url', {
    value: `${workspace.editorService.restRouteBase}/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`,
  })
  wire.resolve(denied)
  try {
    const result = await pending
    expect(result.editorEvidence).toBeNull()
    expect(result.legacy).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('httpStatus=403'),
    })
    expect(fetcher).toHaveBeenCalledOnce()
  } finally {
    release.resolve()
    await hop
  }
})

it('accepts current preview expiry while a later deliberate team switch is only queued', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
  probe.authClient = {
    switchTeam: vi.fn(async (_token: string, teamId: string) => ({
      token: testSessionToken(`${teamId}-fixture-token`),
      team: { id: teamId, name: teamId, role: 'member' },
    })),
    getMe: vi.fn(async () => testSessionMe({ teamId: 'team-b' })),
  }
  const uri = `gfs://main/${'a'.repeat(32)}`
  const wire = deferred<Response>()
  const fetcher = vi.fn(() => wire.promise)
  vi.stubGlobal('fetch', fetcher)
  const pending = service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
  expect(fetcher).toHaveBeenCalledOnce()
  const gate = deferred<void>()
  const held = probe.withNativeAuthEnvironmentCommit(() => gate.promise)
  const switched = (
    service as unknown as { switchTeam(teamId: string): Promise<unknown> }
  ).switchTeam('team-b')
  expect(probe.gfsTransientTeamHopDepth).toBeGreaterThan(0)
  expect(probe.sessionToken).toBe(testSessionToken('fixture-token'))
  const denied = retiredResponse()
  Object.defineProperty(denied, 'url', {
    value: `${workspace.editorService.restRouteBase}/api/v1/me/gfs/resolve?uri=${encodeURIComponent(uri)}`,
  })
  wire.resolve(denied)
  try {
    const result = await pending
    expect(result.legacy).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('httpStatus=403'),
    })
    expect(result.editorEvidence).toBe('session_expired')
  } finally {
    gate.resolve()
    await held
    await switched
  }
})

it('accepts preview expiry when the resolve starts after a switch queues but before it owns the transition', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
  probe.authClient = {
    switchTeam: vi.fn(async (_token: string, teamId: string) => ({
      token: testSessionToken(`${teamId}-fixture-token`),
      team: { id: teamId, name: teamId, role: 'member' },
    })),
    getMe: vi.fn(async () => testSessionMe({ teamId: 'team-b' })),
  }
  const gate = deferred<void>()
  const held = probe.withNativeAuthEnvironmentCommit(() => gate.promise)
  const switched = (
    service as unknown as { switchTeam(teamId: string): Promise<unknown> }
  ).switchTeam('team-b')
  expect(probe.gfsTransientTeamHopDepth).toBeGreaterThan(0)
  expect(probe.sessionToken).toBe(testSessionToken('fixture-token'))
  expect(probe.captureEditorReceipt(workspace, () => true)).toBeNull()
  const uri = `gfs://main/${'a'.repeat(32)}`
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const response = retiredResponse()
    Object.defineProperty(response, 'url', { value: String(url) })
    return response
  })
  vi.stubGlobal('fetch', fetcher)
  try {
    const result = await service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
    expect(result.legacy).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('httpStatus=403'),
    })
    expect(result.editorEvidence).toBe('session_expired')
    expect(fetcher).toHaveBeenCalledOnce()
  } finally {
    gate.resolve()
    await held
    await switched
  }
})

it('withholds preview evidence while a deliberate switch is still fencing uploads', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
  probe.authClient = {
    switchTeam: vi.fn(async (_token: string, teamId: string) => ({
      token: testSessionToken(`${teamId}-fixture-token`),
      team: { id: teamId, name: teamId, role: 'member' },
    })),
    getMe: vi.fn(async () => testSessionMe({ teamId: 'team-b' })),
  }
  const entered = deferred<void>()
  const release = deferred<void>()
  const internals = service as unknown as {
    suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void>
  }
  vi.spyOn(internals, 'suspendDesktopGfsUploadsForAuthBoundary').mockImplementation(async () => {
    entered.resolve()
    await release.promise
  })
  const switched = (
    service as unknown as { switchTeam(teamId: string): Promise<unknown> }
  ).switchTeam('team-b')
  await entered.promise
  expect(probe.me?.teamId).toBe('team-b')
  const uri = `gfs://main/${'a'.repeat(32)}`
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const response = retiredResponse()
    Object.defineProperty(response, 'url', { value: String(url) })
    return response
  })
  vi.stubGlobal('fetch', fetcher)
  try {
    const result = await service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
    expect(result.legacy).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('httpStatus=403'),
    })
    expect(result.editorEvidence).toBeNull()
    expect(fetcher).toHaveBeenCalledOnce()
  } finally {
    release.resolve()
    await switched
  }
})

it('releases transition evidence fencing after a switch fails before issuing a token', async () => {
  const { service, probe, workspace } = await setup(testSessionToken)
  probe.authClient = { switchTeam: vi.fn().mockRejectedValue(new Error('fixture-switch-failure')) }
  await expect(
    (service as unknown as { switchTeam(teamId: string): Promise<unknown> }).switchTeam('team-b')
  ).rejects.toThrow('fixture-switch-failure')
  expect(probe.sessionToken).toBe(testSessionToken('fixture-token'))
  expect(probe.me?.teamId).toBe('team-a')
  const uri = `gfs://main/${'a'.repeat(32)}`
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const response = retiredResponse()
    Object.defineProperty(response, 'url', { value: String(url) })
    return response
  })
  vi.stubGlobal('fetch', fetcher)
  const result = await service.resolveGfsUriWithEditorEvidence(uri, workspace, () => true)
  expect(result.editorEvidence).toBe('session_expired')
  expect(result.legacy).toMatchObject({
    kind: 'error',
    message: expect.stringContaining('httpStatus=403'),
  })
  expect(fetcher).toHaveBeenCalledOnce()
})

describe('editor receipt authority', () => {
  it('captures current Main authority for a matching workspace', async () => {
    const { probe, workspace } = await setup()
    const current = vi.fn(() => true)
    const receipt = probe.captureEditorReceipt(workspace, current)
    expect(current).toHaveBeenCalledOnce()
    expect(receipt).toMatchObject({ workspace, committedTeamId: 'team-a', sessionGeneration: 0 })
    expect(receipt).not.toHaveProperty('token')
  })

  it('rejects stale documents, principals, lifetimes, and route prefixes', async () => {
    const { probe, workspace } = await setup()
    expect(probe.captureEditorReceipt(workspace, () => false)).toBeNull()
    expect(probe.captureEditorReceipt({ ...workspace, accountId: 'other' }, () => true)).toBeNull()
    expect(
      probe.captureEditorReceipt(
        { ...workspace, sandboxUiSessionEpoch: workspace.sandboxUiSessionEpoch + 1 },
        () => true
      )
    ).toBeNull()
    expect(
      probe.captureEditorReceipt(
        {
          ...workspace,
          editorService: {
            ...workspace.editorService,
            restRouteBase: `${workspace.editorService.restRouteBase}#other`,
          },
        },
        () => true
      )
    ).toBeNull()
  })

  it('fences byte-distinct REST prefixes even when URL serialization makes them equal', async () => {
    const { probe, workspace, runtimeConfig } = await setup()
    const original = runtimeConfig.config.externalRestApiBaseUrl
    const equivalent = `${original}:443`
    expect(new URL(equivalent).href).toBe(new URL(original).href)
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const heldRead = deferred<string>()
    const read = vi.fn(() => heldRead.promise)
    const pendingRead = probe.runEditorRead(receipt, performance.now() + 10000, read)
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
    const heldSave = deferred<string>()
    const save = vi.fn(() => heldSave.promise)
    const pendingSave = probe.runEditorSave(receipt, performance.now() + 10000, save)
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
    runtimeConfig.config.externalRestApiBaseUrl = equivalent
    expect(runtimeConfig.getActiveEnvKey()).toBe(workspace.editorService.environmentKey)
    expect(probe.captureEditorReceipt(workspace, () => true)).toBeNull()
    const staleDispatch = vi.fn(async () => 'unexpected')
    await expect(
      probe.runEditorRead(receipt, performance.now() + 10000, staleDispatch)
    ).resolves.toEqual({ kind: 'no_launch' })
    heldRead.resolve('old read')
    heldSave.resolve('old save')
    await expect(pendingRead).resolves.toEqual({ kind: 'stale' })
    await expect(pendingSave).resolves.toEqual({ kind: 'stale' })
    expect(staleDispatch).not.toHaveBeenCalled()
  })

  it.each(['receipt', 'dispatch', 'read-result', 'save-result'] as const)(
    'enforces the exact REST prefix at the %s seam',
    async phase => {
      const { probe, workspace, runtimeConfig } = await setup()
      const receipt = probe.captureEditorReceipt(workspace, () => true)!
      expect(receipt).not.toBeNull()
      const baseline = vi.fn(async () => 'baseline')
      await expect(
        probe.runEditorRead(receipt, performance.now() + 10000, baseline)
      ).resolves.toEqual({ kind: 'settled', outcome: { status: 'fulfilled', value: 'baseline' } })
      expect(baseline).toHaveBeenCalledOnce()
      const response = deferred<string>()
      const dispatch = vi.fn(() => response.promise)
      let pending: Promise<unknown> | undefined
      if (phase === 'read-result' || phase === 'save-result') {
        pending =
          phase === 'read-result'
            ? probe.runEditorRead(receipt, performance.now() + 10000, dispatch)
            : probe.runEditorSave(receipt, performance.now() + 10000, dispatch)
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
      }
      const original = runtimeConfig.config.externalRestApiBaseUrl
      runtimeConfig.config.externalRestApiBaseUrl = `${original}:443`
      expect(new URL(original).href).toBe(new URL(runtimeConfig.config.externalRestApiBaseUrl).href)
      expect(runtimeConfig.getActiveEnvKey()).toBe(workspace.editorService.environmentKey)
      if (phase === 'receipt') expect(probe.captureEditorReceipt(workspace, () => true)).toBeNull()
      if (phase === 'dispatch') {
        const staleDispatch = vi.fn(async () => 'unexpected')
        await expect(
          probe.runEditorRead(receipt, performance.now() + 10000, staleDispatch)
        ).resolves.toEqual({ kind: 'no_launch' })
        expect(staleDispatch).not.toHaveBeenCalled()
      }
      if (pending) {
        response.resolve('old-result')
        await expect(pending).resolves.toEqual({ kind: 'stale' })
      }
    }
  )

  it('rechecks actual authority at the owner turn without treating a later hop marker as a change', async () => {
    const { probe, workspace } = await setup()
    let documentCurrent = true
    const receipt = probe.captureEditorReceipt(workspace, () => documentCurrent)!
    expect(probe.editorReceiptMatches(receipt)).toBe(true)
    probe.gfsTransientTeamHopDepth = 1
    expect(probe.editorReceiptMatches(receipt)).toBe(true)
    probe.sessionGeneration += 1
    expect(probe.editorReceiptMatches(receipt)).toBe(false)
    probe.sessionGeneration -= 1
    probe.me = testSessionMe({ teamId: 'different' })
    expect(probe.editorReceiptMatches(receipt)).toBe(false)
    probe.me = testSessionMe({ teamId: 'team-a' })
    probe.sandboxUiSessionEpoch += 1
    expect(probe.editorReceiptMatches(receipt)).toBe(false)
    probe.sandboxUiSessionEpoch -= 1
    documentCurrent = false
    expect(probe.editorReceiptMatches(receipt)).toBe(false)
  })

  it('waits for a real transient team hop and dispatches with the restored credential', async () => {
    const { probe, workspace } = await setup()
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
    const entered = deferred<void>()
    const release = deferred<void>()
    const hop = probe.runWithTeamContext('team-b', async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const receipt = probe.captureEditorReceipt(workspace, () => true)
    expect(receipt).not.toBeNull()
    expect(receipt?.committedTeamId).toBe('team-a')
    const dispatch = vi.fn(async (token: string) => token)
    const pending = probe.runEditorRead(receipt!, performance.now() + 10000, dispatch)
    expect(dispatch).not.toHaveBeenCalled()
    release.resolve()
    await hop
    await expect(pending).resolves.toEqual({
      kind: 'settled',
      outcome: { status: 'fulfilled', value: testSessionToken('team-a-fixture-token') },
    })
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('defers read classification during a real borrowed-team scope and accepts after restoration', async () => {
    const { probe, workspace } = await setup()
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
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const wire = deferred<string>()
    const dispatch = vi.fn(() => wire.promise)
    const pending = probe.runEditorRead(receipt, performance.now() + 10000, dispatch)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    const entered = deferred<void>()
    const release = deferred<void>()
    const hop = probe.runWithTeamContext('team-b', async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    wire.resolve('value')
    let published = false
    void pending.then(() => {
      published = true
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(published).toBe(false)
    release.resolve()
    await hop
    await expect(pending).resolves.toEqual({
      kind: 'settled',
      outcome: { status: 'fulfilled', value: 'value' },
    })
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it.each(['before-issuance', 'after-issuance'] as const)(
    'withholds a read after actual team restoration fails %s',
    async failure => {
      const { probe, workspace } = await setup()
      const switchTeam = vi.fn(async (_token: string, teamId: string) => {
        if (teamId === 'team-a' && failure === 'before-issuance')
          throw new Error('fixture-restore-failure')
        return {
          token: testSessionToken(`${teamId}-fixture-token`),
          team: { id: teamId, name: teamId, role: 'member' },
        }
      })
      const getMe = vi.fn(async (token: string) => {
        if (token === testSessionToken('team-a-fixture-token') && failure === 'after-issuance')
          throw new Error('fixture-restore-failure')
        return testSessionMe({
          teamId: token === testSessionToken('team-b-fixture-token') ? 'team-b' : 'team-a',
        })
      })
      probe.authClient = { switchTeam, getMe }
      const receipt = probe.captureEditorReceipt(workspace, () => true)!
      const wire = deferred<string>()
      const dispatch = vi.fn(() => wire.promise)
      const pending = probe.runEditorRead(receipt, performance.now() + 10000, dispatch)
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
      const hop = probe.runWithTeamContext('team-b', async () => {
        wire.resolve('old-value')
      })
      await expect(hop).rejects.toThrow('fixture-restore-failure')
      await expect(pending).resolves.toEqual({ kind: 'stale' })
      expect(dispatch).toHaveBeenCalledOnce()
      expect(switchTeam).toHaveBeenCalledTimes(2)
    }
  )

  it('does not dispatch after a queued authority change', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const gate = deferred<void>()
    const held = probe.withNativeAuthEnvironmentCommit(() => gate.promise)
    const change = probe.withNativeAuthEnvironmentCommit(async () => {
      probe.sessionGeneration += 1
    })
    const dispatch = vi.fn(async () => 'value')
    const pending = probe.runEditorRead(receipt, performance.now() + 10000, dispatch)
    gate.resolve()
    await held
    await change
    await expect(pending).resolves.toEqual({ kind: 'no_launch' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('terminates at the original deadline while waiting for the owner before dispatch', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const gate = deferred<void>()
    const held = probe.withNativeAuthEnvironmentCommit(() => gate.promise)
    const dispatch = vi.fn(async () => 'value')
    const pending = probe.runEditorRead(receipt, performance.now() + 30, dispatch)
    try {
      await expect(
        Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('hung'), 150))])
      ).resolves.toEqual({ kind: 'no_launch' })
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await held
    }
    await probe.withNativeAuthEnvironmentCommit(async () => undefined)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('terminates at the original deadline while waiting for the result classification owner', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const wire = deferred<string>()
    const dispatch = vi.fn(() => wire.promise)
    const pending = probe.runEditorRead(receipt, performance.now() + 80, dispatch)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    const gate = deferred<void>()
    const held = probe.withNativeAuthEnvironmentCommit(() => gate.promise)
    wire.resolve('value')
    try {
      await expect(
        Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('hung'), 200))])
      ).resolves.toEqual({ kind: 'expired' })
    } finally {
      gate.resolve()
      await held
    }
  })

  it('returns unknown for a dispatched save whose classification owner exceeds the deadline', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const wire = deferred<string>()
    const dispatch = vi.fn(() => wire.promise)
    const pending = probe.runEditorSave(receipt, performance.now() + 80, dispatch)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    const gate = deferred<void>()
    const held = probe.withNativeAuthEnvironmentCommit(() => gate.promise)
    wire.resolve('value')
    try {
      await expect(
        Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('hung'), 200))])
      ).resolves.toEqual({ kind: 'unknown' })
    } finally {
      gate.resolve()
      await held
    }
  })

  it.each(['upload-state', 'token-clear'] as const)(
    'fences an old Save and permits a fresh one after logout fails at %s',
    async fault => {
      const { service, probe, workspace } = await setup()
      const internals = service as unknown as {
        updateDesktopGfsUploadState: (...args: never[]) => Promise<unknown>
      }
      if (fault === 'upload-state')
        vi.spyOn(internals, 'updateDesktopGfsUploadState').mockRejectedValue(
          new Error('fixture-write-failure')
        )
      else
        service.tokenStore.clearSessionToken.mockRejectedValue(new Error('fixture-clear-failure'))
      const { toView } = await import('../../../gfs-controller/src/api/read.js')
      const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      const saved = toView({
        resourceId,
        drive: 'main',
        parentResourceId: null,
        name: 'note.txt',
        kind: 'file',
        pathCache: '/note.txt',
        version: 1,
        bytes: 3,
        blobKey: null,
        contentSha256: null,
        deletedAt: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
      const fetcher = vi.fn(async (url: string | URL | Request) => {
        const response = new Response(JSON.stringify({ ok: true, data: saved }), { status: 200 })
        Object.defineProperty(response, 'url', { value: String(url) })
        return response
      })
      vi.stubGlobal('fetch', fetcher)
      const input = {
        workspace,
        entryIncarnation: 'fixture-entry',
        requestId: 'fixture-request',
        drive: 'main',
        resourceId,
        remainingMs: 10000,
        wallCutoffMs: Date.now() + 10000,
        text: 'abc',
        codec: { bom: false, newline: 'lf' as const },
        ifMatch: 0,
      }
      const gate = deferred<void>()
      const held = probe.withNativeAuthEnvironmentCommit(() => gate.promise)
      const logout = service.logout().then(
        () => 'unexpected-success',
        error => (error as Error).message
      )
      const stale = service.saveEditorFile(input, () => true)
      gate.resolve()
      await held
      expect(await logout).toBe(
        fault === 'upload-state' ? 'fixture-write-failure' : 'fixture-clear-failure'
      )
      await expect(stale).resolves.toEqual({ kind: 'no_launch' })
      expect(fetcher).not.toHaveBeenCalled()
      await expect(
        service.saveEditorFile({ ...input, requestId: 'fresh-request' }, () => true)
      ).resolves.toEqual({ kind: 'saved', version: 1, authorityTupleCurrent: true })
      expect(fetcher).toHaveBeenCalledOnce()
      expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
        headers: expect.objectContaining({
          authorization: `Bearer ${testSessionToken('fixture-token')}`,
        }),
      })
    }
  )

  it('releases the owner during a read and withholds a stale result', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const gate = deferred<string>()
    const dispatch = vi.fn(() => gate.promise)
    const pending = probe.runEditorRead(receipt, performance.now() + 10000, dispatch)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    await probe.withNativeAuthEnvironmentCommit(async () => {
      probe.sandboxUiSessionEpoch += 1
    })
    gate.resolve('private result')
    await expect(pending).resolves.toEqual({ kind: 'stale' })
  })

  it('dispatches once with the current token and returns a current result', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    probe.gfsTransientTeamHopDepth = 1 // A later queued switch has not changed committed state.
    const dispatch = vi.fn(async (_token: string, _signal: AbortSignal) => 'value')
    await expect(
      probe.runEditorRead(receipt, performance.now() + 10000, dispatch)
    ).resolves.toEqual({
      kind: 'settled',
      outcome: { status: 'fulfilled', value: 'value' },
    })
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls[0]?.[0]).toBe(testSessionToken('fixture-token'))
  })

  it('expires a stalled read even if its transport ignores abort', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const dispatch = vi.fn((_token: string, _signal: AbortSignal) => new Promise<string>(() => {}))
    await expect(probe.runEditorRead(receipt, performance.now() + 30, dispatch)).resolves.toEqual({
      kind: 'expired',
    })
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls[0]?.[1].aborted).toBe(true)
  })

  it('caps an admitted observation at five minutes even when the upload timeout is larger', async () => {
    const { service, workspace, runtimeConfig } = await setup()
    runtimeConfig.config.gfsUploadTimeoutMs = 600000
    vi.useFakeTimers()
    try {
      const fetcher = vi.fn(() => new Promise<Response>(() => {}))
      vi.stubGlobal('fetch', fetcher)
      const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      const input = {
        workspace,
        entryIncarnation: 'fixture-entry',
        requestId: 'fixture-request',
        drive: 'main',
        resourceId,
        uri: `gfs://main/${'a'.repeat(32)}`,
        remainingMs: 600000,
        wallCutoffMs: Date.now() + 600000,
      }
      const pending = service.readEditorFile(input, () => true)
      await vi.advanceTimersByTimeAsync(300001)
      expect(fetcher).toHaveBeenCalledOnce()
      await expect(Promise.race([pending, Promise.resolve('not-settled')])).resolves.toEqual({
        kind: 'expired',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['resolve', 'headers', 'body', 'trickle'] as const)(
    'expires and aborts one admitted observation while %s is stalled',
    async stage => {
      const { service, workspace } = await setup()
      const { toView } = await import('../../../gfs-controller/src/api/read.js')
      const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      const resource = toView({
        resourceId,
        drive: 'main',
        parentResourceId: null,
        name: 'note.txt',
        kind: 'file',
        pathCache: '/note.txt',
        version: 2,
        bytes: 11,
        blobKey: null,
        contentSha256: null,
        deletedAt: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
      vi.useFakeTimers()
      let dispatchedSignal: AbortSignal | null | undefined
      let interval: ReturnType<typeof setInterval> | undefined
      let chunks = 0
      try {
        const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url).includes('/resolve?')) {
            if (stage === 'resolve') {
              dispatchedSignal = init?.signal
              return new Promise<Response>(() => {})
            }
            return new Response(JSON.stringify({ ok: true, data: resource }))
          }
          dispatchedSignal = init?.signal
          if (stage === 'headers') return new Promise<Response>(() => {})
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              if (stage === 'trickle')
                interval = setInterval(() => {
                  chunks += 1
                  controller.enqueue(new Uint8Array([120]))
                }, 100)
            },
          })
          return new Response(body, { headers: { 'content-length': '11', 'x-gfs-version': '2' } })
        })
        vi.stubGlobal('fetch', fetcher)
        const input = {
          workspace,
          entryIncarnation: 'fixture-entry',
          requestId: 'fixture-request',
          drive: 'main',
          resourceId,
          uri: resource.gfsUri,
          remainingMs: 1000,
          wallCutoffMs: Date.now() + 1000,
        }
        const pending = service.readEditorFile(input, () => true)
        await vi.advanceTimersByTimeAsync(1001)
        expect(fetcher).toHaveBeenCalledTimes(stage === 'resolve' ? 1 : 2)
        if (stage === 'trickle') expect(chunks).toBeGreaterThan(0)
        expect(dispatchedSignal?.aborted).toBe(true)
        await expect(Promise.race([pending, Promise.resolve('not-settled')])).resolves.toEqual({
          kind: 'expired',
        })
      } finally {
        if (interval) clearInterval(interval)
        vi.useRealTimers()
      }
    }
  )

  it('keeps an attributable save result across a team and generation change', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const gate = deferred<string>()
    const dispatch = vi.fn(() => gate.promise)
    const pending = probe.runEditorSave(receipt, performance.now() + 10000, dispatch)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    await probe.withNativeAuthEnvironmentCommit(async () => {
      probe.me = testSessionMe({ teamId: 'team-b' })
      probe.sessionGeneration += 1
    })
    gate.resolve('success')
    await expect(pending).resolves.toEqual({
      kind: 'settled',
      outcome: { status: 'fulfilled', value: 'success' },
      authorityTupleCurrent: false,
    })
  })

  it('treats a dispatched stalled save as unknown, never no-launch', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const dispatch = vi.fn((_token: string, _signal: AbortSignal) => new Promise<string>(() => {}))
    await expect(probe.runEditorSave(receipt, performance.now() + 30, dispatch)).resolves.toEqual({
      kind: 'unknown',
    })
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('rejects invalid conditional saves before dispatch and sends a valid zero condition once', async () => {
    const { probe, workspace } = await setup()
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const saved = toView({
      resourceId,
      drive: 'main',
      parentResourceId: null,
      name: 'note.txt',
      kind: 'file',
      pathCache: '/note.txt',
      version: 1,
      bytes: 3,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      const response = new Response(JSON.stringify({ ok: true, data: saved }), { status: 200 })
      Object.defineProperty(response, 'url', { value: String(url) })
      return response
    })
    vi.stubGlobal('fetch', fetcher)
    const service = probe as unknown as {
      saveEditorFile(input: unknown, current: () => boolean): Promise<unknown>
    }
    const base = {
      workspace,
      entryIncarnation: 'fixture-entry',
      requestId: 'fixture-request',
      drive: 'main',
      resourceId,
      remainingMs: 10000,
      wallCutoffMs: Date.now() + 10000,
      text: 'abc',
      codec: { bom: false, newline: 'lf' },
    }
    for (const ifMatch of [
      undefined,
      null,
      '0',
      true,
      {},
      -1,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(service.saveEditorFile({ ...base, ifMatch }, () => true)).resolves.toMatchObject(
        { kind: 'no_launch' }
      )
    }
    expect(fetcher).not.toHaveBeenCalled()
    await expect(service.saveEditorFile({ ...base, ifMatch: 0 }, () => true)).resolves.toEqual({
      kind: 'saved',
      version: 1,
      authorityTupleCurrent: true,
    })
    expect(fetcher).toHaveBeenCalledOnce()
    const init = fetcher.mock.calls[0]?.[1]
    expect(JSON.parse(String(init?.body))).toEqual({
      contentBase64: Buffer.from('abc').toString('base64'),
      ifMatch: 0,
    })
    expect(init?.redirect).toBe('error')
  })

  it('does not attribute a valid-looking replacement payload returned with an unexpected success status', async () => {
    const { service, workspace } = await setup()
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const saved = toView({
      resourceId,
      drive: 'main',
      parentResourceId: null,
      name: 'note.txt',
      kind: 'file',
      pathCache: '/note.txt',
      version: 1,
      bytes: 3,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const response = new Response(JSON.stringify({ ok: true, data: saved }), { status: 201 })
      Object.defineProperty(response, 'url', { value: String(url) })
      return response
    })
    vi.stubGlobal('fetch', fetcher)
    const input = {
      workspace,
      entryIncarnation: 'fixture-entry',
      requestId: 'fixture-request',
      drive: 'main',
      resourceId,
      remainingMs: 10000,
      wallCutoffMs: Date.now() + 10000,
      text: 'abc',
      codec: { bom: false, newline: 'lf' as const },
      ifMatch: 0,
    }
    await expect(service.saveEditorFile(input, () => true)).resolves.toEqual({ kind: 'unknown' })
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('does not attribute a replacement response with a malformed success envelope', async () => {
    const { service, workspace } = await setup()
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const saved = toView({
      resourceId,
      drive: 'main',
      parentResourceId: null,
      name: 'note.txt',
      kind: 'file',
      pathCache: '/note.txt',
      version: 1,
      bytes: 3,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const response = new Response(JSON.stringify({ ok: 'true', data: saved }), { status: 200 })
      Object.defineProperty(response, 'url', { value: String(url) })
      return response
    })
    vi.stubGlobal('fetch', fetcher)
    const input = {
      workspace,
      entryIncarnation: 'fixture-entry',
      requestId: 'fixture-request',
      drive: 'main',
      resourceId,
      remainingMs: 10000,
      wallCutoffMs: Date.now() + 10000,
      text: 'abc',
      codec: { bom: false, newline: 'lf' as const },
      ifMatch: 0,
    }
    await expect(service.saveEditorFile(input, () => true)).resolves.toEqual({ kind: 'unknown' })
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('does not dispatch if the budget expires immediately before transport start', async () => {
    const { probe, workspace } = await setup()
    const service = probe as unknown as {
      saveEditorFile(input: unknown, current: () => boolean): Promise<unknown>
    }
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetcher)
    const clock = vi
      .spyOn(performance, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(1)
      .mockReturnValue(5000)
    try {
      const input = {
        workspace,
        entryIncarnation: 'fixture-entry',
        requestId: 'fixture-request',
        drive: 'main',
        resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        remainingMs: 1000,
        wallCutoffMs: Date.now() + 1000,
        text: 'abc',
        codec: { bom: false, newline: 'lf' },
        ifMatch: 0,
      }
      await expect(service.saveEditorFile(input, () => true)).resolves.toMatchObject({
        kind: 'no_launch',
      })
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it('resolves one pre-admission candidate with current authority', async () => {
    const { probe, workspace } = await setup()
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const resource = toView({
      resourceId,
      drive: 'main',
      parentResourceId: null,
      name: 'note.txt',
      kind: 'file',
      pathCache: '/note.txt',
      version: 2,
      bytes: 11,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, data: resource }), {
          headers: { 'content-type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', fetcher)
    const service = probe as unknown as {
      resolveEditorCandidate(input: unknown, current: () => boolean): Promise<unknown>
    }
    const input = {
      workspace,
      requestId: 'fixture-request',
      uri: resource.gfsUri,
      remainingMs: 10000,
      wallCutoffMs: Date.now() + 10000,
    }
    await expect(service.resolveEditorCandidate(input, () => true)).resolves.toEqual({
      kind: 'resolved',
      resource,
    })
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('resolves the canonical target and reads producer-bound bytes once', async () => {
    const { probe, workspace } = await setup()
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const resource = toView({
      resourceId,
      drive: 'main',
      parentResourceId: null,
      name: 'note.txt',
      kind: 'file',
      pathCache: '/note.txt',
      version: 3,
      bytes: 11,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const producer = JSON.parse(
      readFileSync(
        new URL('../../../control-api/test/fixtures/gfs/content-response.json', import.meta.url),
        'utf8'
      )
    ) as { headers: Record<string, string>; bodyBase64: string }
    const body = Buffer.from(producer.bodyBase64, 'base64')
    const fetcher = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('/resolve?')
        ? new Response(JSON.stringify({ ok: true, data: resource }), {
            headers: { 'content-type': 'application/json' },
          })
        : new Response(body, { headers: producer.headers })
    )
    vi.stubGlobal('fetch', fetcher)
    const service = probe as unknown as {
      readEditorFile(input: unknown, current: () => boolean): Promise<unknown>
    }
    const input = {
      workspace,
      entryIncarnation: 'fixture-entry',
      requestId: 'fixture-request',
      drive: 'main',
      resourceId,
      uri: resource.gfsUri,
      remainingMs: 10000,
      wallCutoffMs: Date.now() + 10000,
    }
    await expect(service.readEditorFile(input, () => true)).resolves.toMatchObject({
      kind: 'content',
      version: 2,
      text: 'hello world',
      codec: { bom: false, newline: 'lf' },
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('publishes a complete older snapshot after a newer row appears before the owner turn', async () => {
    const { service, probe, workspace } = await setup()
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    let resource = toView({
      resourceId,
      drive: 'main',
      parentResourceId: null,
      name: 'note.txt',
      kind: 'file',
      pathCache: '/note.txt',
      version: 3,
      bytes: 11,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const producer = JSON.parse(
      readFileSync(
        new URL('../../../control-api/test/fixtures/gfs/content-response.json', import.meta.url),
        'utf8'
      )
    ) as { headers: Record<string, string>; bodyBase64: string }
    const bytes = Buffer.from(producer.bodyBase64, 'base64')
    const releaseBody = deferred<void>()
    const bodyComplete = deferred<void>()
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/resolve?'))
        return new Response(JSON.stringify({ ok: true, data: resource }))
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await releaseBody.promise
          controller.enqueue(bytes)
          controller.close()
          bodyComplete.resolve()
        },
      })
      return new Response(body, { headers: producer.headers })
    })
    vi.stubGlobal('fetch', fetcher)
    const input = {
      workspace,
      entryIncarnation: 'fixture-entry',
      requestId: 'fixture-request',
      drive: 'main',
      resourceId,
      uri: resource.gfsUri,
      remainingMs: 10000,
      wallCutoffMs: Date.now() + 10000,
    }
    const pending = service.readEditorFile(input, () => true)
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    const ownerEntered = deferred<void>()
    const ownerGate = deferred<void>()
    const held = probe.withNativeAuthEnvironmentCommit(async () => {
      ownerEntered.resolve()
      await ownerGate.promise
    })
    await ownerEntered.promise
    try {
      releaseBody.resolve()
      await bodyComplete.promise
      resource = { ...resource, version: 4 }
      let settled = false
      void pending.then(() => {
        settled = true
      })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(settled).toBe(false)
    } finally {
      ownerGate.resolve()
      await held
    }
    await expect(pending).resolves.toMatchObject({
      kind: 'content',
      version: 2,
      text: 'hello world',
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it.each(['resolve', 'content', 'save'] as const)(
    'releases the real auth owner while an editor %s response is held',
    async stage => {
      const { service, probe, workspace } = await setup()
      const { toView } = await import('../../../gfs-controller/src/api/read.js')
      const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      const resource = toView({
        resourceId,
        drive: 'main',
        parentResourceId: null,
        name: 'note.txt',
        kind: 'file',
        pathCache: '/note.txt',
        version: 1,
        bytes: 3,
        blobKey: null,
        contentSha256: null,
        deletedAt: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
      const held = deferred<Response>()
      const fetcher = vi.fn(async (url: string | URL | Request) => {
        const resolving = String(url).includes('/resolve?')
        if (
          stage === 'save' ||
          (stage === 'resolve' && resolving) ||
          (stage === 'content' && !resolving)
        )
          return held.promise
        return resolving
          ? new Response(JSON.stringify({ ok: true, data: resource }), { status: 200 })
          : new Response('abc', { headers: { 'content-length': '3', 'x-gfs-version': '1' } })
      })
      vi.stubGlobal('fetch', fetcher)
      const base = {
        workspace,
        entryIncarnation: 'fixture-entry',
        requestId: 'fixture-request',
        drive: 'main',
        resourceId,
        remainingMs: 10000,
        wallCutoffMs: Date.now() + 10000,
      }
      const pending =
        stage === 'save'
          ? service.saveEditorFile(
              { ...base, text: 'abc', codec: { bom: false, newline: 'lf' }, ifMatch: 0 },
              () => true
            )
          : service.readEditorFile({ ...base, uri: resource.gfsUri }, () => true)
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(stage === 'content' ? 2 : 1))
      const owner = probe.withNativeAuthEnvironmentCommit(async () => 'owner-acquired')
      await expect(
        Promise.race([
          owner,
          new Promise(resolve => setTimeout(() => resolve('owner-blocked'), 300)),
        ])
      ).resolves.toBe('owner-acquired')
      const url = String(fetcher.mock.calls.at(-1)?.[0])
      const response =
        stage === 'content'
          ? new Response('abc', { headers: { 'content-length': '3', 'x-gfs-version': '1' } })
          : new Response(JSON.stringify({ ok: true, data: resource }), { status: 200 })
      Object.defineProperty(response, 'url', { value: url })
      held.resolve(response)
      expect(await pending).toMatchObject(
        stage === 'save'
          ? { kind: 'saved', version: 1 }
          : { kind: 'content', version: 1, text: 'abc' }
      )
    }
  )

  it.each([
    ['notes.pdf', 11, 'unsupported_type'],
    ['notes.txt', 2_097_153, 'content_too_large'],
  ] as const)(
    'does not start a content GET when the admitted resolve is ineligible: %s',
    async (name, bytes, reason) => {
      const { service, workspace } = await setup()
      const { toView } = await import('../../../gfs-controller/src/api/read.js')
      const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      const resource = toView({
        resourceId,
        drive: 'main',
        parentResourceId: null,
        name,
        kind: 'file',
        pathCache: `/${name}`,
        version: 1,
        bytes,
        blobKey: null,
        contentSha256: null,
        deletedAt: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
      const fetcher = vi.fn(
        async () => new Response(JSON.stringify({ ok: true, data: resource }), { status: 200 })
      )
      vi.stubGlobal('fetch', fetcher)
      const input = {
        workspace,
        entryIncarnation: 'fixture-entry',
        requestId: 'fixture-request',
        drive: 'main',
        resourceId,
        uri: resource.gfsUri,
        remainingMs: 10000,
        wallCutoffMs: Date.now() + 10000,
      }
      await expect(service.readEditorFile(input, () => true)).resolves.toEqual({
        kind: 'failure',
        reason,
      })
      expect(fetcher).toHaveBeenCalledOnce()
    }
  )

  it('starts no binary GET when authority changes during resolve', async () => {
    const { probe, workspace } = await setup()
    const { toView } = await import('../../../gfs-controller/src/api/read.js')
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const resource = toView({
      resourceId,
      drive: 'main',
      parentResourceId: null,
      name: 'note.txt',
      kind: 'file',
      pathCache: '/note.txt',
      version: 2,
      bytes: 11,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const gate = deferred<Response>()
    const fetcher = vi.fn(() => gate.promise)
    vi.stubGlobal('fetch', fetcher)
    const service = probe as unknown as {
      readEditorFile(input: unknown, current: () => boolean): Promise<unknown>
    }
    const input = {
      workspace,
      entryIncarnation: 'fixture-entry',
      requestId: 'fixture-request',
      drive: 'main',
      resourceId,
      uri: resource.gfsUri,
      remainingMs: 10000,
      wallCutoffMs: Date.now() + 10000,
    }
    const pending = service.readEditorFile(input, () => true)
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    await probe.withNativeAuthEnvironmentCommit(async () => {
      probe.sessionGeneration += 1
    })
    gate.resolve(
      new Response(JSON.stringify({ ok: true, data: resource }), {
        headers: { 'content-type': 'application/json' },
      })
    )
    await expect(pending).resolves.toEqual({ kind: 'stale' })
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('returns no launch for an expired receipt', async () => {
    const { probe, workspace } = await setup()
    const receipt = probe.captureEditorReceipt(workspace, () => true)!
    const dispatch = vi.fn(async () => 'value')
    await expect(probe.runEditorRead(receipt, performance.now() - 1, dispatch)).resolves.toEqual({
      kind: 'no_launch',
    })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('uses the restoration pin for a temporary team and refuses a hop without one', async () => {
    const { probe, workspace } = await setup()
    probe.gfsTransientTeamHopDepth = 1
    probe.me = testSessionMe({ teamId: 'borrowed' })
    expect(probe.captureEditorReceipt(workspace, () => true)).toBeNull()
    probe.chatStoreHomeTeamId = 'team-a'
    expect(probe.captureEditorReceipt(workspace, () => true)).toMatchObject({
      committedTeamId: 'team-a',
    })
  })
})
