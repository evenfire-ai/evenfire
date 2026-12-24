import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import type http from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'

// The Slack bot identity lane (scripts/e2e/e2e-slack-bot-identity.sh) replays
// envelopes.json against the deployed reader and fails a scenario when the reader's
// answer to a delivery differs from its `expect`, or when channel-reader's `accepted:`
// duplicate lines differ from `expectAcceptDuplicates`. This test replays the same
// fixture through `createServer`, with the lane's own replay and verdict code, so a
// fixture that no longer matches the reader is found without a cluster.

vi.mock('../src/controlApiClient.js', () => ({
  resolveTeamsTarget: vi.fn(),
  resolveCommunicationChannelRef: vi.fn(),
  sendSlackTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  sendTeamsTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  updateSlackTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  updateTeamsTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  verifySlackTargetSignature: vi.fn(),
}))

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn().mockResolvedValue({ ok: true }),
}))

const FIXTURE_PATH = new URL(
  '../../scripts/e2e/fake-slack-provider/envelopes.json',
  import.meta.url
)
const PROVIDER_PATH = new URL('../../scripts/e2e/fake-slack-provider/server.cjs', import.meta.url)
const HANDOFF_TOKEN = 'fixture-handoff-token'
// The lane's context-read scenarios, by the id each name starts with.
const CONTEXT_SCENARIO_IDS = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'] as const

type AppKey = 'A' | 'B'
type Verdict = 'handoff' | 'ignored' | 'rejected' | 'unexpected'

type Fixture = {
  fixtureEpochSeconds: number
  workspace: { teamId: string }
  apps: Record<AppKey, { botUserId: string }>
  scenarios: Array<{
    name: string
    expectAcceptDuplicates: number
    deliveries: Array<{ app: AppKey; expect: Verdict; payload: Record<string, unknown> }>
  }>
}

type ReplayResult = {
  deliveries: Array<{
    scenario: string
    index: number
    app: AppKey
    expect: Verdict
    status: number
    verdict: Verdict
    error?: string
  }>
}

type AppsConfig = {
  readerOrigin: string
  apps: Record<AppKey, { token: string; signingSecret: string; namespace: string; name: string }>
}

type FakeSlackProvider = {
  replay: (fixture: Fixture, appsConfig: AppsConfig, runEpoch: number) => Promise<ReplayResult>
  slackTargetId: (namespace: string, name: string) => string
}

const provider = createRequire(import.meta.url)(PROVIDER_PATH.pathname) as FakeSlackProvider
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Fixture

// One CommunicationChannel per app, with the names lane-objects.cjs gives them; the lane
// passes the namespace at run time, so this one is local to the test.
const LANE_CHANNELS: Record<AppKey, { namespace: string; name: string }> = {
  A: { namespace: 'slack-lane-fixture', name: 'lane-slack-a' },
  B: { namespace: 'slack-lane-fixture', name: 'lane-slack-b' },
}

async function startReceiver(): Promise<{
  urlTemplate: string
  received: string[]
  close: () => Promise<void>
}> {
  const received: string[] = []
  const server = createHttpServer((req, res) => {
    req.resume()
    req.on('end', () => {
      received.push(req.url || '/')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    urlTemplate: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

function makeConfig(channelReaderUrlTemplate: string, mcpHostBaseUrl: string): ReaderConfig {
  return {
    port: 0,
    mcpHostBaseUrl,
    mcpHostRef: 'test-host',
    mcpHostTargets: [{ hostRef: 'test-host', baseUrl: mcpHostBaseUrl }],
    enabledMedia: new Set(['slack']),
    mcpHostTimeoutMs: 5000,
    mcpHostMessageTimeoutMs: 120_000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 1000,
    controlApiBaseUrl: '',
    controlApiToken: '',
    controlApiTimeoutMs: 4000,
    channelReaderUrlTemplate,
    channelReaderHandoffToken: HANDOFF_TOKEN,
    channelReaderHandoffTimeoutMs: 5000,
  }
}

let createServer: typeof import('../src/server.js').createServer
let verifySlackTargetSignature: ReturnType<typeof vi.fn>

beforeEach(async () => {
  vi.clearAllMocks()
  ;({ createServer } = await import('../src/server.js'))
  const controlApi = await import('../src/controlApiClient.js')
  verifySlackTargetSignature = vi.mocked(controlApi.verifySlackTargetSignature)
})

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * control-api, faked per app: the target of each app's route answers with that app's
 * bot user id from the fixture and thread state `sole` for a reply in a thread whose first
 * post is that bot's (M5 and M6: control-api inserts the row of such a thread and then
 * reads it), else `none` (M2's thread holds human posts only, and its mentions are acted on
 * for their text), as the real client returns it: the bot id only for a `required` request,
 * the thread state only for a request that sent `opensThread`.
 */
function fakeControlApiPerApp(): void {
  const appByTarget = new Map<string, AppKey>(
    (['A', 'B'] as const).map(app => [
      provider.slackTargetId(LANE_CHANNELS[app].namespace, LANE_CHANNELS[app].name),
      app,
    ])
  )
  verifySlackTargetSignature.mockImplementation(
    async (
      _cfg: unknown,
      params: { targetId: string; botIdentity: string; opensThread?: boolean; rawBody: Buffer }
    ) => {
      const app = appByTarget.get(params.targetId)
      if (!app) throw new Error(`verify request for an unknown target ${params.targetId}`)
      const channel = LANE_CHANNELS[app]
      const { event } = JSON.parse(params.rawBody.toString('utf8')) as {
        event: { parent_user_id?: string }
      }
      const follows =
        params.opensThread === true && event.parent_user_id === fixture.apps[app].botUserId
      return {
        ok: true,
        hostRef: 'test-host',
        communicationChannelRef: `${channel.namespace}/${channel.name}`,
        providerWorkspaceId: fixture.workspace.teamId,
        replyInThreads: false,
        channelName: channel.name,
        channelNamespace: channel.namespace,
        botUserId: params.botIdentity === 'required' ? fixture.apps[app].botUserId : null,
        threadState: params.opensThread === undefined ? null : follows ? 'sole' : 'none',
      }
    }
  )
}

describe('Slack bot identity lane fixture (envelopes.json)', () => {
  it('the lane fixture matches the head reader', async () => {
    fakeControlApiPerApp()
    const channelReader = await startReceiver()
    const mcpHost = await startReceiver()
    const server: http.Server = createServer(
      makeConfig(channelReader.urlTemplate, mcpHost.urlTemplate)
    )
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const appsConfig: AppsConfig = {
        readerOrigin: `http://127.0.0.1:${port}`,
        apps: {
          A: {
            token: 'fixture-bot-token-a',
            signingSecret: 'fixture-signing-secret-a',
            ...LANE_CHANNELS.A,
          },
          B: {
            token: 'fixture-bot-token-b',
            signingSecret: 'fixture-signing-secret-b',
            ...LANE_CHANNELS.B,
          },
        },
      }
      const result = await provider.replay(fixture, appsConfig, Math.floor(Date.now() / 1000))

      // Witness: every delivery of the fixture was replayed, both answers occur, each
      // reached the reader's gate through a verify request, and each hand-off reached
      // channel-reader.
      const fixtureDeliveries = fixture.scenarios.reduce((n, s) => n + s.deliveries.length, 0)
      expect(fixtureDeliveries).toBeGreaterThan(0)
      expect(result.deliveries).toHaveLength(fixtureDeliveries)
      const verdicts = result.deliveries.map(delivery => delivery.verdict)
      expect(verdicts).toContain('handoff')
      expect(verdicts).toContain('ignored')
      expect(verifySlackTargetSignature).toHaveBeenCalledTimes(fixtureDeliveries)
      expect(channelReader.received).toHaveLength(
        verdicts.filter(verdict => verdict === 'handoff').length
      )
      expect(mcpHost.received).toHaveLength(0)

      // The context-read scenarios (E2E-0, M1-M6) are among those replayed, each with
      // every one of its deliveries: the count above holds whatever the fixture's names.
      for (const id of CONTEXT_SCENARIO_IDS) {
        const named = fixture.scenarios.filter(scenario => scenario.name.startsWith(`${id} `))
        expect(
          named.map(scenario => scenario.name),
          `${id} in envelopes.json`
        ).toHaveLength(1)
        const replayed = result.deliveries.filter(delivery => delivery.scenario === named[0].name)
        expect(replayed.length, `${id} deliveries replayed`).toBeGreaterThan(0)
        expect(replayed).toHaveLength(named[0].deliveries.length)
      }

      // Every delivery's answer equals its `expect`.
      const verdictMismatches = result.deliveries
        .filter(delivery => delivery.verdict !== delivery.expect)
        .map(
          delivery =>
            `${delivery.scenario} #${delivery.index} app ${delivery.app}: expected ${delivery.expect}, reader answered ${delivery.verdict} (${delivery.status}${delivery.error ? ` ${delivery.error}` : ''})`
        )

      // Per scenario, the hand-offs beyond the first per app are the twins channel-reader
      // logs as `accepted:` duplicates: they equal `expectAcceptDuplicates`.
      const duplicateMismatches: string[] = []
      for (const scenario of fixture.scenarios) {
        const handoffsPerApp = new Map<AppKey, number>()
        for (const delivery of result.deliveries) {
          if (delivery.scenario !== scenario.name || delivery.verdict !== 'handoff') continue
          handoffsPerApp.set(delivery.app, (handoffsPerApp.get(delivery.app) ?? 0) + 1)
        }
        let twins = 0
        for (const count of handoffsPerApp.values()) twins += count - 1
        if (twins !== scenario.expectAcceptDuplicates) {
          duplicateMismatches.push(
            `${scenario.name}: expectAcceptDuplicates ${scenario.expectAcceptDuplicates}, reader hand-offs give ${twins}`
          )
        }
      }

      expect({ verdictMismatches, duplicateMismatches }).toEqual({
        verdictMismatches: [],
        duplicateMismatches: [],
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await channelReader.close()
      await mcpHost.close()
    }
  })
})
