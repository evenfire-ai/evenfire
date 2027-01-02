import { afterEach, describe, expect, it } from 'vitest'
import {
  MAIN_PROCESS_TIMEOUT_MS,
  type MainProcess,
  killMainProcesses,
  requiredProductionEnv,
  startMainProcess,
} from './support/mainProcess.js'

/** Settings earlier releases read. A cluster keeps them until its rollback window closes. */
const RETIRED_SETTINGS = {
  RPC_PROXY_HCC_BASE_URL: 'http://127.0.0.1:9',
  RPC_PROXY_DESKTOP_COOKIE_SECRET: 'synthetic-desktop-cookie-value-32-chars',
  RPC_PROXY_DESKTOP_API_TOKEN: 'synthetic-desktop-api-value',
}

afterEach(killMainProcesses, MAIN_PROCESS_TIMEOUT_MS)

async function expectServing(server: MainProcess): Promise<void> {
  expect(server.port, server.output()).not.toBeNull()
  const health = await fetch(`http://127.0.0.1:${server.port}/health`)
  expect([health.status, await health.json()]).toEqual([200, { status: 'ok' }])
}

describe('rpc-proxy production boot, real process', { timeout: MAIN_PROCESS_TIMEOUT_MS }, () => {
  it('starts with the retired settings still present', async () => {
    await expectServing(await startMainProcess({ ...requiredProductionEnv(), ...RETIRED_SETTINGS }))
  })

  it('starts without the retired settings and says nothing about them', async () => {
    const server = await startMainProcess(requiredProductionEnv())
    await expectServing(server)
    expect(server.output()).not.toMatch(/DESKTOP|HCC/)
  })

  it.each(Object.keys(RETIRED_SETTINGS))('starts when only %s is missing', async name => {
    const settings: Record<string, string> = { ...requiredProductionEnv(), ...RETIRED_SETTINGS }
    delete settings[name]
    await expectServing(await startMainProcess(settings))
  })

  it.each([
    'RPC_PROXY_JWT_PUBLIC_KEY',
    'RPC_PROXY_CORS_ORIGIN',
    'RPC_PROXY_JWT_ISSUER',
    'RPC_PROXY_JWT_AUDIENCE',
    'RPC_PROXY_CONTROL_API_BASE_URL',
    'RPC_PROXY_CONTROL_API_SERVICE_TOKEN',
    'RPC_PROXY_OAUTH_CALLBACK_BASE_URL',
    'RPC_PROXY_HOST_NAMESPACE',
    'RPC_PROXY_SANDBOX_UI_COOKIE_SECRET',
  ])('refuses to start without %s', async name => {
    const settings = requiredProductionEnv()
    delete settings[name]
    const server = await startMainProcess(settings)
    expect(server.port).toBeNull()
    expect(server.exitCode()).toBe(1)
    expect(server.output()).toContain(`Missing required environment variable: ${name}`)
  })
})
