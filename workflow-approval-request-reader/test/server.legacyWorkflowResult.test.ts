// PR01 r1 S119 (R123, R123b, R123c, S-109, X113): the reader no longer recognizes the
// legacy `workflow_result:<id>` action. Its only producer, a Slack block in
// channel-reader, was removed in 404960c73e, and no Teams producer ever existed. Run-id
// clicks (`workflow_result_run:<uuid>`) keep their hand-off with `workflowRunId`.
//
// The tests run the real server, the real control-api and channel-reader clients, a fake
// control-api (Slack verify-signature and Teams resolve) and a fake channel-reader. Only
// the Teams token check is mocked.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { HUMAN_USER_ID, SLACK_CHANNEL_ID, SLACK_TEAM_ID } from './fixtures/slackCapture.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeSlackTarget,
  type FakeTeamsTarget,
  type RecordedHandoff,
  startFakeChannelReader,
  startFakeControlApi,
  waitForHandoffs,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn().mockResolvedValue({ ok: true }),
}))

const WORKFLOW_RUN_ID = '11111111-2222-3333-4444-555555555555'
const LEGACY_VALUE = 'workflow_result:abc'
const RUN_VALUE = `workflow_result_run:${WORKFLOW_RUN_ID}`
const RUN_CONTENT = 'Download the completed workflow result'
const TENANT_ID = 'tenant-1'
const TEAMS_USER_ID = 'teams-user-1'
const TEAMS_SERVICE_URL = 'https://smba.trafficmanager.net/amer/'

const SLACK_TARGET: FakeSlackTarget = {
  targetId: 'slack:legacy-result',
  hostRef: 'host-slack-legacy-result',
  namespace: 'channels',
  name: 'slack-legacy-result',
  botUserId: 'UBOTA',
  providerWorkspaceId: SLACK_TEAM_ID,
  replyOnlyWhenMentioned: true,
}

// A Teams target: in a channel, only a mention or a run-id click passes, whatever the
// stored option.
const TEAMS_TARGET: FakeTeamsTarget = {
  targetId: 'teams:legacy-result',
  hostRef: 'host-teams-legacy-result',
  namespace: 'channels',
  name: 'teams-legacy-result',
  providerWorkspaceId: TENANT_ID,
  replyOnlyWhenMentioned: true,
  appId: 'teams-app-legacy-result',
}

let createServer: (cfg: ReaderConfig) => http.Server
let controlApi: FakeControlApi
let channelReader: FakeChannelReader
let cfg: ReaderConfig

async function post(
  medium: 'slack' | 'teams',
  targetId: string,
  body: string,
  headers: Record<string, string>
): Promise<{ status: number; body: unknown }> {
  const server = createServer(cfg)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = new URL('http://127.0.0.1')
  url.port = String((server.address() as AddressInfo).port)
  url.pathname = `/webhooks/${medium}/${encodeURIComponent(targetId)}`
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    })
    return { status: response.status, body: await response.json() }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

/** A signed Slack interactive callback for one button value, form-encoded as Slack sends it. */
async function clickSlack(value: string, triggerId: string): Promise<{ status: number; body: unknown }> {
  const payload = {
    type: 'block_actions',
    trigger_id: triggerId,
    user: { id: HUMAN_USER_ID },
    team: { id: SLACK_TEAM_ID },
    channel: { id: SLACK_CHANNEL_ID },
    message: { ts: '1800000999.000100' },
    actions: [{ value, action_ts: '1800000999.000200' }],
  }
  return post('slack', SLACK_TARGET.targetId, new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), {
    'content-type': 'application/x-www-form-urlencoded',
    'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
    'x-slack-signature': 'v0=fake-signature',
  })
}

/**
 * A Teams `messageBack` click as channel-reader's adaptive card produces it
 * (`channel-reader/src/channels/teams.ts:127-139`): the action value is both the
 * activity's `text` and its `value.action`, and the activity carries no mention.
 */
async function clickTeams(
  value: string,
  activityId: string,
  conversation: 'personal' | 'channel'
): Promise<{ status: number; body: unknown }> {
  const activity =
    conversation === 'personal'
      ? {
          conversation: {
            id: `a:personal-${activityId}`,
            conversationType: 'personal',
            tenantId: TENANT_ID,
          },
          channelData: { tenant: { id: TENANT_ID } },
        }
      : {
          conversation: {
            id: `19:channel-1@thread.tacv2;messageid=root-${activityId}`,
            conversationType: 'channel',
            tenantId: TENANT_ID,
          },
          channelData: {
            tenant: { id: TENANT_ID },
            channel: { id: '19:channel-1@thread.tacv2' },
          },
        }
  const body = JSON.stringify({
    type: 'message',
    id: activityId,
    text: value,
    value: { action: value },
    serviceUrl: TEAMS_SERVICE_URL,
    from: { id: TEAMS_USER_ID },
    ...activity,
  })
  return post('teams', TEAMS_TARGET.targetId, body, { authorization: 'Bearer teams-fake-token' })
}

/** No hand-off of any test carries the legacy content (S-109). */
function expectNoLegacyContent(handoffs: RecordedHandoff[]): void {
  for (const handoff of handoffs) {
    expect(handoff.body.content).not.toBe('download result abc')
  }
}

describe('legacy workflow_result actions are no longer recognized', () => {
  beforeAll(async () => {
    ;({ createServer } = await import('../src/server.js'))
    controlApi = await startFakeControlApi({
      slackTargets: [SLACK_TARGET],
      teamsTargets: [TEAMS_TARGET],
    })
    channelReader = await startFakeChannelReader()
    cfg = {
      port: 0,
      mcpHostBaseUrl: '',
      mcpHostRef: '',
      mcpHostTargets: [],
      enabledMedia: new Set(['slack', 'teams']),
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
  })

  it('a Slack legacy click is an invalid decision, and a run-id click is handed off', async () => {
    const legacy = await clickSlack(LEGACY_VALUE, 'trigger-legacy-slack-1')
    // Witness of the zero count below: the click reached the decision path and was refused.
    expect(legacy).toEqual({ status: 400, body: { error: 'invalid_decision_payload' } })

    const run = await clickSlack(RUN_VALUE, 'trigger-run-slack-1')
    expect(run).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(SLACK_TARGET.hostRef)
    expect(handoffs[0]!.path).toBe('/internal/slack/handoff')
    expect(handoffs[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: RUN_CONTENT,
      workflowRunId: WORKFLOW_RUN_ID,
    })
    expectNoLegacyContent(handoffs)
  })

  it('a Teams legacy action in a personal conversation is handed off as an ordinary message', async () => {
    const legacy = await clickTeams(LEGACY_VALUE, 'teams-legacy-personal-1', 'personal')
    expect(legacy).toEqual({ status: 200, body: { ok: true } })

    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(TEAMS_TARGET.hostRef)
    expect(handoffs[0]!.path).toBe('/internal/teams/handoff')
    expect(handoffs[0]!.body).toMatchObject({ kind: 'teams.message', content: LEGACY_VALUE })
    expect(handoffs[0]!.body).not.toHaveProperty('workflowRunId')
    expectNoLegacyContent(handoffs)
  })

  it('a Teams run-id click in a personal conversation is handed off with its run id', async () => {
    const run = await clickTeams(RUN_VALUE, 'teams-run-personal-1', 'personal')
    expect(run).toEqual({ status: 200, body: { ok: true } })

    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(TEAMS_TARGET.hostRef)
    expect(handoffs[0]!.path).toBe('/internal/teams/handoff')
    expect(handoffs[0]!.body).toMatchObject({
      kind: 'teams.message',
      content: RUN_CONTENT,
      workflowRunId: WORKFLOW_RUN_ID,
    })
    expectNoLegacyContent(handoffs)
  })

  it('a Teams legacy action in a mention-only channel is ignored, and a run-id click there is handed off', async () => {
    const legacy = await clickTeams(LEGACY_VALUE, 'teams-legacy-channel-1', 'channel')
    // Witness of the zero count below: the channel filter answered for this activity.
    expect(legacy).toEqual({ status: 200, body: { ok: true, ignored: true } })

    const run = await clickTeams(RUN_VALUE, 'teams-run-channel-1', 'channel')
    expect(run).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(TEAMS_TARGET.hostRef)
    expect(handoffs[0]!.body).toMatchObject({
      kind: 'teams.message',
      content: RUN_CONTENT,
      workflowRunId: WORKFLOW_RUN_ID,
    })
    expectNoLegacyContent(handoffs)
  })
})
