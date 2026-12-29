// What the reader itself tells the sender of a message or a `verify` command that did not
// reach the agent, and of a message that is only the bot's mention. The real server and the
// real control-api and channel-reader clients run against fakes on loopback ports chosen at
// run time; only the Teams token check is mocked, and a hand-off can be made to throw.
// Every case that sends no notice is followed, in the same conversation, by one that does:
// it proves that the path works and that the silent case did not use up the notice.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  handoffSlackEnrollmentToChannelReader,
  handoffSlackMessageToChannelReader,
  handoffTeamsEnrollmentToChannelReader,
  handoffTeamsFileConsentToChannelReader,
  handoffTeamsMessageToChannelReader,
} from '../src/channelReaderClient.js'
import type { ReaderConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import { verifyTeamsAuthorization } from '../src/teamsAuth.js'
import {
  BOT_A_USER_ID,
  BOT_B_USER_ID,
  HUMAN_USER_ID,
  OTHER_HUMAN_USER_ID,
  SLACK_CHANNEL_ID,
  SLACK_DM_CHANNEL_ID,
  SLACK_TEAM_ID,
  type SlackEventType,
  mention,
  slackBotPostEvent,
  slackHumanEvent,
} from './fixtures/slackCapture.js'
import {
  CAPTURE_A_SHARE_COMMENT_APP_MENTION,
  CAPTURE_A_SHARE_COMMENT_MESSAGE,
  SHARE_CAPTURE_BOT_A_USER_ID,
  SHARE_CAPTURE_CHANNEL_ID,
  SHARE_CAPTURE_HUMAN_USER_ID,
  SHARE_CAPTURE_TEAM_ID,
} from './fixtures/slackShareCapture.js'
import {
  TEAMS_ACTIVITY,
  TEAMS_QUOTE_TAG,
  teamsCardPress,
  teamsChannelPost,
  teamsGroupMessage,
  teamsGroupQuoteOfBot,
  teamsOwnMention,
  teamsPersonMention,
  teamsPersonalMessage,
  teamsQuoteOfBot,
  teamsQuoteOfPerson,
  teamsThreadReply,
} from './fixtures/teamsActivities.js'
import {
  type FakeChannelReader,
  type FakeChannelReaderAnswer,
  type FakeControlApi,
  type FakeSlackTarget,
  type FakeTeamsTarget,
  type RecordedSend,
  startFakeChannelReader,
  startFakeControlApi,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/teamsAuth.js', () => ({ verifyTeamsAuthorization: vi.fn() }))
// The real hand-offs, as spies: a test replaces one call to make it throw.
vi.mock('../src/channelReaderClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/channelReaderClient.js')>()
  return {
    ...actual,
    handoffSlackEnrollmentToChannelReader: vi.fn(actual.handoffSlackEnrollmentToChannelReader),
    handoffSlackMessageToChannelReader: vi.fn(actual.handoffSlackMessageToChannelReader),
    handoffTeamsEnrollmentToChannelReader: vi.fn(actual.handoffTeamsEnrollmentToChannelReader),
    handoffTeamsFileConsentToChannelReader: vi.fn(actual.handoffTeamsFileConsentToChannelReader),
    handoffTeamsMessageToChannelReader: vi.fn(actual.handoffTeamsMessageToChannelReader),
  }
})

type Json = Record<string, unknown>
type Answer = { status: number; body: unknown }
type Kind = 'message' | 'verify'

const ACCEPTED: Answer = { status: 200, body: { ok: true } }
const IGNORED: Answer = { status: 200, body: { ok: true, ignored: true } }
const RETRY: Answer = { status: 503, body: { error: 'channel_reader_retry' } }

const LOST_TEXT =
  "Your message may not have reached me. If I don't reply in a minute, send it again."
const UNCONFIRMED_TEXT = {
  slack:
    'I could not confirm whether this Slack account was linked. On the profile UI, open Social channels > Slack to check. If it is not linked there, request a new code and send it again.',
  teams:
    'I could not confirm whether this Teams account was linked. On the profile UI, open Social channels > Teams to check. If it is not linked there, request a new code and send it again.',
}
const EMPTY_TEXT = 'Tell me what you need in the same message as the mention.'
const ATTACHMENTS_TEXT =
  'File attachments are temporarily unavailable while the assistant service is upgrading. Please resend your message in a moment.'

// channel-reader's answers (channel-reader/src/handoffServer.ts and main.ts).
const UNAVAILABLE = { status: 503, body: { ok: false, error: 'slack_adapter_unavailable' } }
const HANDLER_THREW = { status: 500, body: { error: 'internal_error' } }
const REFUSED = { status: 400, body: { ok: false, error: 'invalid_slack_message_handoff' } }
const QUEUE_SATURATED = { status: 429, body: { ok: false, error: 'conversation_queue_saturated' } }
const UNSUPPORTED_KIND = { status: 400, body: { ok: false, error: 'unsupported_handoff_kind' } }

const SLACK: FakeSlackTarget = {
  targetId: 'slack:notices',
  hostRef: 'host-notices',
  namespace: 'channels',
  name: 'slack-notices',
  botUserId: BOT_A_USER_ID,
  providerWorkspaceId: SLACK_TEAM_ID,
}
const SLACK_REPLIES_IN_THREADS: FakeSlackTarget = {
  ...SLACK,
  targetId: 'slack:notices-threads',
  name: 'slack-notices-threads',
  replyInThreads: true,
}
const SLACK_SHARES: FakeSlackTarget = {
  ...SLACK,
  targetId: 'slack:notices-shares',
  name: 'slack-notices-shares',
  botUserId: SHARE_CAPTURE_BOT_A_USER_ID,
  providerWorkspaceId: SHARE_CAPTURE_TEAM_ID,
}
const TEAMS: FakeTeamsTarget = {
  targetId: 'teams:notices',
  hostRef: 'host-notices',
  namespace: 'channels',
  name: 'teams-notices',
  providerWorkspaceId: TEAMS_ACTIVITY.tenantId,
  appId: TEAMS_ACTIVITY.botId.slice('28:'.length),
}
const TEAMS_OTHER: FakeTeamsTarget = {
  ...TEAMS,
  targetId: 'teams:notices-other',
  name: 'teams-notices-other',
}

const BOT = mention(BOT_A_USER_ID)
const TEAMS_BOT = `<at>${TEAMS_ACTIVITY.botName}</at>`
const TEAMS_PERSON = `<at>${TEAMS_ACTIVITY.personName}</at>`
const CODE = '123456'
const WORKFLOW_RESULT = 'workflow_result_run:00000000-0000-4000-8000-0000000000a1'

let controlApi: FakeControlApi
let channelReader: FakeChannelReader
let reader: http.Server
let readerWithShortWait: http.Server
let testStart = Date.now()
let sequence = 0

function originOf(server: http.Server): string {
  const url = new URL('http://127.0.0.1')
  url.port = String((server.address() as AddressInfo).port)
  return url.origin
}

function nextTs(): string {
  sequence += 1
  return `1820000000.${String(sequence).padStart(6, '0')}`
}

function nextActivityId(): string {
  sequence += 1
  return String(1_700_000_200_000 + sequence)
}

async function post(
  target: { targetId: string },
  body: string,
  headers: Record<string, string>,
  server = reader
): Promise<Answer> {
  const medium = target.targetId.split(':')[0]
  const response = await fetch(
    `${originOf(server)}/webhooks/${medium}/${encodeURIComponent(target.targetId)}`,
    { method: 'POST', headers, body }
  )
  return { status: response.status, body: await response.json() }
}

function slackHeaders(contentType: string, retryNum: number | null): Record<string, string> {
  return {
    'content-type': contentType,
    'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)),
    'x-slack-signature': 'v0=fake-signature',
    ...(retryNum === null ? {} : { 'x-slack-retry-num': String(retryNum) }),
  }
}

function postSlack(payload: Json, options: { target?: FakeSlackTarget; retryNum?: number } = {}) {
  return post(
    options.target ?? SLACK,
    JSON.stringify(payload),
    slackHeaders('application/json', options.retryNum ?? null)
  )
}

/** A `block_actions` press, form-encoded as Slack sends it. */
function pressSlack(value: string, channel: string): Promise<Answer> {
  const payload = {
    type: 'block_actions',
    trigger_id: nextTs(),
    user: { id: HUMAN_USER_ID },
    team: { id: SLACK_TEAM_ID },
    channel: { id: channel },
    message: { ts: nextTs() },
    actions: [{ value }],
  }
  return post(
    SLACK,
    new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
    slackHeaders('application/x-www-form-urlencoded', null)
  )
}

function postTeams(
  activity: Json,
  options: { target?: FakeTeamsTarget; server?: http.Server } = {}
) {
  return post(
    options.target ?? TEAMS,
    JSON.stringify(activity),
    { 'content-type': 'application/json', authorization: 'Bearer fixture-teams-token' },
    options.server
  )
}

type SlackMessageParams = {
  text: string
  eventType?: SlackEventType
  ts?: string
  channel?: string
  user?: string
  threadTs?: string
  /** Fields added to the event. */
  fields?: Json
}

function slackEvent({ fields, ...params }: SlackMessageParams): Json {
  const payload = slackHumanEvent({
    ...params,
    eventType: params.eventType ?? 'message',
    ts: params.ts ?? nextTs(),
  })
  return { ...payload, event: { ...(payload.event as Json), ...fields } }
}

/** A `message_changed` delivery: the edited message, with the text it had before. */
function slackChange(params: { text: string; previousText: string; edited: boolean }): Json {
  const payload = slackEvent({ text: params.text })
  const { channel, channel_type, ...message } = payload.event as Json
  return {
    ...payload,
    event: {
      type: 'message',
      subtype: 'message_changed',
      hidden: true,
      channel,
      channel_type,
      ts: nextTs(),
      message: {
        ...message,
        ...(params.edited ? { edited: { user: HUMAN_USER_ID, ts: nextTs() } } : {}),
      },
      previous_message: { ...message, text: params.previousText },
    },
  }
}

const slackText = (kind: Kind): string =>
  kind === 'message' ? `${BOT} hello` : `${BOT} verify ${CODE}`
const slackNoticeText = (kind: Kind): string =>
  kind === 'message' ? LOST_TEXT : UNCONFIRMED_TEXT.slack
const teamsNoticeText = (kind: Kind): string =>
  kind === 'message' ? LOST_TEXT : UNCONFIRMED_TEXT.teams
const teamsText = (kind: Kind): string => (kind === 'message' ? 'hello' : `verify ${CODE}`)

function slackSend(
  text: string,
  options: { target?: FakeSlackTarget; channel?: string; user?: string; threadTs?: string } = {}
): RecordedSend {
  return {
    provider: 'slack',
    targetId: (options.target ?? SLACK).targetId,
    body: {
      channelId: options.channel ?? SLACK_CHANNEL_ID,
      text: `${mention(options.user ?? HUMAN_USER_ID)} ${text}`,
      ...(options.threadTs ? { threadTs: options.threadTs } : {}),
      noticeKind: 'sender_notice',
    },
  }
}

/** The request about `activity`, with the ids control-api places the notice by. */
function teamsSend(
  text: string,
  activity: Json,
  place: { conversationId: string; replyToId?: string; targetId?: string }
): RecordedSend {
  return {
    provider: 'teams',
    targetId: place.targetId ?? TEAMS.targetId,
    body: {
      conversationId: place.conversationId,
      threadConversationId: (activity.conversation as Json).id,
      replyToId: place.replyToId ?? activity.id,
      sourceMessageId: activity.id,
      serviceUrl: TEAMS_ACTIVITY.serviceUrl,
      text,
    },
  }
}

function answerHandoffsWith(answer: FakeChannelReaderAnswer): void {
  channelReader.setResponder(() => answer)
}

const spies = {
  slack: {
    message: vi.mocked(handoffSlackMessageToChannelReader),
    verify: vi.mocked(handoffSlackEnrollmentToChannelReader),
  },
  teams: {
    message: vi.mocked(handoffTeamsMessageToChannelReader),
    verify: vi.mocked(handoffTeamsEnrollmentToChannelReader),
  },
}

const consoleSpies: Record<'log' | 'warn' | 'error', ReturnType<typeof vi.spyOn> | null> = {
  log: null,
  warn: null,
  error: null,
}

function logLines(): string[] {
  return Object.values(consoleSpies).flatMap(spy =>
    (spy?.mock.calls ?? []).map((call: unknown[]) => String(call[0]))
  )
}

function logged(message: string): Json[] {
  return logLines()
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Json)
    .filter(entry => entry.msg === message)
}

async function waitForLog(message: string, count = 1): Promise<Json[]> {
  await vi.waitFor(() => expect(logged(message)).toHaveLength(count))
  return logged(message)
}

/** Waits for `expected`, in order, then gives a request too many a moment to show up. */
async function expectSends(expected: RecordedSend[]): Promise<void> {
  await vi.waitFor(() => expect(controlApi.sends.length).toBeGreaterThanOrEqual(expected.length))
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(controlApi.sends).toEqual(expected)
}

/** Moves the clock, which is otherwise still, to `ms` after the start of the test. */
function atMs(ms: number): void {
  vi.setSystemTime(testStart + ms)
}

async function listen(server: http.Server): Promise<http.Server> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return server
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
}

beforeAll(async () => {
  controlApi = await startFakeControlApi({
    slackTargets: [SLACK, SLACK_REPLIES_IN_THREADS, SLACK_SHARES],
    teamsTargets: [TEAMS, TEAMS_OTHER],
  })
  channelReader = await startFakeChannelReader()
  const cfg: ReaderConfig = {
    port: 0,
    mcpHostBaseUrl: '',
    mcpHostRef: SLACK.hostRef,
    mcpHostTargets: [],
    enabledMedia: new Set(['slack', 'teams']),
    mcpHostTimeoutMs: 1000,
    mcpHostMessageTimeoutMs: 1000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 1000,
    controlApiBaseUrl: controlApi.baseUrl,
    controlApiToken: 'fixture-control-api',
    controlApiTimeoutMs: 4000,
    channelReaderUrlTemplate: channelReader.urlTemplate,
    channelReaderHandoffToken: 'fixture-handoff',
    channelReaderHandoffTimeoutMs: 5000,
  }
  reader = await listen(createServer(cfg))
  readerWithShortWait = await listen(createServer({ ...cfg, channelReaderHandoffTimeoutMs: 50 }))
})

afterAll(async () => {
  await close(reader)
  await close(readerWithShortWait)
  await channelReader.close()
  await controlApi.close()
})

beforeEach(() => {
  // The records of sent notices live as long as the process: an hour between two tests ends
  // them all. The timers stay real.
  testStart += 3_600_000
  vi.useFakeTimers({ toFake: ['Date'], now: testStart })
  vi.mocked(verifyTeamsAuthorization).mockResolvedValue({ ok: true })
  consoleSpies.log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  consoleSpies.warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  consoleSpies.error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  controlApi.sends.length = 0
  controlApi.setSendResponder(null)
  channelReader.handoffs.length = 0
  channelReader.setResponder(null)
  controlApi.setSlackThreadState(SLACK.targetId, 'none')
  controlApi.setTeamsThreadState(TEAMS.targetId, 'none')
})

afterEach(() => {
  vi.useRealTimers()
  for (const spy of Object.values(consoleSpies)) spy?.mockRestore()
})

/** The thread of the message that follows a silent Slack case: it tells its notice apart. */
const NEXT_THREAD_TS = '1810000000.000777'

/** A later final failure in the same Slack conversation, which its sender is told about. */
async function expectNextSlackFailureNoticed(
  kind: Kind,
  before: RecordedSend[] = [],
  options: { channel?: string } = {}
): Promise<void> {
  answerHandoffsWith(REFUSED)
  const next = { ...options, threadTs: NEXT_THREAD_TS }
  expect(await postSlack(slackEvent({ text: slackText(kind), ...next }))).toEqual(ACCEPTED)
  await expectSends([...before, slackSend(slackNoticeText(kind), next)])
}

/** A later message that is only the mention, in the same Slack conversation. */
async function expectNextSlackMentionNoticed(): Promise<void> {
  const next = { threadTs: NEXT_THREAD_TS }
  expect(await postSlack(slackEvent({ text: BOT, ...next }))).toEqual(IGNORED)
  await expectSends([slackSend(EMPTY_TEXT, next)])
}

/** The same for Teams, about `activity`. */
async function expectNextTeamsFailureNoticed(
  kind: Kind,
  activity: Json,
  conversationId: string,
  before: RecordedSend[] = []
): Promise<void> {
  answerHandoffsWith(REFUSED)
  expect(await postTeams(activity)).toEqual(ACCEPTED)
  await expectSends([...before, teamsSend(teamsNoticeText(kind), activity, { conversationId })])
}

describe('a Slack hand-off that failed', () => {
  const KINDS: Kind[] = ['message', 'verify']
  const FAILURES: Array<{
    name: string
    answer: FakeChannelReaderAnswer
    retryNum?: number
    webhook: Answer
    log: string | Record<Kind, string>
    noticed: boolean
  }> = [
    ...[undefined, 1, 2].map(retryNum => ({
      name: `503 at retry ${retryNum ?? 'none'}`,
      answer: UNAVAILABLE,
      retryNum,
      webhook: RETRY,
      log: 'slack_handoff_transient',
      noticed: false,
    })),
    {
      name: '503 at the last retry',
      answer: UNAVAILABLE,
      retryNum: 3,
      webhook: ACCEPTED,
      log: 'slack_handoff_dropped',
      noticed: true,
    },
    {
      name: '500 at the last retry',
      answer: HANDLER_THREW,
      retryNum: 3,
      webhook: ACCEPTED,
      log: 'slack_handoff_dropped',
      noticed: true,
    },
    {
      name: 'a dropped connection at the last retry',
      answer: 'destroy',
      retryNum: 3,
      webhook: ACCEPTED,
      log: 'slack_handoff_dropped',
      noticed: true,
    },
    ...[undefined, 2].map(retryNum => ({
      name: `a definitive refusal at retry ${retryNum ?? 'none'}`,
      answer: REFUSED,
      retryNum,
      webhook: ACCEPTED,
      log: { message: 'slack message handoff failed', verify: 'slack enrollment handoff failed' },
      noticed: true,
    })),
  ]

  it.each(KINDS.flatMap(kind => FAILURES.map(failure => ({ kind, ...failure }))))(
    'a $kind: $name',
    async ({ kind, answer, retryNum, webhook, log, noticed }) => {
      answerHandoffsWith(answer)
      expect(await postSlack(slackEvent({ text: slackText(kind) }), { retryNum })).toEqual(webhook)
      expect(channelReader.handoffs.map(handoff => handoff.body.kind)).toEqual([
        kind === 'message' ? 'slack.message' : 'slack.enrollment',
      ])
      expect(logged(typeof log === 'string' ? log : log[kind])).toHaveLength(1)
      if (noticed) await expectSends([slackSend(slackNoticeText(kind))])
      else await expectNextSlackFailureNoticed(kind)
    }
  )

  it.each(KINDS)('a %s whose hand-off crashed', async kind => {
    spies.slack[kind].mockRejectedValueOnce(new Error('fixture crash'))
    expect(await postSlack(slackEvent({ text: slackText(kind) }))).toEqual(ACCEPTED)
    expect(
      logged(
        kind === 'message' ? 'slack message handoff crashed' : 'slack enrollment handoff crashed'
      )
    ).toHaveLength(1)
    await expectSends([slackSend(slackNoticeText(kind))])
  })

  const ROOT_TS = '1810000000.000001'
  const OWN_TS = '1810000000.000002'
  const PLACES: Array<{
    name: string
    target: FakeSlackTarget
    event: Partial<SlackMessageParams>
    noticeThreadTs?: string
  }> = [
    { name: 'at the top level', target: SLACK, event: { ts: OWN_TS } },
    {
      name: 'at the top level of a channel that replies in threads',
      target: SLACK_REPLIES_IN_THREADS,
      event: { ts: OWN_TS },
      noticeThreadTs: OWN_TS,
    },
    {
      name: 'inside a thread',
      target: SLACK,
      event: { ts: OWN_TS, threadTs: ROOT_TS },
      noticeThreadTs: ROOT_TS,
    },
    {
      name: 'inside a thread of a channel that replies in threads',
      target: SLACK_REPLIES_IN_THREADS,
      event: { ts: OWN_TS, threadTs: ROOT_TS },
      noticeThreadTs: ROOT_TS,
    },
    { name: 'as the root of a thread', target: SLACK, event: { ts: OWN_TS, threadTs: OWN_TS } },
  ]
  it.each(KINDS.flatMap(kind => PLACES.map(place => ({ kind, ...place }))))(
    'a $kind written $name is answered there',
    async ({ kind, target, event, noticeThreadTs }) => {
      answerHandoffsWith(REFUSED)
      const payload = slackEvent({ text: slackText(kind), ...event })
      expect(await postSlack(payload, { target })).toEqual(ACCEPTED)
      expect(channelReader.handoffs).toHaveLength(1)
      await expectSends([slackSend(slackNoticeText(kind), { target, threadTs: noticeThreadTs })])
    }
  )

  it.each(KINDS)('a %s without a mention in a one-to-one chat', async kind => {
    answerHandoffsWith(REFUSED)
    const text = kind === 'message' ? 'hello' : `verify ${CODE}`
    const payload = slackEvent({ text, channel: SLACK_DM_CHANNEL_ID })
    expect(await postSlack(payload)).toEqual(ACCEPTED)
    expect(channelReader.handoffs).toHaveLength(1)
    await expectSends([slackSend(slackNoticeText(kind), { channel: SLACK_DM_CHANNEL_ID })])
  })

  it('sends one notice when both events of one post fail at their last retry', async () => {
    answerHandoffsWith(UNAVAILABLE)
    const post = { text: `${BOT} hello`, ts: nextTs() }
    for (const eventType of ['app_mention', 'message'] as const) {
      const payload = slackEvent({ ...post, eventType })
      expect(await postSlack(payload, { retryNum: 3 })).toEqual(ACCEPTED)
    }
    expect(logged('slack_handoff_dropped')).toHaveLength(2)
    await expectSends([slackSend(LOST_TEXT)])
  })

  it('sends the notice when an earlier delivery was accepted and the last retry fails', async () => {
    const payload = slackEvent({ text: `${BOT} hello` })
    expect(await postSlack(payload)).toEqual(ACCEPTED)
    expect(controlApi.sends).toEqual([])
    answerHandoffsWith(UNAVAILABLE)
    expect(await postSlack(payload, { retryNum: 3 })).toEqual(ACCEPTED)
    expect(channelReader.handoffs).toHaveLength(2)
    await expectSends([slackSend(LOST_TEXT)])
  })

  it('sends the notice when the answer to the last retry comes too late', async () => {
    let release: (answer: FakeChannelReaderAnswer) => void = () => undefined
    channelReader.setResponder(() => new Promise(resolve => (release = resolve)))
    expect(await postSlack(slackEvent({ text: `${BOT} hello` }), { retryNum: 3 })).toEqual(ACCEPTED)
    release({ status: 200, body: { ok: true } })
    expect(channelReader.handoffs).toHaveLength(1)
    expect(logged('slack_handoff_dropped')).toHaveLength(1)
    await expectSends([slackSend(LOST_TEXT)])
  })
})

describe('a failed Slack hand-off with no lost or unconfirmed notice', () => {
  it.each<Kind>(['message', 'verify'])('a %s refused with a full queue', async kind => {
    answerHandoffsWith(QUEUE_SATURATED)
    expect(await postSlack(slackEvent({ text: slackText(kind) }))).toEqual(ACCEPTED)
    expect(channelReader.handoffs).toHaveLength(1)
    const failed =
      kind === 'message' ? 'slack message handoff failed' : 'slack enrollment handoff failed'
    expect(logged(failed)).toMatchObject([{ status: 429 }])
    await expectNextSlackFailureNoticed(kind)
  })

  it('a message of an unsupported kind gets the attachment notice alone', async () => {
    answerHandoffsWith(UNSUPPORTED_KIND)
    const files = [{ id: 'F0FIXTURE01', name: 'invoice.pdf', mimetype: 'application/pdf' }]
    const payload = slackEvent({
      text: `${BOT} read this`,
      fields: { subtype: 'file_share', files },
    })
    expect(await postSlack(payload)).toEqual(ACCEPTED)
    expect(logged('slack message handoff failed')).toMatchObject([{ status: 400 }])
    const attachmentNotice = slackSend(ATTACHMENTS_TEXT)
    await expectSends([attachmentNotice])
    await expectNextSlackFailureNoticed('message', [attachmentNotice])
  })

  it('a verify of an unsupported kind', async () => {
    answerHandoffsWith(UNSUPPORTED_KIND)
    expect(await postSlack(slackEvent({ text: slackText('verify') }))).toEqual(ACCEPTED)
    expect(logged('slack enrollment handoff failed')).toMatchObject([{ status: 400 }])
    await expectNextSlackFailureNoticed('verify')
  })

  it.each([
    {
      name: 'a reply without a mention in a followed thread',
      text: 'and this one?',
      threadTs: '1810000000.000001',
    },
    {
      name: 'a verify without a mention in a followed thread',
      text: `verify ${CODE}`,
      threadTs: '1810000000.000001',
    },
    { name: 'an approval command without a mention', text: '/approve' },
  ])('$name', async ({ text, threadTs }) => {
    controlApi.setSlackThreadState(SLACK.targetId, 'sole')
    const kind = text.startsWith('verify') ? 'verify' : 'message'
    answerHandoffsWith(REFUSED)
    expect(await postSlack(slackEvent({ text, threadTs }))).toEqual(ACCEPTED)
    const failed =
      kind === 'message' ? 'slack message handoff failed' : 'slack enrollment handoff failed'
    expect(logged(failed)).toHaveLength(1)
    spies.slack[kind].mockRejectedValueOnce(new Error('fixture crash'))
    expect(await postSlack(slackEvent({ text, threadTs }))).toEqual(ACCEPTED)
    const crashed =
      kind === 'message' ? 'slack message handoff crashed' : 'slack enrollment handoff crashed'
    expect(logged(crashed)).toHaveLength(1)
    await expectNextSlackFailureNoticed(kind)
  })

  it.each([
    { name: 'a result press', value: WORKFLOW_RESULT, kind: 'message' as const },
    { name: 'a link press', value: `workflow_approval_link:${CODE}`, kind: 'verify' as const },
  ])('$name, in a channel and in a one-to-one chat', async ({ value, kind }) => {
    for (const channel of [SLACK_CHANNEL_ID, SLACK_DM_CHANNEL_ID]) {
      answerHandoffsWith(REFUSED)
      expect(await pressSlack(value, channel)).toEqual(ACCEPTED)
      answerHandoffsWith(UNAVAILABLE)
      expect(await pressSlack(value, channel)).toEqual(RETRY)
      spies.slack[kind].mockRejectedValueOnce(new Error('fixture crash'))
      expect(await pressSlack(value, channel)).toEqual(ACCEPTED)
    }
    expect(channelReader.handoffs).toHaveLength(4)
    await expectNextSlackFailureNoticed(kind)
    const before = [slackSend(slackNoticeText(kind), { threadTs: NEXT_THREAD_TS })]
    await expectNextSlackFailureNoticed(kind, before, { channel: SLACK_DM_CHANNEL_ID })
  })
})

type TeamsPlace = {
  name: string
  conversationId: string
  replyToId?: string
  /** An addressed activity with `text` after the bot's mention, or alone in a personal chat. */
  build: (text: string) => Json
}
const TEAMS_PLACES: TeamsPlace[] = [
  {
    name: 'a personal chat',
    conversationId: TEAMS_ACTIVITY.personalConversationId,
    build: text => teamsPersonalMessage({ id: nextActivityId(), text }),
  },
  {
    name: 'a group chat',
    conversationId: TEAMS_ACTIVITY.groupChatId,
    build: text => teamsGroupMessage({ id: nextActivityId(), text: `${TEAMS_BOT} ${text}` }),
  },
  {
    name: 'a channel post',
    conversationId: TEAMS_ACTIVITY.channelId,
    build: text => teamsChannelPost({ id: nextActivityId(), text: `${TEAMS_BOT} ${text}` }),
  },
  {
    name: 'a channel thread',
    conversationId: TEAMS_ACTIVITY.channelId,
    replyToId: TEAMS_ACTIVITY.threadRootId,
    build: text =>
      teamsThreadReply({
        id: nextActivityId(),
        text: `${TEAMS_BOT} ${text}`,
        entities: [teamsOwnMention()],
      }),
  },
]
const [PERSONAL, GROUP] = TEAMS_PLACES as [TeamsPlace, TeamsPlace]
const teamsFailedLog = (kind: Kind): string =>
  kind === 'message' ? 'teams message handoff failed' : 'teams enrollment handoff failed'
const teamsCrashedLog = (kind: Kind): string =>
  kind === 'message' ? 'teams message handoff crashed' : 'teams enrollment handoff crashed'

/** The whole log line: the event and the error name, and no text or name of the person. */
function crashedLogEntry(msg: string, activity: Json): Json {
  const conversationId = (activity.conversation as Json).id
  return {
    ts: expect.any(String),
    level: 'error',
    svc: 'workflow-approval-request-reader',
    module: 'server',
    msg,
    targetId: TEAMS.targetId,
    providerEventId: `teams:${TEAMS_ACTIVITY.tenantId}:${conversationId}:${activity.id}`,
    error: 'Error',
  }
}

describe('a Teams hand-off that failed', () => {
  const KINDS: Kind[] = ['message', 'verify']

  it.each(KINDS.flatMap(kind => TEAMS_PLACES.map(place => ({ kind, place }))))(
    'a $kind in $place.name is answered there',
    async ({ kind, place }) => {
      answerHandoffsWith(REFUSED)
      const activity = place.build(teamsText(kind))
      expect(await postTeams(activity)).toEqual(ACCEPTED)
      await waitForLog(teamsFailedLog(kind))
      expect(channelReader.handoffs).toHaveLength(1)
      await expectSends([teamsSend(teamsNoticeText(kind), activity, place)])
    }
  )

  it.each(
    KINDS.flatMap(kind =>
      [
        {
          name: '503',
          answer: { ...UNAVAILABLE, body: { ok: false, error: 'teams_adapter_unavailable' } },
        },
        { name: '500', answer: HANDLER_THREW },
        { name: 'a dropped connection', answer: 'destroy' as const },
      ].map(failure => ({ kind, ...failure }))
    )
  )('a $kind: $name', async ({ kind, answer }) => {
    answerHandoffsWith(answer)
    const activity = PERSONAL.build(teamsText(kind))
    expect(await postTeams(activity)).toEqual(ACCEPTED)
    await waitForLog(teamsFailedLog(kind))
    expect(channelReader.handoffs).toHaveLength(1)
    await expectSends([teamsSend(teamsNoticeText(kind), activity, PERSONAL)])
  })

  it.each(KINDS)('a %s that is not answered within the wait', async kind => {
    let release: (answer: FakeChannelReaderAnswer) => void = () => undefined
    channelReader.setResponder(() => new Promise(resolve => (release = resolve)))
    const activity = PERSONAL.build(teamsText(kind))
    expect(await postTeams(activity, { server: readerWithShortWait })).toEqual(ACCEPTED)
    expect(await waitForLog(teamsFailedLog(kind))).toMatchObject([{ status: 504 }])
    release({ status: 200, body: { ok: true } })
    expect(channelReader.handoffs).toHaveLength(1)
    await expectSends([teamsSend(teamsNoticeText(kind), activity, PERSONAL)])
  })

  it.each(KINDS)('a %s whose hand-off crashed', async kind => {
    spies.teams[kind].mockRejectedValueOnce(new Error('fixture crash'))
    const activity = GROUP.build(teamsText(kind))
    expect(await postTeams(activity)).toEqual(ACCEPTED)
    expect(await waitForLog(teamsCrashedLog(kind))).toEqual([
      crashedLogEntry(teamsCrashedLog(kind), activity),
    ])
    await expectSends([teamsSend(teamsNoticeText(kind), activity, GROUP)])
  })

  it('a file answer whose hand-off crashed is logged with its event and gets no notice', async () => {
    vi.mocked(handoffTeamsFileConsentToChannelReader).mockRejectedValueOnce(
      new Error('fixture crash')
    )
    const activity = {
      ...PERSONAL.build('hello'),
      type: 'invoke',
      name: 'fileConsent/invoke',
      value: {
        action: 'decline',
        context: {
          workflowRunId: '00000000-0000-4000-8000-0000000000e1',
          artifactName: 'result-fixture.pdf',
        },
      },
    }
    expect(await postTeams(activity)).toEqual(ACCEPTED)
    const message = 'teams file consent handoff crashed'
    expect(await waitForLog(message)).toEqual([crashedLogEntry(message, activity)])
    const next = PERSONAL.build(teamsText('message'))
    await expectNextTeamsFailureNoticed('message', next, PERSONAL.conversationId)
  })

  it('a group message that quotes the bot without a mention', async () => {
    answerHandoffsWith(REFUSED)
    const activity = teamsGroupQuoteOfBot({ id: nextActivityId() })
    expect(await postTeams(activity)).toEqual(ACCEPTED)
    await waitForLog(teamsFailedLog('message'))
    await expectSends([teamsSend(LOST_TEXT, activity, GROUP)])
  })

  it.each([
    {
      name: 'a reply without a mention in a followed thread',
      build: () => teamsThreadReply({ id: nextActivityId() }),
      place: TEAMS_PLACES[2]!,
    },
    {
      name: 'an approval command that does not name the bot',
      build: () => teamsGroupMessage({ id: nextActivityId(), text: '/approve', entities: [] }),
      place: GROUP,
    },
    {
      name: 'a press in a group chat',
      build: () => teamsCardPress(WORKFLOW_RESULT, { conversation: 'group', id: nextActivityId() }),
      place: GROUP,
    },
    {
      name: 'a press in a personal chat',
      build: () =>
        teamsCardPress(WORKFLOW_RESULT, { conversation: 'personal', id: nextActivityId() }),
      place: PERSONAL,
    },
  ])('$name gets no notice', async ({ build, place }) => {
    controlApi.setTeamsThreadState(TEAMS.targetId, 'sole')
    answerHandoffsWith(REFUSED)
    expect(await postTeams(build())).toEqual(ACCEPTED)
    await waitForLog(teamsFailedLog('message'))
    spies.teams.message.mockRejectedValueOnce(new Error('fixture crash'))
    expect(await postTeams(build())).toEqual(ACCEPTED)
    await waitForLog(teamsCrashedLog('message'))
    await expectNextTeamsFailureNoticed('message', place.build('hello'), place.conversationId)
  })

  it.each(KINDS)('a %s refused with a full queue gets no notice', async kind => {
    answerHandoffsWith(QUEUE_SATURATED)
    expect(await postTeams(GROUP.build(teamsText(kind)))).toEqual(ACCEPTED)
    expect(await waitForLog(teamsFailedLog(kind))).toMatchObject([{ status: 429 }])
    await expectNextTeamsFailureNoticed(kind, GROUP.build(teamsText(kind)), GROUP.conversationId)
  })

  it('a message of an unsupported kind gets the attachment notice alone', async () => {
    answerHandoffsWith(UNSUPPORTED_KIND)
    const activity = GROUP.build('read this')
    expect(await postTeams(activity)).toEqual(ACCEPTED)
    await waitForLog(teamsFailedLog('message'))
    const attachmentNotice = teamsSend(ATTACHMENTS_TEXT, activity, GROUP)
    await expectSends([attachmentNotice])
    await expectNextTeamsFailureNoticed('message', GROUP.build('hello'), GROUP.conversationId, [
      attachmentNotice,
    ])
  })

  it('a reply without a mention gets the attachment notice too', async () => {
    controlApi.setTeamsThreadState(TEAMS.targetId, 'sole')
    answerHandoffsWith(UNSUPPORTED_KIND)
    const activity = teamsThreadReply({ id: nextActivityId() })
    expect(await postTeams(activity)).toEqual(ACCEPTED)
    await waitForLog(teamsFailedLog('message'))
    await expectSends([teamsSend(ATTACHMENTS_TEXT, activity, TEAMS_PLACES[3]!)])
  })

  it('a verify of an unsupported kind gets no notice', async () => {
    answerHandoffsWith(UNSUPPORTED_KIND)
    expect(await postTeams(GROUP.build(teamsText('verify')))).toEqual(ACCEPTED)
    await waitForLog(teamsFailedLog('verify'))
    const next = GROUP.build(teamsText('verify'))
    await expectNextTeamsFailureNoticed('verify', next, GROUP.conversationId)
  })
})

describe('one notice a minute for each kind, and for each person when a message is lost', () => {
  const SLACK_TEXTS = [
    { text: `${BOT} hello`, answer: ACCEPTED, notice: LOST_TEXT },
    { text: `${BOT} verify ${CODE}`, answer: ACCEPTED, notice: UNCONFIRMED_TEXT.slack },
    { text: BOT, answer: IGNORED, notice: EMPTY_TEXT },
  ]
  const TEAMS_TEXTS = [
    { text: 'hello', answer: ACCEPTED, notice: LOST_TEXT },
    { text: `verify ${CODE}`, answer: ACCEPTED, notice: UNCONFIRMED_TEXT.teams },
    { text: '', answer: IGNORED, notice: EMPTY_TEXT },
  ]

  it('Slack: the three kinds do not share a record, and each repeats after a minute', async () => {
    answerHandoffsWith(REFUSED)
    const round = async (): Promise<void> => {
      for (const { text, answer } of SLACK_TEXTS) {
        expect(await postSlack(slackEvent({ text }))).toEqual(answer)
      }
    }
    const notices = SLACK_TEXTS.map(({ notice }) => slackSend(notice))
    await round()
    await expectSends(notices)
    atMs(59_999)
    await round()
    expect(channelReader.handoffs).toHaveLength(4)
    await expectSends(notices)
    atMs(60_000)
    await round()
    expect(channelReader.handoffs).toHaveLength(6)
    await expectSends([...notices, ...notices])
  })

  it('Slack: another conversation and another channel have their own record', async () => {
    answerHandoffsWith(REFUSED)
    const channel = 'C456'
    for (const { text, answer } of SLACK_TEXTS) {
      expect(await postSlack(slackEvent({ text }))).toEqual(answer)
      expect(await postSlack(slackEvent({ text, channel }))).toEqual(answer)
      const payload = slackEvent({ text, ts: '1810000000.000009' })
      expect(await postSlack(payload, { target: SLACK_REPLIES_IN_THREADS })).toEqual(answer)
    }
    await expectSends(
      SLACK_TEXTS.flatMap(({ notice }) => [
        slackSend(notice),
        slackSend(notice, { channel }),
        slackSend(notice, { target: SLACK_REPLIES_IN_THREADS, threadTs: '1810000000.000009' }),
      ])
    )
  })

  it('Slack: another person has their own lost and unconfirmed record, and shares the empty one', async () => {
    answerHandoffsWith(REFUSED)
    const user = OTHER_HUMAN_USER_ID
    for (const { text, answer } of SLACK_TEXTS) {
      // Each person writes twice, the other one the second time in a thread.
      for (const from of [{}, {}, { user }, { user, threadTs: '1810000000.000001' }]) {
        expect(await postSlack(slackEvent({ text, ...from }))).toEqual(answer)
      }
    }
    expect(channelReader.handoffs).toHaveLength(8)
    const notices = [
      slackSend(LOST_TEXT),
      slackSend(LOST_TEXT, { user }),
      slackSend(UNCONFIRMED_TEXT.slack),
      slackSend(UNCONFIRMED_TEXT.slack, { user }),
      slackSend(EMPTY_TEXT),
    ]
    await expectSends(notices)
    // The other person's mention alone is answered once the minute has passed; the waits
    // above move the clock too.
    atMs(120_000)
    expect(await postSlack(slackEvent({ text: BOT, user }))).toEqual(IGNORED)
    await expectSends([...notices, slackSend(EMPTY_TEXT, { user })])
  })

  it('Teams: the three kinds do not share a record, and each repeats after a minute', async () => {
    answerHandoffsWith(REFUSED)
    const expected: RecordedSend[] = []
    let handoffs = 0
    const round = async (noticed: boolean): Promise<void> => {
      for (const { text, answer, notice } of TEAMS_TEXTS) {
        const activity = GROUP.build(text)
        expect(await postTeams(activity)).toEqual(answer)
        if (answer === ACCEPTED) handoffs += 1
        await vi.waitFor(() =>
          expect(
            logged(teamsFailedLog('message')).length + logged(teamsFailedLog('verify')).length
          ).toBe(handoffs)
        )
        if (noticed) expected.push(teamsSend(notice, activity, GROUP))
        await expectSends(expected)
      }
    }
    await round(true)
    atMs(59_999)
    await round(false)
    atMs(60_000)
    await round(true)
    expect(channelReader.handoffs).toHaveLength(6)
    expect(controlApi.sends).toHaveLength(6)
  })

  it('Teams: another conversation and another channel have their own record', async () => {
    answerHandoffsWith(REFUSED)
    const expected: RecordedSend[] = []
    for (const { text, answer, notice } of TEAMS_TEXTS) {
      for (const [place, target] of [
        [GROUP, TEAMS],
        [TEAMS_PLACES[2]!, TEAMS],
        [GROUP, TEAMS_OTHER],
      ] as const) {
        const activity = place.build(text)
        expect(await postTeams(activity, { target })).toEqual(answer)
        expected.push(teamsSend(notice, activity, { ...place, targetId: target.targetId }))
        await expectSends(expected)
      }
    }
    expect(expected).toHaveLength(9)
  })

  it('Teams: another person has their own lost and unconfirmed record, and shares the empty one', async () => {
    answerHandoffsWith(REFUSED)
    const other = {
      from: {
        id: '29:fixture-other-sender',
        name: 'Other Sender',
        aadObjectId: '00000000-0000-4000-8000-0000000000c2',
      },
    }
    const expected: RecordedSend[] = []
    let handoffs = 0
    for (const { text, answer, notice } of TEAMS_TEXTS) {
      for (const [overrides, noticed] of [
        [{}, true],
        [{}, false],
        [other, answer === ACCEPTED],
        [other, false],
      ] as const) {
        const activity = { ...GROUP.build(text), ...overrides }
        expect(await postTeams(activity)).toEqual(answer)
        if (answer === ACCEPTED) handoffs += 1
        await vi.waitFor(() =>
          expect(
            logged(teamsFailedLog('message')).length + logged(teamsFailedLog('verify')).length
          ).toBe(handoffs)
        )
        if (noticed) expected.push(teamsSend(notice, activity, GROUP))
        await expectSends(expected)
      }
    }
    expect(channelReader.handoffs).toHaveLength(8)
    expect(controlApi.sends).toHaveLength(5)
    // The other person's mention alone is answered once the minute has passed; the waits
    // above move the clock too.
    atMs(120_000)
    const later = { ...GROUP.build(''), ...other }
    expect(await postTeams(later)).toEqual(IGNORED)
    await expectSends([...expected, teamsSend(EMPTY_TEXT, later, GROUP)])
  })
})

describe('a notice that fails', () => {
  const CASES = [
    { kind: 'lost', text: 'hello', answer: ACCEPTED },
    { kind: 'unconfirmed', text: `verify ${CODE}`, answer: ACCEPTED },
    { kind: 'empty', text: '', answer: IGNORED },
  ]
  const postCase = {
    slack: (text: string) => postSlack(slackEvent({ text: `${BOT} ${text}` })),
    teams: (text: string) => postTeams(GROUP.build(text)),
  }

  it.each(
    (['slack', 'teams'] as const).flatMap(medium => CASES.map(entry => ({ medium, ...entry })))
  )('$medium $kind: the webhook is answered first, and the failure is logged', async row => {
    let release: () => void = () => undefined
    const held = new Promise<void>(resolve => (release = resolve))
    controlApi.setSendResponder(async () => {
      await held
      return { status: 502, body: { error: `${row.medium}_send_failed` } }
    })
    answerHandoffsWith(REFUSED)

    expect(await postCase[row.medium](row.text)).toEqual(row.answer)
    await vi.waitFor(() => expect(controlApi.sends).toHaveLength(1))
    expect(logged(`${row.medium} sender notice failed`)).toEqual([])
    release()
    expect(await waitForLog(`${row.medium} sender notice failed`)).toMatchObject([
      { level: 'warn', kind: row.kind, status: 502, error: `${row.medium}_send_failed` },
    ])

    // The failure does not free the record: a second one is not sent within the minute.
    expect(await postCase[row.medium](row.text)).toEqual(row.answer)
    if (row.answer === ACCEPTED) {
      await vi.waitFor(() => expect(channelReader.handoffs).toHaveLength(2))
    }
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(controlApi.sends).toHaveLength(1)
    expect(logged(`${row.medium} sender notice failed`)).toHaveLength(1)

    const lines = logLines().join('\n')
    expect(lines).not.toContain('Tell me what you need')
    expect(lines).not.toContain('may not have reached me')
    expect(lines).not.toContain(CODE)
  })
})

/** The body of a captured forward whose comment is only the bot's mention. */
function slackForward(capture: Readonly<Json>, options: { shareText?: string } = {}): Json {
  const event = capture.event as Json
  const attachments = (event.attachments as Json[]).map(share => ({
    ...share,
    ...(options.shareText === undefined ? {} : { text: options.shareText }),
  }))
  return {
    ...capture,
    event: { ...event, text: mention(SHARE_CAPTURE_BOT_A_USER_ID), attachments },
  }
}

describe('a Slack message that is only the mention', () => {
  it.each([
    { name: 'in a channel', build: () => slackEvent({ text: BOT }), send: slackSend(EMPTY_TEXT) },
    {
      name: 'in a thread, from somebody else',
      build: () =>
        slackEvent({ text: BOT, user: OTHER_HUMAN_USER_ID, threadTs: '1810000000.000001' }),
      send: slackSend(EMPTY_TEXT, { user: OTHER_HUMAN_USER_ID, threadTs: '1810000000.000001' }),
    },
    {
      name: 'after an edit',
      build: () => slackChange({ text: BOT, previousText: `${BOT} hello`, edited: true }),
      send: slackSend(EMPTY_TEXT),
    },
  ])('$name is answered with a notice', async ({ build, send }) => {
    expect(await postSlack(build())).toEqual(IGNORED)
    await expectSends([send])
    expect(channelReader.handoffs).toEqual([])
  })

  it('gets one notice for the two events of one post', async () => {
    const ts = nextTs()
    for (const eventType of ['app_mention', 'message'] as const) {
      expect(await postSlack(slackEvent({ text: BOT, ts, eventType }))).toEqual(IGNORED)
    }
    await expectSends([slackSend(EMPTY_TEXT)])
    expect(channelReader.handoffs).toEqual([])
  })

  it('gets no notice with a file, also when the app_mention copy lacks the file', async () => {
    const ts = nextTs()
    const files = [{ id: 'F0FIXTURE01', name: 'invoice.pdf', mimetype: 'application/pdf' }]
    const copy = slackEvent({ text: BOT, ts, eventType: 'app_mention' })
    expect(await postSlack(copy)).toEqual(IGNORED)
    const message = slackEvent({ text: BOT, ts, fields: { subtype: 'file_share', files } })
    expect(await postSlack(message)).toEqual(ACCEPTED)
    expect(channelReader.handoffs.map(handoff => handoff.body.kind)).toEqual([
      'slack.attachment-message.v1',
    ])
    await expectNextSlackMentionNoticed()
  })

  it('is handed off with a forwarded message that has text', async () => {
    for (const capture of [CAPTURE_A_SHARE_COMMENT_APP_MENTION, CAPTURE_A_SHARE_COMMENT_MESSAGE]) {
      expect(await postSlack(slackForward(capture), { target: SLACK_SHARES })).toEqual(ACCEPTED)
    }
    expect(channelReader.handoffs).toHaveLength(2)
    for (const handoff of channelReader.handoffs) {
      expect(handoff.body.content).toContain('BUG-344 original')
    }
    // Without a text in the forward, the bot received nothing it can answer.
    const empty = slackForward(CAPTURE_A_SHARE_COMMENT_MESSAGE, { shareText: '' })
    expect(await postSlack(empty, { target: SLACK_SHARES })).toEqual(IGNORED)
    await expectSends([
      slackSend(EMPTY_TEXT, {
        target: SLACK_SHARES,
        channel: SHARE_CAPTURE_CHANNEL_ID,
        user: SHARE_CAPTURE_HUMAN_USER_ID,
      }),
    ])
    expect(channelReader.handoffs).toHaveLength(2)
  })

  it('is handed off as typed in a one-to-one chat', async () => {
    const payload = slackEvent({ text: BOT, channel: SLACK_DM_CHANNEL_ID })
    expect(await postSlack(payload)).toEqual(ACCEPTED)
    expect(channelReader.handoffs.map(handoff => handoff.body.content)).toEqual([BOT])
    await expectNextSlackFailureNoticed('message', [], { channel: SLACK_DM_CHANNEL_ID })
  })

  it('is handed off as content when it mentions another bot in a followed thread', async () => {
    controlApi.setSlackThreadState(SLACK.targetId, 'sole')
    const other = mention(BOT_B_USER_ID)
    const payload = slackEvent({ text: other, threadTs: '1810000000.000001' })
    expect(await postSlack(payload)).toEqual(ACCEPTED)
    expect(channelReader.handoffs.map(handoff => handoff.body.content)).toEqual([other])
    await expectNextSlackFailureNoticed('message')
  })

  it.each([
    {
      name: 'an edit to a verify command',
      build: () =>
        slackChange({ text: `${BOT} verify ${CODE}`, previousText: `${BOT} hello`, edited: true }),
    },
    {
      name: 'a verify command in a reply also sent to the channel',
      build: () =>
        slackEvent({
          text: `${BOT} verify ${CODE}`,
          threadTs: '1810000000.000001',
          fields: { subtype: 'thread_broadcast' },
        }),
    },
    {
      name: "a bot's post with the mention",
      build: () => {
        const payload = slackBotPostEvent({ ts: nextTs(), botUserId: BOT_B_USER_ID })
        return { ...payload, event: { ...(payload.event as Json), text: BOT } }
      },
    },
    {
      name: 'a link preview on the mention',
      build: () => slackChange({ text: BOT, previousText: BOT, edited: false }),
    },
    {
      name: 'an edit with the same text',
      build: () => slackChange({ text: BOT, previousText: BOT, edited: true }),
    },
    { name: 'a message without text', build: () => slackEvent({ text: '' }) },
    {
      name: 'the line Slack writes when the bot joins a channel',
      build: () =>
        slackEvent({
          text: `${BOT} has joined the channel`,
          user: BOT_A_USER_ID,
          fields: { subtype: 'channel_join' },
        }),
    },
    {
      name: 'the line Slack writes when a person joins, naming the bot',
      build: () =>
        slackEvent({
          text: `${mention(HUMAN_USER_ID)} was added to the channel by ${BOT}`,
          fields: { subtype: 'channel_join' },
        }),
    },
    {
      name: 'a system line that is only the mention',
      build: () => slackEvent({ text: BOT, fields: { subtype: 'channel_leave' } }),
    },
    {
      name: 'the deletion of a mention',
      build: () => {
        const payload = slackEvent({ text: BOT })
        const { channel, channel_type, ...message } = payload.event as Json
        return {
          ...payload,
          event: {
            type: 'message',
            subtype: 'message_deleted',
            hidden: true,
            channel,
            channel_type,
            ts: nextTs(),
            deleted_ts: message.ts,
            previous_message: message,
          },
        }
      },
    },
    {
      name: 'the app_mention event alone',
      build: () => slackEvent({ text: BOT, eventType: 'app_mention' }),
    },
  ])('$name gets no notice', async ({ build }) => {
    expect(await postSlack(build())).toEqual(IGNORED)
    await expectNextSlackMentionNoticed()
    expect(channelReader.handoffs).toEqual([])
  })
})

describe('a Teams message that is only the mention', () => {
  it.each(TEAMS_PLACES)('in $name is answered with a notice', async place => {
    const activity =
      place === PERSONAL
        ? teamsPersonalMessage({
            id: nextActivityId(),
            text: TEAMS_BOT,
            entities: [teamsOwnMention()],
          })
        : place.build('')
    expect(await postTeams(activity)).toEqual(IGNORED)
    await expectSends([teamsSend(EMPTY_TEXT, activity, place)])
    expect(channelReader.handoffs).toEqual([])
  })

  it('and a quote is answered with a notice', async () => {
    const activity = teamsGroupMessage({
      id: nextActivityId(),
      text: `${TEAMS_QUOTE_TAG}${TEAMS_BOT}`,
      entities: [teamsQuoteOfPerson(), teamsOwnMention()],
      overrides: { from: { id: TEAMS_ACTIVITY.personId, name: TEAMS_ACTIVITY.personName } },
    })
    expect(await postTeams(activity)).toEqual(IGNORED)
    await expectSends([teamsSend(EMPTY_TEXT, activity, GROUP)])
    expect(channelReader.handoffs).toEqual([])
  })

  const quoteAlone = (entity: Json): Json =>
    teamsGroupMessage({ id: nextActivityId(), text: TEAMS_QUOTE_TAG, entities: [entity] })
  const INVALID: Answer = { status: 400, body: { error: 'invalid_decision_payload' } }
  it.each([
    {
      name: 'a quote of the bot alone',
      build: () => quoteAlone(teamsQuoteOfBot()),
      place: GROUP,
      answer: IGNORED,
    },
    {
      name: 'a quote of a person alone',
      build: () => quoteAlone(teamsQuoteOfPerson()),
      place: GROUP,
      answer: IGNORED,
    },
    {
      name: 'an empty personal message',
      build: () => teamsPersonalMessage({ id: nextActivityId(), text: '' }),
      place: PERSONAL,
      answer: IGNORED,
    },
    {
      name: "a verify command behind somebody else's mention",
      build: () =>
        teamsGroupMessage({
          id: nextActivityId(),
          text: `${TEAMS_BOT} ${TEAMS_PERSON} verify ${CODE}`,
          entities: [teamsOwnMention(), teamsPersonMention()],
        }),
      place: GROUP,
      answer: IGNORED,
    },
    {
      name: 'the mention without a usable sender',
      build: () =>
        teamsGroupMessage({
          id: nextActivityId(),
          text: TEAMS_BOT,
          overrides: { from: { name: TEAMS_ACTIVITY.senderName } },
        }),
      place: GROUP,
      answer: INVALID,
    },
  ])('$name gets no notice', async ({ build, place, answer }) => {
    expect(await postTeams(build())).toEqual(answer)
    const next =
      place === PERSONAL
        ? teamsPersonalMessage({
            id: nextActivityId(),
            text: TEAMS_BOT,
            entities: [teamsOwnMention()],
          })
        : place.build('')
    expect(await postTeams(next)).toEqual(IGNORED)
    // The notice names the second message, so none was sent for the first.
    await expectSends([teamsSend(EMPTY_TEXT, next, place)])
    expect(channelReader.handoffs).toEqual([])
  })

  it.each([
    {
      name: 'a file',
      file: {
        downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=fixture',
      },
      carries: { attachments: [expect.objectContaining({ filename: 'report.pdf' })] },
    },
    {
      name: 'a file that Teams gave no download URL for',
      file: {},
      carries: {
        attachmentIngestErrors: [expect.objectContaining({ filename: 'report.pdf' })],
      },
    },
  ])('is handed off with $name', async ({ file, carries }) => {
    const activity = teamsGroupMessage({
      id: nextActivityId(),
      text: TEAMS_BOT,
      overrides: {
        attachments: [
          {
            contentType: 'application/vnd.microsoft.teams.file.download.info',
            name: 'report.pdf',
            content: { ...file, uniqueId: 'fixture-file', fileType: 'pdf' },
          },
        ],
      },
    })
    expect(await postTeams(activity)).toEqual(ACCEPTED)
    await vi.waitFor(() => expect(channelReader.handoffs).toHaveLength(1))
    expect(channelReader.handoffs[0]!.body).toMatchObject(carries)
    const next = GROUP.build('')
    expect(await postTeams(next)).toEqual(IGNORED)
    await expectSends([teamsSend(EMPTY_TEXT, next, GROUP)])
  })
})
