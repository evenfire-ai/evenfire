import { afterEach, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
})

async function invitationConsumer() {
  const harness = await createNativeCommitTestHarness({
    configuredRest: 'https://api-a.example.test',
  })
  await harness.runtimeConfig.clearDesktopRuntimeConfigSelection()
  const service = harness.service as unknown as {
    startDesktopSetup(email: string): Promise<{ profileUiUrl: string; appName: string }>
    getSessionGeneration(): number
    logout(): Promise<number>
    memberRegistrationServiceClient: { getInvitationProfile: ReturnType<typeof vi.fn> }
    selectRuntimeConfig(id: string): Promise<unknown>
  }
  const lookup = vi.fn()
  service.memberRegistrationServiceClient.getInvitationProfile = lookup
  const { shell } = await import('electron')
  return { ...harness, service, lookup, shell }
}

// These values exercise the historic Desktop consumer contract. The current
// registration producer only advertises its configured root origin.
it.each([
  ['https://invite.example.test/legacy/path?tenant=fixture', 'https://invite.example.test'],
  ['http://invite.lan.example.test', 'http://invite.lan.example.test'],
])('uses the fixed setup route when the invitation base is %s', async (base, origin) => {
  const { service, lookup, shell, runtimeConfig } = await invitationConsumer()
  lookup.mockResolvedValue({
    email: 'User@example.test',
    appName: 'Invitation fixture',
    profileUiBaseUrl: base,
  })
  const expected = `${origin}/desktop-setup?email=User%40example.test`

  await expect(service.startDesktopSetup(' User@Example.test ')).resolves.toEqual({
    profileUiUrl: expected,
    appName: 'Invitation fixture',
  })
  expect(lookup).toHaveBeenCalledExactlyOnceWith('user@example.test')
  expect(shell.openExternal).toHaveBeenCalledExactlyOnceWith(expected)
  expect(runtimeConfig.captureProfileOriginBinding().profileId).toBeNull()
  expect(runtimeConfig.captureProfileOriginBinding()).not.toHaveProperty('profileUiBaseUrl')
})

it('keeps the HTTP(S) dispatch guard for invitation URLs', async () => {
  const { service, lookup, shell } = await invitationConsumer()
  lookup.mockResolvedValue({
    email: 'user@example.test',
    appName: 'Invitation fixture',
    profileUiBaseUrl: 'fixture://invite.example.test',
  })

  await expect(service.startDesktopSetup('user@example.test')).rejects.toThrow('unsupported scheme')
  expect(lookup).toHaveBeenCalledOnce()
  expect(shell.openExternal).not.toHaveBeenCalled()
})

it('rejects a held invitation lookup when a saved environment is selected', async () => {
  const { service, lookup, shell, optionA } = await invitationConsumer()
  const started = deferred<void>()
  const response = deferred<{ email: string; appName: string; profileUiBaseUrl: string }>()
  lookup.mockImplementation(() => {
    started.resolve()
    return response.promise
  })

  const action = service.startDesktopSetup('user@example.test')
  const assertion = expect(action).rejects.toThrow('stale_invitation_environment')
  await started.promise
  await service.selectRuntimeConfig(optionA.id)
  response.resolve({
    email: 'user@example.test',
    appName: 'Invitation fixture',
    profileUiBaseUrl: 'https://invite.example.test',
  })
  await assertion
  expect(lookup).toHaveBeenCalledOnce()
  expect(shell.openExternal).not.toHaveBeenCalled()
})

it('rejects a held invitation when the session generation changes without a selection', async () => {
  const { service, lookup, shell, runtimeConfig } = await invitationConsumer()
  const started = deferred<void>()
  const response = deferred<{ email: string; appName: string; profileUiBaseUrl: string }>()
  lookup.mockImplementation(() => {
    started.resolve()
    return response.promise
  })

  const originalGeneration = service.getSessionGeneration()
  const action = service.startDesktopSetup('user@example.test')
  const rejection = expect(action).rejects.toThrow('stale_invitation_environment')
  await started.promise
  try {
    await expect(service.logout()).resolves.toBeGreaterThan(originalGeneration)
    expect(runtimeConfig.getDesktopRuntimeConfigState().activeOptionId).toBeNull()
  } finally {
    response.resolve({
      email: 'user@example.test',
      appName: 'Invitation fixture',
      profileUiBaseUrl: 'https://invite.example.test',
    })
  }

  await rejection
  expect(lookup).toHaveBeenCalledExactlyOnceWith('user@example.test')
  expect(shell.openExternal).not.toHaveBeenCalled()
  expect(runtimeConfig.captureProfileOriginBinding()).not.toHaveProperty('profileUiBaseUrl')
})
