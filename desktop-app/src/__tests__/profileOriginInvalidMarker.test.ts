import { afterEach, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
})

it('preserves a present-invalid origin marker in an indexed profile across save and reload', async () => {
  const harness = await createNativeCommitTestHarness()
  const option = harness.optionA
  if (!option.configPath) throw new Error('indexed profile file is unavailable')
  const stored = JSON.parse(await fs.readFile(option.configPath, 'utf8')) as Record<string, unknown>
  await fs.writeFile(
    option.configPath,
    JSON.stringify({ ...stored, profileUiBaseUrl: 'https://profile.example.test/path' })
  )

  vi.resetModules()
  const runtime = await import('../config.js')
  expect(runtime.captureProfileOriginBinding()).toMatchObject({ profileUiBaseUrl: null })
  await runtime.saveDesktopRuntimeConfig({
    externalRestApiBaseUrl: harness.restA,
    rpcProxyBaseUrl: 'https://rpc-a.example.test',
    appName: option.appName,
  })

  expect(JSON.parse(await fs.readFile(option.configPath, 'utf8'))).toMatchObject({
    profileUiBaseUrl: null,
  })
  vi.resetModules()
  const reloaded = await import('../config.js')
  expect(reloaded.captureProfileOriginBinding()).toMatchObject({ profileUiBaseUrl: null })
})
