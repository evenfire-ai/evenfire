import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { cleanupNativeCommitTestHarness } from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  ACTION_ACTIVE_REST,
  ACTION_EXPLICIT_PROFILE,
  ACTION_GFS_URI,
  PROFILE_UI_EXPLICIT_CASES,
  type ProfileOriginActionUrls,
  type ProfileUiExplicitCase,
  recordProfileOriginActionUrls,
} from '../../testSupport/profileOriginActionUrls.js'
import {
  cleanupProfileOriginFetch,
  stubProfileOriginFetch,
} from '../../testSupport/profileOriginAppService.js'

// The golden is produced by running this file against the code from before the discovered
// Profile UI origin existed, with EVENFIRE_WRITE_PROFILE_ORIGIN_GOLDEN=1. It records what each
// action opened or copied then, so a later change that moves an explicit-config URL shows up here.
const GOLDEN_PATH = path.join(__dirname, '__fixtures__', 'profileOriginActionUrls.golden.json')
const WRITE_GOLDEN = process.env.EVENFIRE_WRITE_PROFILE_ORIGIN_GOLDEN === '1'

type Golden = { cases: Record<ProfileUiExplicitCase, ProfileOriginActionUrls> }

afterEach(async () => {
  cleanupProfileOriginFetch()
  await cleanupNativeCommitTestHarness()
  vi.restoreAllMocks()
})

describe('Profile UI action URLs without discovered data', () => {
  it('match the golden recorded before the discovered origin layer', async () => {
    const cases = {} as Golden['cases']
    for (const explicitCase of PROFILE_UI_EXPLICIT_CASES) {
      cases[explicitCase] = (await recordProfileOriginActionUrls(explicitCase)).urls
      await cleanupNativeCommitTestHarness()
      vi.restoreAllMocks()
    }

    if (WRITE_GOLDEN) {
      fs.mkdirSync(path.dirname(GOLDEN_PATH), { recursive: true })
      fs.writeFileSync(GOLDEN_PATH, `${JSON.stringify({ cases }, null, 2)}\n`)
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8')) as Golden
    expect(cases).toEqual(golden.cases)
  })
})

// Differs from the heuristic origin of the active REST (profile.golden.example.test), from the
// explicit value and from the hub's answer, so each layer's position in the order is visible.
const DISCOVERED = 'https://portal.golden.example.test'

function readGolden(): Golden {
  return JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8')) as Golden
}

async function recordWithDiscovered(explicitCase: ProfileUiExplicitCase) {
  return recordProfileOriginActionUrls(explicitCase, {
    beforeActions: async harness => {
      stubProfileOriginFetch({ [ACTION_ACTIVE_REST]: DISCOVERED })
      const discovery = await import('../profileOriginDiscovery.js')
      await discovery.refreshProfileOrigin(ACTION_ACTIVE_REST, {
        client: (harness.service as unknown as { authClient: never }).authClient,
      })
    },
  })
}

describe('Profile UI action URLs with an origin the active server published', () => {
  it('ESC-11: a paired explicit origin still wins for every action', async () => {
    const { urls } = await recordWithDiscovered('paired')
    expect(urls).toEqual(readGolden().cases.paired)
  })

  it('ESC-11: an unpaired explicit origin keeps forgot password and settings; links use the server', async () => {
    const golden = readGolden().cases.unpaired
    const { urls } = await recordWithDiscovered('unpaired')
    expect(urls).toEqual({
      forgotPassword: golden.forgotPassword,
      settingsWithEmail: golden.settingsWithEmail,
      settingsWithoutEmail: golden.settingsWithoutEmail,
      copyGfsLink: {
        url: `${DISCOVERED}/open/files?uri=${encodeURIComponent(ACTION_GFS_URI)}`,
      },
      copySandboxLink: {
        url: `${DISCOVERED}/open/apps/sandbox-recipes/task-board?path=%2Ftasks%2F42`,
      },
    })
    expect(JSON.stringify(golden.forgotPassword)).toContain(ACTION_EXPLICIT_PROFILE)
  })

  it('ESC-8: without an explicit origin every action uses the server origin, and settings skips the hub', async () => {
    const { urls, harness } = await recordWithDiscovered('absent')
    expect(urls).toEqual({
      forgotPassword: { url: `${DISCOVERED}/forgot-password?email=user%40example.test` },
      settingsWithEmail: { url: `${DISCOVERED}/settings/profile` },
      settingsWithoutEmail: { url: `${DISCOVERED}/settings/profile` },
      copyGfsLink: {
        url: `${DISCOVERED}/open/files?uri=${encodeURIComponent(ACTION_GFS_URI)}`,
      },
      copySandboxLink: {
        url: `${DISCOVERED}/open/apps/sandbox-recipes/task-board?path=%2Ftasks%2F42`,
      },
    })
    const hub = (
      harness.service as unknown as {
        memberRegistrationServiceClient: { getInvitationProfile: ReturnType<typeof vi.fn> }
      }
    ).memberRegistrationServiceClient.getInvitationProfile
    expect(hub).not.toHaveBeenCalled()
  })
})
