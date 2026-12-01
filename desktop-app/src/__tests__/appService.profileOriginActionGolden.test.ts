import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { cleanupNativeCommitTestHarness } from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  PROFILE_UI_EXPLICIT_CASES,
  type ProfileOriginActionUrls,
  type ProfileUiExplicitCase,
  recordProfileOriginActionUrls,
} from '../../testSupport/profileOriginActionUrls.js'

// The golden is produced by running this file against the code from before the discovered
// Profile UI origin existed, with EVENFIRE_WRITE_PROFILE_ORIGIN_GOLDEN=1. It records what each
// action opened or copied then, so a later change that moves an explicit-config URL shows up here.
const GOLDEN_PATH = path.join(__dirname, '__fixtures__', 'profileOriginActionUrls.golden.json')
const WRITE_GOLDEN = process.env.EVENFIRE_WRITE_PROFILE_ORIGIN_GOLDEN === '1'

type Golden = { cases: Record<ProfileUiExplicitCase, ProfileOriginActionUrls> }

afterEach(async () => {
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
