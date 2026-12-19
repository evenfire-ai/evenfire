// B-05 (round 2): the Teams tenant gate compares the activity tenant with the channel's
// spec tenant byte for byte and answers 403 `teams_tenant_mismatch` otherwise. Every
// tenant stored downstream is therefore byte-equal to the spec tenant. The refusal is
// logged without either tenant id; `letterCaseOnly` tells a spec tenant typed in another
// letter case than Microsoft's from a wrong tenant.
//
// The tests run the real server and the real control-api and channel-reader clients
// against a fake control-api (Teams resolve) and a fake channel-reader. Only the Teams
// token check is mocked.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { verifyTeamsAuthorization } from '../src/teamsAuth.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeTeamsTarget,
  startFakeChannelReader,
  startFakeControlApi,
  waitForHandoffs,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn().mockResolvedValue({ ok: true }),
}))

const TENANT = 'aaaaaaaa-1111-4111-8111-111111111111'
const OTHER_TENANT = 'bbbbbbbb-2222-4222-8222-222222222222'
const TEAMS_USER_ID = 'teams-user-fixture-1'
const TEAMS_SERVICE_URL = 'https://smba.trafficmanager.net/amer/'

const TARGET: FakeTeamsTarget = {
  targetId: 'teams:tenant-gate',
  hostRef: 'host-teams-tenant-gate',
  namespace: 'channels',
  name: 'teams-tenant-gate',
  providerWorkspaceId: TENANT,
  appId: 'teams-app-tenant-gate',
}

let createServer: (cfg: ReaderConfig) => http.Server
let controlApi: FakeControlApi
let channelReader: FakeChannelReader
let cfg: ReaderConfig
let consoleWarn: ReturnType<typeof vi.spyOn>
let consoleLog: ReturnType<typeof vi.spyOn>
let consoleError: ReturnType<typeof vi.spyOn>
let activitySequence = 0

function personalMessage(tenant: string): string {
  activitySequence += 1
  const id = `teams-tenant-gate-activity-${activitySequence}`
  return JSON.stringify({
    type: 'message',
    id,
    text: 'status please',
    serviceUrl: TEAMS_SERVICE_URL,
    from: { id: TEAMS_USER_ID },
    conversation: { id: `a:personal-${id}`, conversationType: 'personal', tenantId: tenant },
    channelData: { tenant: { id: tenant } },
  })
}

async function post(body: string): Promise<{ status: number; body: unknown }> {
  const server = createServer(cfg)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = new URL('http://127.0.0.1')
  url.port = String((server.address() as AddressInfo).port)
  url.pathname = `/webhooks/teams/${encodeURIComponent(TARGET.targetId)}`
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer teams-fake-token' },
      body,
    })
    return { status: response.status, body: await response.json() }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

/** The reader's structured log entries with this message, in order. */
function logEntries(spy: ReturnType<typeof vi.spyOn>, msg: string): Record<string, unknown>[] {
  return spy.mock.calls
    .map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
    .filter(entry => entry.msg === msg)
}

/** Every line the reader wrote, raw, for the redaction checks. */
function allLogLines(): string[] {
  return [consoleWarn, consoleLog, consoleError].flatMap(spy => spy.mock.calls.map(call => String(call[0])))
}

describe('B-05: the Teams tenant gate logs its refusal without the tenant ids', () => {
  beforeAll(async () => {
    ;({ createServer } = await import('../src/server.js'))
    controlApi = await startFakeControlApi({ slackTargets: [], teamsTargets: [TARGET] })
    channelReader = await startFakeChannelReader()
    cfg = {
      port: 0,
      mcpHostBaseUrl: '',
      mcpHostRef: '',
      mcpHostTargets: [],
      enabledMedia: new Set(['teams']),
      mcpHostTimeoutMs: 5000,
      mcpHostMessageTimeoutMs: 120_000,
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 120,
      controlApiBaseUrl: controlApi.baseUrl,
      controlApiToken: 'control-api-test-token',
      controlApiTimeoutMs: 4000,
      channelReaderUrlTemplate: channelReader.urlTemplate,
      channelReaderHandoffToken: 'handoff-test-token',
      channelReaderHandoffTimeoutMs: 5000,
    }
  })

  afterAll(async () => {
    await controlApi.close()
    await channelReader.close()
  })

  beforeEach(() => {
    channelReader.handoffs.length = 0
    channelReader.setResponder(null)
    controlApi.teamsResolveCalls.length = 0
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    { label: 'another tenant', tenant: OTHER_TENANT, letterCaseOnly: false },
    { label: 'the same tenant in upper case', tenant: TENANT.toUpperCase(), letterCaseOnly: true },
  ])('$label: 403 teams_tenant_mismatch, one warn line, no hand-off', async ({ tenant, letterCaseOnly }) => {
    expect(await post(personalMessage(tenant))).toEqual({
      status: 403,
      body: { error: 'teams_tenant_mismatch' },
    })
    // Witness: the request authenticated and resolved its target, so it reached the gate.
    expect(controlApi.teamsResolveCalls).toEqual([TARGET.targetId])
    expect(channelReader.handoffs).toHaveLength(0)
    const entries = logEntries(consoleWarn, 'teams_tenant_mismatch')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      level: 'warn',
      module: 'server',
      targetId: TARGET.targetId,
      communicationChannelRef: `${TARGET.namespace}/${TARGET.name}`,
      letterCaseOnly,
    })
    for (const line of allLogLines()) {
      const lower = line.toLowerCase()
      expect(lower).not.toContain(TENANT)
      expect(lower).not.toContain(OTHER_TENANT)
    }
  })

  it('the spec tenant itself: handed off, no tenant-gate log line', async () => {
    expect(await post(personalMessage(TENANT))).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(TARGET.hostRef)
    expect(logEntries(consoleWarn, 'teams_tenant_mismatch')).toHaveLength(0)
  })
})

describe('Teams webhook: the token check receives the activity service URL', () => {
  beforeAll(async () => {
    ;({ createServer } = await import('../src/server.js'))
    controlApi = await startFakeControlApi({ slackTargets: [], teamsTargets: [TARGET] })
    channelReader = await startFakeChannelReader()
    cfg = {
      port: 0,
      mcpHostBaseUrl: '',
      mcpHostRef: '',
      mcpHostTargets: [],
      enabledMedia: new Set(['teams']),
      mcpHostTimeoutMs: 5000,
      mcpHostMessageTimeoutMs: 120_000,
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 120,
      controlApiBaseUrl: controlApi.baseUrl,
      controlApiToken: 'control-api-test-token',
      controlApiTimeoutMs: 4000,
      channelReaderUrlTemplate: channelReader.urlTemplate,
      channelReaderHandoffToken: 'handoff-test-token',
      channelReaderHandoffTimeoutMs: 5000,
    }
  })

  afterAll(async () => {
    await controlApi.close()
    await channelReader.close()
  })

  beforeEach(() => {
    channelReader.handoffs.length = 0
    channelReader.setResponder(null)
    controlApi.teamsResolveCalls.length = 0
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(verifyTeamsAuthorization).mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('passes the activity service URL and the target app id to the Teams token check', async () => {
    expect(await post(personalMessage(TENANT))).toEqual({ status: 200, body: { ok: true } })
    expect(await waitForHandoffs(channelReader, 1)).toHaveLength(1)
    expect(vi.mocked(verifyTeamsAuthorization)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(verifyTeamsAuthorization)).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceUrl: TEAMS_SERVICE_URL,
        appId: TARGET.appId,
      })
    )
  })

  it("answers 401 with the token check's error", async () => {
    vi.mocked(verifyTeamsAuthorization).mockResolvedValueOnce({
      ok: false,
      error: 'teams_activity_service_url_missing',
    })
    expect(await post(personalMessage(TENANT))).toEqual({
      status: 401,
      body: { error: 'teams_activity_service_url_missing' },
    })
    // Witness: the route resolved the target before calling the token check.
    expect(controlApi.teamsResolveCalls).toEqual([TARGET.targetId])
    expect(channelReader.handoffs).toHaveLength(0)
  })
})
