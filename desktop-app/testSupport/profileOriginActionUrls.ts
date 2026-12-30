import { vi } from 'vitest'
import { createNativeCommitTestHarness } from './appService.nativeCommitTestHarness.js'
import { testSessionToken } from './sessionTokens.js'

export type ProfileUiExplicitCase = 'paired' | 'unpaired' | 'absent'

export const PROFILE_UI_EXPLICIT_CASES: readonly ProfileUiExplicitCase[] = [
  'paired',
  'unpaired',
  'absent',
]

/** Active REST whose `api.X -> profile.X` heuristic differs from every other origin used here. */
export const ACTION_ACTIVE_REST = 'https://api.golden.example.test'
export const ACTION_SECOND_REST = 'https://api.second.example.test'
export const ACTION_EXPLICIT_PROFILE = 'https://profile.explicit.example.test:9444'
export const ACTION_UNPAIRED_CONFIGURED_REST = 'https://other-rest.example.test'
export const ACTION_HUB_PROFILE = 'https://profile.hub.example.test'
export const ACTION_GFS_URI = 'gfs://main/0123456789abcdef0123456789abcdef'

export type ActionOutcome = { url: string } | { error: string }

export type ProfileOriginActionUrls = {
  forgotPassword: ActionOutcome
  settingsWithEmail: ActionOutcome
  settingsWithoutEmail: ActionOutcome
  copyGfsLink: ActionOutcome
  copySandboxLink: ActionOutcome
}

export type ActionHarness = Awaited<ReturnType<typeof createNativeCommitTestHarness>>

type ActionService = {
  me: { id: string; email: string } | null
  sessionToken: string | null
  memberRegistrationServiceClient: unknown
  openForgotPassword: (email: string) => Promise<{ profileUiUrl: string }>
  openProfileSettings: (email: string) => Promise<{ profileUiUrl: string }>
  createSandboxUiDeepLink: () => Promise<{ url: string }>
  createGfsResourceDeepLink: (uri: string) => Promise<{ url: string }>
}

function explicitHarnessOptions(explicitCase: ProfileUiExplicitCase) {
  const base = { restA: ACTION_ACTIVE_REST, restB: ACTION_SECOND_REST }
  if (explicitCase === 'paired') {
    return {
      ...base,
      configuredRest: ACTION_ACTIVE_REST,
      profileUiBaseUrl: ACTION_EXPLICIT_PROFILE,
    }
  }
  if (explicitCase === 'unpaired') {
    return {
      ...base,
      configuredRest: ACTION_UNPAIRED_CONFIGURED_REST,
      profileUiBaseUrl: ACTION_EXPLICIT_PROFILE,
    }
  }
  return base
}

async function capture(action: () => Promise<string>): Promise<ActionOutcome> {
  try {
    return { url: await action() }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Runs the four Profile UI actions on a real AppService for one explicit-config case and returns
 * the URL each one opened or copied. `beforeActions` runs once the active REST is set, so a caller
 * can put the app into another state (for example, discovered data) before the actions read it.
 */
export async function recordProfileOriginActionUrls(
  explicitCase: ProfileUiExplicitCase,
  options: { beforeActions?: (harness: ActionHarness) => Promise<void> } = {}
): Promise<{ urls: ProfileOriginActionUrls; harness: ActionHarness }> {
  const harness = await createNativeCommitTestHarness(explicitHarnessOptions(explicitCase))
  const service = harness.service as unknown as ActionService
  const driver = await import('../src/sandboxUiDriver.js')
  vi.spyOn(driver, 'getActiveSandboxUiLocation').mockReturnValue({
    recipeNs: 'sandbox-recipes',
    recipeName: 'task-board',
    path: '/tasks/42',
  })
  service.memberRegistrationServiceClient = {
    getInvitationProfile: vi.fn(async (email: string) => ({
      email,
      appName: 'Hub environment',
      profileUiBaseUrl: ACTION_HUB_PROFILE,
    })),
  }
  await options.beforeActions?.(harness)

  const opened = async (action: () => Promise<unknown>): Promise<string> => {
    harness.openExternal.mockClear()
    await action()
    const calls = harness.openExternal.mock.calls
    if (calls.length !== 1) throw new Error(`expected one opened URL, got ${calls.length}`)
    return String(calls[0]?.[0])
  }

  service.me = null
  service.sessionToken = null
  const forgotPassword = await capture(() =>
    opened(() => service.openForgotPassword('User@Example.test'))
  )
  const settingsWithoutEmail = await capture(() => opened(() => service.openProfileSettings('')))
  const settingsWithEmail = await capture(() =>
    opened(() => service.openProfileSettings('user@example.test'))
  )

  service.sessionToken = testSessionToken('synthetic-session-profile-origin', { userId: 'user-1' })
  service.me = { id: 'user-1', email: 'user@example.test' }
  const copyGfsLink = await capture(
    async () => (await service.createGfsResourceDeepLink(ACTION_GFS_URI)).url
  )
  const copySandboxLink = await capture(async () => (await service.createSandboxUiDeepLink()).url)

  return {
    urls: { forgotPassword, settingsWithEmail, settingsWithoutEmail, copyGfsLink, copySandboxLink },
    harness,
  }
}
