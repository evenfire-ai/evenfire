// PR07 S1 (R45, I26): the Teams filter does not read the stored `replyOnlyWhenMentioned`
// that control-api still sends for one release. Whatever the option (true, false or
// unset), a personal chat is acted on, a channel message is acted on only when it
// mentions the bot, and a run-id button click is acted on without a mention.
//
// The tests run the real server and the real control-api and channel-reader clients
// against a fake control-api (Teams resolve) and a fake channel-reader. Only the Teams
// token check is mocked.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { TEAMS_ACTIVITY, teamsOwnMention } from './fixtures/teamsActivities.js'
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

const TENANT_ID = 'tenant-fixture-1'
const TEAMS_USER_ID = 'teams-user-fixture-1'
const TEAMS_SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const WORKFLOW_RUN_ID = '11111111-2222-3333-4444-555555555555'
const RUN_VALUE = `workflow_result_run:${WORKFLOW_RUN_ID}`

type Option = true | false | 'unset'

function teamsTarget(option: Option): FakeTeamsTarget {
  const suffix = option === 'unset' ? 'unset' : option ? 'on' : 'off'
  return {
    targetId: `teams:admission-${suffix}`,
    hostRef: `host-teams-admission-${suffix}`,
    namespace: 'channels',
    name: `teams-admission-${suffix}`,
    providerWorkspaceId: TENANT_ID,
    ...(option === 'unset' ? {} : { replyOnlyWhenMentioned: option }),
    appId: `teams-app-admission-${suffix}`,
  }
}

const OPTIONS: Option[] = [true, false, 'unset']
const TARGETS = new Map(OPTIONS.map(option => [option, teamsTarget(option)]))

let createServer: (cfg: ReaderConfig) => http.Server
let controlApi: FakeControlApi
let channelReader: FakeChannelReader
let cfg: ReaderConfig
let activitySequence = 0

type Conversation = 'personal' | 'channel'

function activity(params: {
  conversation: Conversation
  text: string
  entities?: Record<string, unknown>[]
  value?: Record<string, unknown>
}): { id: string; body: string } {
  activitySequence += 1
  const id = `teams-admission-activity-${activitySequence}`
  const conversation =
    params.conversation === 'personal'
      ? {
          conversation: {
            id: `a:personal-${id}`,
            conversationType: 'personal',
            tenantId: TENANT_ID,
          },
          channelData: { tenant: { id: TENANT_ID } },
        }
      : {
          conversation: {
            id: `19:admission-channel@thread.tacv2;messageid=root-${id}`,
            conversationType: 'channel',
            tenantId: TENANT_ID,
          },
          channelData: {
            tenant: { id: TENANT_ID },
            channel: { id: '19:admission-channel@thread.tacv2' },
          },
        }
  return {
    id,
    body: JSON.stringify({
      type: 'message',
      id,
      text: params.text,
      ...(params.value ? { value: params.value } : {}),
      serviceUrl: TEAMS_SERVICE_URL,
      from: { id: TEAMS_USER_ID },
      recipient: { id: TEAMS_ACTIVITY.botId },
      entities: params.entities ?? [],
      ...conversation,
    }),
  }
}

async function post(
  target: FakeTeamsTarget,
  body: string
): Promise<{ status: number; body: unknown }> {
  const server = createServer(cfg)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = new URL('http://127.0.0.1')
  url.port = String((server.address() as AddressInfo).port)
  url.pathname = `/webhooks/teams/${encodeURIComponent(target.targetId)}`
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

describe('PR07 S1 R45: the Teams filter does not read the stored option', () => {
  beforeAll(async () => {
    ;({ createServer } = await import('../src/server.js'))
    controlApi = await startFakeControlApi({
      slackTargets: [],
      teamsTargets: [...TARGETS.values()],
    })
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
  })

  it.each(OPTIONS)(
    'stored option %s: a channel message without a mention is ignored',
    async option => {
      const target = TARGETS.get(option)!
      const ignored = activity({ conversation: 'channel', text: 'status please' })
      expect(await post(target, ignored.body)).toEqual({
        status: 200,
        body: { ok: true, ignored: true },
      })
      // Witness of the empty hand-off list: the reader resolved the target, so the activity
      // reached the filter; then a mentioned message in the same channel is handed off.
      expect(controlApi.teamsResolveCalls).toEqual([target.targetId])
      const mentioned = activity({
        conversation: 'channel',
        text: `<at>${TEAMS_ACTIVITY.botName}</at> status please`,
        entities: [teamsOwnMention()],
      })
      expect(await post(target, mentioned.body)).toEqual({ status: 200, body: { ok: true } })
      const handoffs = await waitForHandoffs(channelReader, 1)
      expect(handoffs).toHaveLength(1)
      expect(handoffs[0]!.host).toBe(target.hostRef)
      expect(handoffs[0]!.body).toMatchObject({
        kind: 'teams.message',
        providerEventId: expect.stringContaining(mentioned.id),
      })
    }
  )

  it.each(OPTIONS)(
    'stored option %s: a personal chat message without a mention is handed off',
    async option => {
      const target = TARGETS.get(option)!
      const personal = activity({ conversation: 'personal', text: 'status please' })
      expect(await post(target, personal.body)).toEqual({ status: 200, body: { ok: true } })
      const handoffs = await waitForHandoffs(channelReader, 1)
      expect(handoffs).toHaveLength(1)
      expect(handoffs[0]!.host).toBe(target.hostRef)
      expect(handoffs[0]!.body).toMatchObject({ kind: 'teams.message', content: 'status please' })
    }
  )

  it.each(OPTIONS)(
    'stored option %s: a run-id button click in a channel is handed off without a mention',
    async option => {
      const target = TARGETS.get(option)!
      const click = activity({
        conversation: 'channel',
        text: RUN_VALUE,
        value: { action: RUN_VALUE },
      })
      expect(await post(target, click.body)).toEqual({ status: 200, body: { ok: true } })
      const handoffs = await waitForHandoffs(channelReader, 1)
      expect(handoffs).toHaveLength(1)
      expect(handoffs[0]!.host).toBe(target.hostRef)
      expect(handoffs[0]!.body).toMatchObject({
        kind: 'teams.message',
        workflowRunId: WORKFLOW_RUN_ID,
      })
    }
  )
})
