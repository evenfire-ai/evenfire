import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  type NativeCommitTestHarnessOptions,
} from '../../testSupport/appService.nativeCommitTestHarness.js'

/**
 * The registration hub's answer for this email. It names a different environment on purpose:
 * Account links must not follow it.
 */
const HUB_PROFILE = 'https://profile.other-environment.example.test'

type Opened = { profileUiUrl: string }

type SettingsService = {
  memberRegistrationServiceClient: { getInvitationProfile: ReturnType<typeof vi.fn> }
  openForgotPassword: (email: string) => Promise<Opened>
  openProfileSettings: (
    email: string,
    options?: { section?: 'profile' | 'social'; action?: 'password'; network?: string }
  ) => Promise<Opened>
}

type Harness = Awaited<ReturnType<typeof createNativeCommitTestHarness>>

afterEach(async () => {
  const discovery = await import('../profileOriginDiscovery.js')
  discovery.__resetProfileOriginDiscoveryForTests()
  const store = await import('../profileOriginStore.js')
  store.__resetProfileOriginStoreForTests()
  await cleanupNativeCommitTestHarness()
  vi.restoreAllMocks()
})

async function signedInSettings(options: NativeCommitTestHarnessOptions) {
  const harness = await createNativeCommitTestHarness(options)
  const service = harness.service as unknown as SettingsService
  const getInvitationProfile = vi.fn(async (email: string) => ({
    valid: true as const,
    email,
    appName: 'Other environment',
    profileUiBaseUrl: HUB_PROFILE,
  }))
  service.memberRegistrationServiceClient = { getInvitationProfile }
  return { harness, service, getInvitationProfile }
}

async function publish(
  harness: Harness,
  rest: string,
  profileUiBaseUrl: string | null | 'absent'
) {
  const discovery = await import('../profileOriginDiscovery.js')
  await discovery.refreshProfileOrigin(rest, {
    client: {
      getDesktopEnvironmentAt: async () => {
        const body: {
          appName: string
          externalRestApiBaseUrl: string
          rpcProxyBaseUrl: string
          profileUiBaseUrl?: string | null
        } = {
          appName: 'Synthetic environment',
          externalRestApiBaseUrl: rest,
          rpcProxyBaseUrl: 'https://rpc.synthetic.example.test',
        }
        if (profileUiBaseUrl !== 'absent') body.profileUiBaseUrl = profileUiBaseUrl
        return body
      },
    },
  })
}

async function opened(harness: Harness, action: () => Promise<Opened>): Promise<string> {
  harness.openExternal.mockClear()
  const result = await action()
  expect(harness.openExternal.mock.calls).toEqual([[result.profileUiUrl]])
  return result.profileUiUrl
}

describe('Account and social-channel links follow the connected environment', () => {
  it.each([
    ['prod', 'https://api.prod.evenfire.test', 'https://profile.prod.evenfire.test'],
    ['dev', 'https://api.dev.evenfire.test', 'https://profile.dev.evenfire.test'],
    [
      'a custom api host',
      'https://api.customer.example:8443',
      'https://profile.customer.example:8443',
    ],
  ])(
    'opens %s Profile UI when the server publishes null, and ignores the hub',
    async (_label, rest, profile) => {
      const { harness, service, getInvitationProfile } = await signedInSettings({ restA: rest })
      await publish(harness, rest, null)

      await expect(
        opened(harness, () => service.openProfileSettings('user@example.test'))
      ).resolves.toBe(`${profile}/settings/profile`)
      await expect(
        opened(harness, () =>
          service.openProfileSettings('user@example.test', {
            section: 'profile',
            action: 'password',
          })
        )
      ).resolves.toBe(`${profile}/settings/profile?action=password`)
      await expect(
        opened(harness, () =>
          service.openProfileSettings('user@example.test', { section: 'social', network: 'slack' })
        )
      ).resolves.toBe(`${profile}/channels/slack`)
      await expect(
        opened(harness, () => service.openForgotPassword('User@Example.test'))
      ).resolves.toBe(`${profile}/forgot-password?email=user%40example.test`)
      expect(getInvitationProfile).not.toHaveBeenCalled()
    }
  )

  it('derives the same origin when the server omits profileUiBaseUrl and nothing is stored', async () => {
    const rest = 'https://api.prod.evenfire.test'
    const { harness, service, getInvitationProfile } = await signedInSettings({ restA: rest })
    await publish(harness, rest, 'absent')

    await expect(
      opened(harness, () => service.openProfileSettings('user@example.test'))
    ).resolves.toBe('https://profile.prod.evenfire.test/settings/profile')
    expect(getInvitationProfile).not.toHaveBeenCalled()
  })

  it('keeps a previously published origin when a later answer omits the field', async () => {
    const rest = 'https://api.prod.evenfire.test'
    const published = 'https://profile.tenant.example'
    const { harness, service, getInvitationProfile } = await signedInSettings({ restA: rest })
    await publish(harness, rest, published)
    await publish(harness, rest, 'absent')

    await expect(
      opened(harness, () =>
        service.openProfileSettings('user@example.test', { section: 'social', network: 'slack' })
      )
    ).resolves.toBe(`${published}/channels/slack`)
    expect(getInvitationProfile).not.toHaveBeenCalled()
  })

  it('drops a stored origin when the server publishes null and derives from the connected REST', async () => {
    const rest = 'https://api.dev.evenfire.test'
    const { harness, service, getInvitationProfile } = await signedInSettings({ restA: rest })
    await publish(harness, rest, 'https://profile.prod.evenfire.test')
    await publish(harness, rest, null)

    await expect(
      opened(harness, () => service.openProfileSettings('user@example.test'))
    ).resolves.toBe('https://profile.dev.evenfire.test/settings/profile')
    expect(getInvitationProfile).not.toHaveBeenCalled()
  })

  it('uses an origin the connected server published, ahead of the host derivation and the hub', async () => {
    const rest = 'https://api.customer.example'
    const published = 'https://files.customer.example'
    const { harness, service, getInvitationProfile } = await signedInSettings({ restA: rest })
    await publish(harness, rest, published)

    await expect(
      opened(harness, () => service.openProfileSettings('user@example.test'))
    ).resolves.toBe(`${published}/settings/profile`)
    expect(getInvitationProfile).not.toHaveBeenCalled()
  })

  it('uses a Profile UI origin paired with a custom REST that does not start with api.', async () => {
    const rest = 'https://rest.customer.example'
    const profile = 'https://profile.customer.example:9444'
    const { harness, service, getInvitationProfile } = await signedInSettings({
      configuredRest: rest,
      profileUiBaseUrl: profile,
      restA: rest,
    })

    await expect(
      opened(harness, () => service.openProfileSettings('user@example.test'))
    ).resolves.toBe(`${profile}/settings/profile`)
    expect(getInvitationProfile).not.toHaveBeenCalled()
  })

  it('does not apply an explicit Profile UI origin that belongs to a different REST', async () => {
    const { harness, service, getInvitationProfile } = await signedInSettings({
      configuredRest: 'https://api.dev.evenfire.test',
      profileUiBaseUrl: 'https://profile.dev.evenfire.test',
      restA: 'https://api.prod.evenfire.test',
    })

    await expect(
      opened(harness, () => service.openProfileSettings('user@example.test'))
    ).resolves.toBe('https://profile.prod.evenfire.test/settings/profile')
    expect(getInvitationProfile).not.toHaveBeenCalled()
  })

  it('fails visibly for a custom REST with no published origin and does not open the hub', async () => {
    const rest = 'https://rest.customer.example'
    const { harness, service, getInvitationProfile } = await signedInSettings({ restA: rest })
    await publish(harness, rest, null)

    await expect(service.openProfileSettings('user@example.test')).rejects.toThrow(
      'Cannot resolve a shareable Profile UI link for the active desktop deployment'
    )
    await expect(service.openForgotPassword('user@example.test')).rejects.toThrow(
      'Cannot resolve a shareable Profile UI link for the active desktop deployment'
    )
    expect(harness.openExternal).not.toHaveBeenCalled()
    expect(getInvitationProfile).not.toHaveBeenCalled()
  })
})
