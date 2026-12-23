// The Microsoft 365 group id of the team in the hand-off to channel-reader, through the real
// server and the real clients. The peers are fakes on loopback ports chosen at run time;
// only the Teams token check is mocked.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import { verifyTeamsAuthorization } from '../src/teamsAuth.js'
import {
  TEAMS_ACTIVITY,
  teamsCardPress,
  teamsChannelPost,
  teamsGroupMessage,
  teamsPersonalMessage,
  teamsThreadReply,
} from './fixtures/teamsActivities.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  startFakeChannelReader,
  startFakeControlApi,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn(),
}))

type Activity = Record<string, unknown>
type Answer = { status: number; body: unknown }

const TARGET_ID = 'teams:team-group-target'
const HOST_REF = 'host-teams-team-group'
const RUN_ID = '00000000-0000-4000-8000-0000000000a2'
const ACCEPTED: Answer = { status: 200, body: { ok: true } }

let sequence = 0
/** A new Teams message id; the reader marks each one as seen for its whole process. */
function nextId(): string {
  sequence += 1
  return String(1_700_000_200_000 + sequence)
}

function originOf(running: http.Server): string {
  const url = new URL('http://127.0.0.1')
  url.port = String((running.address() as AddressInfo).port)
  return url.origin
}

let controlApi: FakeControlApi
let channelReader: FakeChannelReader
let server: http.Server
let consoleWarn: ReturnType<typeof vi.spyOn>

async function post(activity: Activity): Promise<Answer> {
  const response = await fetch(
    `${originOf(server)}/webhooks/teams/${encodeURIComponent(TARGET_ID)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-teams-token' },
      body: JSON.stringify(activity),
    }
  )
  return { status: response.status, body: await response.json() }
}

/** The body channel-reader received for an activity that is handed off. */
async function handedOff(activity: Activity): Promise<Activity> {
  expect(await post(activity)).toEqual(ACCEPTED)
  return vi.waitFor(() => {
    const handoff = channelReader.handoffs.find(
      ({ body }) => body.providerMessageId === activity.id
    )
    if (!handoff) throw new Error('the activity has not been handed off')
    expect(handoff.path).toBe('/internal/teams/handoff')
    return handoff.body
  })
}

beforeAll(async () => {
  controlApi = await startFakeControlApi({
    slackTargets: [],
    teamsTargets: [
      {
        targetId: TARGET_ID,
        hostRef: HOST_REF,
        namespace: 'channels',
        name: 'teams-team-group',
        providerWorkspaceId: TEAMS_ACTIVITY.tenantId,
        appId: 'fixture-app',
      },
    ],
  })
  channelReader = await startFakeChannelReader()
  const cfg: ReaderConfig = {
    port: 0,
    mcpHostBaseUrl: '',
    mcpHostRef: '',
    mcpHostTargets: [],
    enabledMedia: new Set(['teams']),
    mcpHostTimeoutMs: 5000,
    mcpHostMessageTimeoutMs: 5000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 10_000,
    controlApiBaseUrl: controlApi.baseUrl,
    controlApiToken: 'control-api-test-token',
    controlApiTimeoutMs: 5000,
    channelReaderUrlTemplate: channelReader.urlTemplate,
    channelReaderHandoffToken: 'handoff-test-token',
    channelReaderHandoffTimeoutMs: 5000,
  }
  server = createServer(cfg)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await controlApi.close()
  await channelReader.close()
})

beforeEach(() => {
  channelReader.handoffs.length = 0
  controlApi.teamsThreadRequests.length = 0
  controlApi.setTeamsThreadState(TARGET_ID, 'none')
  vi.mocked(verifyTeamsAuthorization).mockReset().mockResolvedValue({ ok: true })
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  consoleWarn.mockRestore()
})

describe('the team group id of a hand-off', () => {
  it.each<[string, () => Activity, Activity]>([
    [
      'a channel post that mentions the bot',
      () => teamsChannelPost({ id: nextId() }),
      { mentionedTargetBot: true },
    ],
    [
      'a mention inside a thread',
      () => teamsChannelPost({ id: nextId(), threadRootId: TEAMS_ACTIVITY.threadRootId }),
      { mentionedTargetBot: true, providerThreadRootId: TEAMS_ACTIVITY.threadRootId },
    ],
    [
      'a typed command that does not name the bot',
      () => teamsChannelPost({ id: nextId(), text: '/approve', entities: [] }),
      { mentionedTargetBot: false, content: '/approve' },
    ],
    [
      'a pressed download button',
      () => teamsCardPress(`workflow_result_run:${RUN_ID}`, { id: nextId() }),
      { mentionedTargetBot: false, workflowRunId: RUN_ID },
    ],
  ])('%s carries it', async (_name, build, expected) => {
    expect(await handedOff(build())).toMatchObject({
      ...expected,
      providerTeamGroupId: TEAMS_ACTIVITY.teamGroupId,
    })
  })

  it('a reply without a mention in a thread the bot follows alone carries it', async () => {
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    expect(await handedOff(teamsThreadReply({ id: nextId() }))).toMatchObject({
      mentionedTargetBot: false,
      providerTeamGroupId: TEAMS_ACTIVITY.teamGroupId,
    })
    // control-api was asked about the same team.
    expect(controlApi.teamsThreadRequests.map(({ body }) => body.teamGroupId)).toEqual([
      TEAMS_ACTIVITY.teamGroupId,
    ])
  })

  it.each<[string, () => Activity]>([
    ['a group chat', () => teamsGroupMessage({ id: nextId() })],
    ['a personal chat', () => teamsPersonalMessage({ id: nextId() })],
    [
      'a channel message whose team has no group id',
      () => {
        const post = teamsChannelPost({ id: nextId() })
        const channelData = post.channelData as Activity
        return { ...post, channelData: { ...channelData, team: { id: TEAMS_ACTIVITY.channelId } } }
      },
    ],
    [
      'a channel message whose team group id is not a GUID',
      () => {
        const post = teamsChannelPost({ id: nextId() })
        const channelData = post.channelData as Activity
        return { ...post, channelData: { ...channelData, team: { aadGroupId: 'fixture-team' } } }
      },
    ],
  ])('%s is handed off without the field', async (_name, build) => {
    const body = await handedOff(build())
    expect(body).toMatchObject({ mentionedTargetBot: expect.any(Boolean) })
    expect(body).not.toHaveProperty('providerTeamGroupId')
  })
})
