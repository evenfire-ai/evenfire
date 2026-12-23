// Which Teams activities the reader acts on, through the real server and the real
// control-api and channel-reader clients. The peers are fakes on loopback ports chosen at
// run time; only the Teams token check is mocked. Every case that hands nothing off is
// followed by a message that is handed off, so "no hand-off" never means "not reached".
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import { verifyTeamsAuthorization } from '../src/teamsAuth.js'
import {
  TEAMS_ACTIVITY,
  TEAMS_QUOTE_TAG,
  type TeamsMessageOptions,
  teamsCardPress,
  teamsChannelPost,
  teamsGroupMessage,
  teamsGroupQuoteOfBot,
  teamsGroupQuoteOfPerson,
  teamsMembershipChange,
  teamsMention,
  teamsMessageEdit,
  teamsOtherBotMention,
  teamsOwnMention,
  teamsPersonMention,
  teamsPersonalMessage,
  teamsQuoteOfBot,
  teamsThreadReply,
  teamsThreadReplyNamingAPerson,
  teamsThreadReplyNamingAnotherBot,
} from './fixtures/teamsActivities.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeThreadState,
  startFakeChannelReader,
  startFakeControlApi,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn(),
}))

type Activity = Record<string, unknown>
type Answer = { status: number; body: unknown }

const TARGET_ID = 'teams:addressing-target'
const HOST_REF = 'host-teams-addressing'
const APPROVAL_ID = '00000000-0000-4000-8000-0000000000a1'
/** Bounds every control-api call, so it leaves a slow machine time to answer. */
const CONTROL_API_TIMEOUT_MS = 800
/** The whole time a Teams request has for control-api's thread answer. */
const THREAD_DEADLINE_MS = 9500

const ACCEPTED: Answer = { status: 200, body: { ok: true } }
const IGNORED: Answer = { status: 200, body: { ok: true, ignored: true } }
const INVALID: Answer = { status: 400, body: { error: 'invalid_decision_payload' } }
const UNKNOWN_THREAD: Answer = { status: 502, body: { error: 'teams_thread_participation_failed' } }

const BOT = `<at>${TEAMS_ACTIVITY.botName}</at>`
const OTHER_BOT = `<at>${TEAMS_ACTIVITY.otherBotName}</at>`
const PERSON = `<at>${TEAMS_ACTIVITY.personName}</at>`
const TEAM = '<at>Fixture Team</at>'
const teamMention = (): Activity => teamsMention(TEAMS_ACTIVITY.channelId, 'Fixture Team')

/** Who sends every fixture message of the channel, as the thread request carries it. */
const SENDER = {
  providerUserId: TEAMS_ACTIVITY.senderId,
  providerDirectoryUserId: TEAMS_ACTIVITY.senderDirectoryUserId,
  providerChannelId: TEAMS_ACTIVITY.channelId,
  serviceUrl: TEAMS_ACTIVITY.serviceUrl,
}

const FILE_ATTACHMENT = {
  contentType: 'application/vnd.microsoft.teams.file.download.info',
  name: 'report.pdf',
  content: {
    downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=fixture',
    uniqueId: 'fixture-file',
    fileType: 'pdf',
  },
}

let sequence = 0
/** A new Teams message id; the reader marks each one as seen for its whole process. */
function nextId(): string {
  sequence += 1
  return String(1_700_000_100_000 + sequence)
}

function originOf(server: http.Server): string {
  const url = new URL('http://127.0.0.1')
  url.port = String((server.address() as AddressInfo).port)
  return url.origin
}

let controlApi: FakeControlApi
let channelReader: FakeChannelReader
let mcpHost: http.Server
let server: http.Server
const decisions: Activity[] = []
let consoleWarn: ReturnType<typeof vi.spyOn>
let consoleError: ReturnType<typeof vi.spyOn>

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

const witnessIds = new Set<unknown>()

/** The hand-offs so far, read after a private message sent now has been handed off too. */
async function settledHandoffs(): Promise<Activity[]> {
  const witness = teamsPersonalMessage({ id: nextId(), text: 'witness' })
  expect(await post(witness)).toEqual(ACCEPTED)
  witnessIds.add(witness.id)
  await vi.waitFor(() =>
    expect(channelReader.handoffs.map(handoff => handoff.body.providerMessageId)).toContain(
      witness.id
    )
  )
  await new Promise(resolve => setTimeout(resolve, 20))
  return channelReader.handoffs
    .map(handoff => handoff.body)
    .filter(body => !witnessIds.has(body.providerMessageId))
}

const threadRequests = (): Activity[] => controlApi.teamsThreadRequests.map(request => request.body)

function loggedErrors(): Activity[] {
  return consoleError.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])) as Activity)
}

function loggedWarnings(): Activity[] {
  return consoleWarn.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])) as Activity)
}

beforeAll(async () => {
  controlApi = await startFakeControlApi({
    slackTargets: [],
    teamsTargets: [
      {
        targetId: TARGET_ID,
        hostRef: HOST_REF,
        namespace: 'channels',
        name: 'teams-addressing',
        providerWorkspaceId: TEAMS_ACTIVITY.tenantId,
        appId: 'fixture-app',
      },
    ],
  })
  channelReader = await startFakeChannelReader()
  mcpHost = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    decisions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Activity)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ success: true }))
  })
  await new Promise<void>(resolve => mcpHost.listen(0, '127.0.0.1', resolve))
  const cfg: ReaderConfig = {
    port: 0,
    mcpHostBaseUrl: '',
    mcpHostRef: '',
    mcpHostTargets: [{ hostRef: HOST_REF, baseUrl: originOf(mcpHost) }],
    enabledMedia: new Set(['teams']),
    mcpHostTimeoutMs: 5000,
    mcpHostMessageTimeoutMs: 5000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 10_000,
    controlApiBaseUrl: controlApi.baseUrl,
    controlApiToken: 'control-api-test-token',
    controlApiTimeoutMs: CONTROL_API_TIMEOUT_MS,
    channelReaderUrlTemplate: channelReader.urlTemplate,
    channelReaderHandoffToken: 'handoff-test-token',
    channelReaderHandoffTimeoutMs: 5000,
  }
  server = createServer(cfg)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
})

afterAll(async () => {
  for (const running of [server, mcpHost]) {
    running.closeAllConnections()
    await new Promise<void>(resolve => running.close(() => resolve()))
  }
  await controlApi.close()
  await channelReader.close()
})

beforeEach(() => {
  channelReader.handoffs.length = 0
  decisions.length = 0
  controlApi.teamsResolveCalls.length = 0
  controlApi.teamsThreadRequests.length = 0
  controlApi.setTeamsThreadState(TARGET_ID, 'none')
  controlApi.setTeamsThreadResponse(TARGET_ID, null)
  controlApi.setTeamsThreadGate(null)
  vi.mocked(verifyTeamsAuthorization).mockReset().mockResolvedValue({ ok: true })
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  consoleWarn.mockRestore()
  consoleError.mockRestore()
})

describe('activity types', () => {
  it.each<[string, () => Activity]>([
    ['an edit', () => teamsMessageEdit({ id: nextId() })],
    [
      'an edit that mentions the bot',
      () => teamsMessageEdit({ id: nextId(), text: `${BOT} hello`, entities: [teamsOwnMention()] }),
    ],
    ['a deletion', () => ({ ...teamsPersonalMessage({ id: nextId() }), type: 'messageDelete' })],
    ['a membership change', () => teamsMembershipChange({ id: `f:${nextId()}` })],
    [
      'an installation',
      () => ({ ...teamsMembershipChange({ id: `f:${nextId()}` }), type: 'installationUpdate' }),
    ],
  ])('%s is answered 200 and ignored', async (_name, build) => {
    expect(await post(build())).toEqual(IGNORED)

    // The activity was authenticated: it reached the gate and was not refused before it.
    expect(controlApi.teamsResolveCalls).toEqual([TARGET_ID])
    expect(verifyTeamsAuthorization).toHaveBeenCalledOnce()
    expect(await settledHandoffs()).toEqual([])
    expect(controlApi.teamsThreadRequests).toEqual([])
  })

  it('a body without a type is ignored, decision fields included', async () => {
    const body = {
      decision: 'approve',
      approvalRequestId: APPROVAL_ID,
      providerUserId: TEAMS_ACTIVITY.senderId,
      providerEventId: `fixture-event-${nextId()}`,
    }
    expect(await post(body)).toEqual(IGNORED)
    expect(verifyTeamsAuthorization).toHaveBeenCalledOnce()

    // Witness: a pressed button reaches mcp-host, and it is the only decision there.
    expect(await post(teamsCardPress(`deny:${APPROVAL_ID}`, { id: nextId() }))).toEqual(ACCEPTED)
    await vi.waitFor(() => expect(decisions.length).toBeGreaterThan(0))
    expect(await settledHandoffs()).toEqual([])
    expect(decisions).toEqual([
      expect.objectContaining({ approvalRequestId: APPROVAL_ID, decision: 'deny' }),
    ])
  })

  describe.each(['message', 'invoke'])('a %s', type => {
    it.each<[string, Activity]>([
      ['no sender', { from: undefined }],
      ['no activity id', { id: undefined }],
      ['no conversation id', { conversation: { conversationType: 'personal' } }],
      [
        'a directory id that is not a GUID',
        { from: { id: TEAMS_ACTIVITY.senderId, aadObjectId: 'fixture-not-a-guid' } },
      ],
    ])('with %s is refused', async (_name, overrides) => {
      const activity = teamsPersonalMessage({ id: nextId(), overrides: { type, ...overrides } })
      expect(await post(activity)).toEqual(INVALID)
      expect(await settledHandoffs()).toEqual([])
    })
  })
})

type GateCase = {
  name: string
  build: (options: TeamsMessageOptions) => Activity
  /** `mentionedTargetBot` of the hand-off; null when nothing is handed off. */
  named: boolean | null
  content?: string
  threadCalls: number
}

async function expectGate({ build, named, content, threadCalls }: GateCase): Promise<void> {
  const activity = build({ id: nextId() })
  expect(await post(activity)).toEqual(named === null ? IGNORED : ACCEPTED)
  const requests = threadRequests()
  expect(await settledHandoffs()).toEqual(
    named === null
      ? []
      : [
          expect.objectContaining({
            providerMessageId: activity.id,
            mentionedTargetBot: named,
            ...(content === undefined ? {} : { content }),
          }),
        ]
  )
  expect(requests).toHaveLength(threadCalls)
}

/** The same message without a mention, as a new channel post. */
const plainPost = (options: TeamsMessageOptions): Activity =>
  teamsChannelPost({ text: 'hello all', entities: [], ...options })
const plainGroup = (options: TeamsMessageOptions): Activity =>
  teamsGroupMessage({ text: 'hello all', entities: [], ...options })

describe('gate table by conversation', () => {
  const somebodyElse: [string, string, () => Activity][] = [
    ['a person', PERSON, teamsPersonMention],
    ['a team', TEAM, teamMention],
    ['another bot', OTHER_BOT, teamsOtherBotMention],
  ]

  it.each<GateCase>([
    {
      name: 'a private message',
      build: teamsPersonalMessage,
      named: false,
      content: 'hello from a private chat',
      threadCalls: 0,
    },
    {
      name: 'a private message that mentions a person',
      build: options =>
        teamsPersonalMessage({
          text: `ask ${PERSON} about it`,
          entities: [teamsPersonMention()],
          ...options,
        }),
      named: false,
      content: `ask @${TEAMS_ACTIVITY.personName} about it`,
      threadCalls: 0,
    },
    {
      name: 'a channel post that mentions the bot',
      build: teamsChannelPost,
      named: true,
      content: 'hello',
      threadCalls: 1,
    },
    {
      name: 'a group message that mentions the bot',
      build: teamsGroupMessage,
      named: true,
      content: 'hello',
      threadCalls: 0,
    },
    ...somebodyElse.flatMap(([who, tag, mention]): GateCase[] => [
      {
        name: `a channel post that mentions only ${who}`,
        build: options =>
          teamsChannelPost({ text: `${tag} hello`, entities: [mention()], ...options }),
        named: null,
        threadCalls: 0,
      },
      {
        name: `a group message that mentions only ${who}`,
        build: options =>
          teamsGroupMessage({ text: `${tag} hello`, entities: [mention()], ...options }),
        named: null,
        threadCalls: 0,
      },
    ]),
    { name: 'a channel post without a mention', build: plainPost, named: null, threadCalls: 0 },
    { name: 'a group message without a mention', build: plainGroup, named: null, threadCalls: 0 },
    {
      name: 'a group message that quotes the bot',
      build: teamsGroupQuoteOfBot,
      named: true,
      content: 'what do you mean?',
      threadCalls: 0,
    },
    {
      name: 'a group message that quotes a person',
      build: teamsGroupQuoteOfPerson,
      named: null,
      threadCalls: 0,
    },
    {
      name: 'a group message whose quote names no author',
      build: options =>
        teamsGroupQuoteOfPerson({
          entities: [
            {
              type: 'quotedReply',
              quotedReply: { messageId: TEAMS_ACTIVITY.quotedMessageId, preview: 'fixture' },
            },
          ],
          ...options,
        }),
      named: null,
      threadCalls: 0,
    },
    {
      name: 'a channel post that quotes the bot',
      build: options =>
        plainPost({
          text: `${TEAMS_QUOTE_TAG}what do you mean?`,
          entities: [teamsQuoteOfBot()],
          ...options,
        }),
      named: null,
      threadCalls: 0,
    },
    {
      name: 'a thread reply that quotes the bot, in a thread it does not follow',
      build: options =>
        teamsThreadReply({
          text: `${TEAMS_QUOTE_TAG}what do you mean?`,
          entities: [teamsQuoteOfBot()],
          ...options,
        }),
      named: null,
      threadCalls: 1,
    },
    {
      name: 'a group message that is only the mention of the bot',
      build: options => teamsGroupMessage({ text: BOT, ...options }),
      named: null,
      threadCalls: 0,
    },
    {
      name: 'a group message with the mention of the bot and a file',
      build: options =>
        teamsGroupMessage({
          text: BOT,
          overrides: { attachments: [FILE_ATTACHMENT] },
          ...options,
        }),
      named: true,
      content: '',
      threadCalls: 0,
    },
  ])('$name', expectGate)

  // The conversation id is a channel thread's, so only the type keeps it out of the thread rules.
  it.each([
    ['missing', undefined],
    ['unknown', 'fixture-unknown'],
  ])('a %s conversation type follows the group rules', async (_name, conversationType) => {
    const conversation = {
      id: `${TEAMS_ACTIVITY.channelId};messageid=${TEAMS_ACTIVITY.threadRootId}`,
      tenantId: TEAMS_ACTIVITY.tenantId,
      conversationType,
    }
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    expect(await post(teamsThreadReply({ id: nextId(), overrides: { conversation } }))).toEqual(
      IGNORED
    )
    const named = teamsChannelPost({ id: nextId(), overrides: { conversation } })
    expect(await post(named)).toEqual(ACCEPTED)
    expect(await settledHandoffs()).toEqual([
      expect.objectContaining({ providerMessageId: named.id, mentionedTargetBot: true }),
    ])
    expect(controlApi.teamsThreadRequests).toEqual([])
  })
})

describe('text approval commands', () => {
  it.each<GateCase>([
    {
      name: 'a command that names the bot in a channel',
      build: options => teamsChannelPost({ text: `${BOT} /approve`, ...options }),
      named: true,
      content: '/approve',
      threadCalls: 1,
    },
    {
      name: 'a command that names the bot in a group',
      build: options => teamsGroupMessage({ text: `${BOT} /deny`, ...options }),
      named: true,
      content: '/deny',
      threadCalls: 0,
    },
    {
      name: 'a command behind the mention of another bot, in a channel post',
      build: options =>
        teamsChannelPost({
          text: `${OTHER_BOT} /approve`,
          entities: [teamsOtherBotMention()],
          ...options,
        }),
      named: null,
      threadCalls: 0,
    },
    {
      name: 'a command over a quote of the bot in a group',
      build: options => teamsGroupQuoteOfBot({ text: `${TEAMS_QUOTE_TAG}/approve`, ...options }),
      named: true,
      content: '/approve',
      threadCalls: 0,
    },
    {
      name: 'a command in a private chat',
      build: options => teamsPersonalMessage({ text: '/approve', ...options }),
      named: false,
      content: '/approve',
      threadCalls: 0,
    },
    {
      name: 'an unnamed command in a channel post',
      build: options => plainPost({ ...options, text: '/approve' }),
      named: false,
      content: '/approve',
      threadCalls: 0,
    },
    {
      name: 'an unnamed command in a group',
      build: options => plainGroup({ ...options, text: '/approve fixture-workflow' }),
      named: false,
      content: '/approve fixture-workflow',
      threadCalls: 0,
    },
  ])('$name', expectGate)

  it.each<FakeThreadState>(['none', 'sole', 'shared'])(
    'an unnamed command in a thread whose state is %s is handed off without asking for it',
    async threadState => {
      controlApi.setTeamsThreadState(TARGET_ID, threadState)
      await expectGate({
        name: 'unnamed command',
        build: options => teamsThreadReply({ text: '/approve', ...options }),
        named: false,
        content: '/approve',
        threadCalls: 0,
      })
    }
  )

  it('a command behind the mention of another bot is text in a thread the bot follows', async () => {
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    await expectGate({
      name: 'somebody else command',
      build: options =>
        teamsThreadReplyNamingAnotherBot({ text: `${OTHER_BOT} /approve`, ...options }),
      named: false,
      content: `@${TEAMS_ACTIVITY.otherBotName} /approve`,
      threadCalls: 1,
    })
  })

  it.each([
    ['the first', TEAMS_ACTIVITY.botId, `@${TEAMS_ACTIVITY.otherBotName} /approve`],
    ['the second', TEAMS_ACTIVITY.otherBotId, `@${TEAMS_ACTIVITY.botName} /approve`],
  ])('a command that names two bots is text for %s', async (_name, recipientId, content) => {
    await expectGate({
      name: 'two bots',
      build: options =>
        teamsChannelPost({
          text: `${BOT} ${OTHER_BOT} /approve`,
          entities: [teamsOwnMention(), teamsOtherBotMention()],
          overrides: { recipient: { id: recipientId } },
          ...options,
        }),
      named: true,
      content,
      threadCalls: 1,
    })
  })
})

describe('thread states', () => {
  const replies: [string, (options: TeamsMessageOptions) => Activity, boolean][] = [
    ['a plain reply', teamsThreadReply, false],
    ['a reply that mentions a person', teamsThreadReplyNamingAPerson, false],
    [
      'a reply that mentions a team',
      options => teamsThreadReply({ text: `${TEAM} hi`, entities: [teamMention()], ...options }),
      false,
    ],
    // control-api answers `shared` once another bot is named; `sole` here pins that the
    // reader follows the answer and decides nothing itself.
    ['a reply that mentions another bot', teamsThreadReplyNamingAnotherBot, true],
  ]

  describe.each(replies)('%s', (_name, build, namesAnotherBot) => {
    it.each<[FakeThreadState, boolean]>([
      ['sole', true],
      ['none', false],
      ['shared', false],
    ])('in a thread whose state is %s: handed off %s', async (threadState, handed) => {
      controlApi.setTeamsThreadState(TARGET_ID, threadState)
      const reply = build({ id: nextId() })
      expect(await post(reply)).toEqual(handed ? ACCEPTED : IGNORED)
      expect(controlApi.teamsThreadRequests).toEqual([
        {
          targetId: TARGET_ID,
          serviceToken: 'workflow-approval-reader',
          body: {
            channelId: TEAMS_ACTIVITY.channelId,
            rootId: TEAMS_ACTIVITY.threadRootId,
            teamGroupId: TEAMS_ACTIVITY.teamGroupId,
            namesThisBot: false,
            namesAnotherBot,
            opensThread: false,
            sender: SENDER,
          },
        },
      ])
      expect(await settledHandoffs()).toEqual(
        handed
          ? [expect.objectContaining({ providerMessageId: reply.id, mentionedTargetBot: false })]
          : []
      )
    })
  })

  it.each<FakeThreadState>(['none', 'sole', 'shared'])(
    'a reply that mentions the bot is handed off when the state is %s',
    async threadState => {
      controlApi.setTeamsThreadState(TARGET_ID, threadState)
      const reply = teamsThreadReply({
        id: nextId(),
        text: `${BOT} and now?`,
        entities: [teamsOwnMention()],
      })
      expect(await post(reply)).toEqual(ACCEPTED)
      expect(threadRequests()).toEqual([
        expect.objectContaining({
          rootId: TEAMS_ACTIVITY.threadRootId,
          namesThisBot: true,
          namesAnotherBot: false,
          opensThread: true,
        }),
      ])
      expect(await settledHandoffs()).toEqual([
        expect.objectContaining({ providerMessageId: reply.id, mentionedTargetBot: true }),
      ])
    }
  )

  it('a channel post that is only the mention opens its thread and is not handed off', async () => {
    const bare = teamsChannelPost({ id: nextId(), text: BOT })
    expect(await post(bare)).toEqual(IGNORED)
    expect(threadRequests()).toEqual([
      {
        channelId: TEAMS_ACTIVITY.channelId,
        rootId: bare.id,
        teamGroupId: TEAMS_ACTIVITY.teamGroupId,
        namesThisBot: true,
        namesAnotherBot: false,
        opensThread: true,
        sender: SENDER,
      },
    ])
    expect(await settledHandoffs()).toEqual([])
  })

  it.each([
    ['an approval command', `${BOT} /approve`],
    ['a typed action value', `${BOT} workflow_result_run:${APPROVAL_ID}`],
    ['a verify command', `${BOT} verify 123456`],
  ])('%s that names the bot does not open the thread', async (_name, text) => {
    expect(await post(teamsChannelPost({ id: nextId(), text }))).toEqual(ACCEPTED)
    expect(threadRequests()).toEqual([
      expect.objectContaining({ namesThisBot: true, opensThread: false }),
    ])
    expect(await settledHandoffs()).toHaveLength(1)
  })

  it('a team id that is not a GUID is sent as null, with one warning', async () => {
    const reply = teamsThreadReply({ id: nextId() })
    const channelData = reply.channelData as Activity
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    expect(
      await post({ ...reply, channelData: { ...channelData, team: { id: 'fixture-team' } } })
    ).toEqual(ACCEPTED)
    expect(threadRequests()).toEqual([expect.objectContaining({ teamGroupId: null })])
    const withoutTeam = (): Activity[] =>
      loggedWarnings().filter(line => line.msg === 'teams channel message without a team group id')
    expect(withoutTeam()).toHaveLength(1)

    expect(await post(teamsThreadReply({ id: nextId() }))).toEqual(ACCEPTED)
    expect(threadRequests()[1]).toMatchObject({ teamGroupId: TEAMS_ACTIVITY.teamGroupId })
    expect(withoutTeam()).toHaveLength(1)
    expect(await settledHandoffs()).toHaveLength(2)
  })
})

describe('the sender of the thread request', () => {
  const threadConversationId = `${TEAMS_ACTIVITY.channelId};messageid=${TEAMS_ACTIVITY.threadRootId}`
  const from = { id: TEAMS_ACTIVITY.senderId, name: TEAMS_ACTIVITY.senderName }
  const withoutChannelId = (build: (options: TeamsMessageOptions) => Activity): Activity => {
    const activity = build({ id: nextId(), threadRootId: TEAMS_ACTIVITY.threadRootId })
    const { channel: _channel, ...channelData } = activity.channelData as Activity
    return { ...activity, channelData }
  }

  it.each<[string, () => Activity, typeof SENDER | Activity]>([
    ['a channel post that names the bot', () => teamsChannelPost({ id: nextId() }), SENDER],
    ['a reply in a thread', () => teamsThreadReply({ id: nextId() }), SENDER],
    [
      'a reply without a channel id, whose conversation keeps the thread',
      () => withoutChannelId(teamsThreadReply),
      { ...SENDER, providerChannelId: threadConversationId },
    ],
    [
      'a mention without a channel id, whose conversation keeps the thread',
      () => withoutChannelId(teamsChannelPost),
      { ...SENDER, providerChannelId: threadConversationId },
    ],
    [
      'a sender without a directory id',
      () => teamsThreadReply({ id: nextId(), overrides: { from } }),
      { ...SENDER, providerDirectoryUserId: null },
    ],
  ])('%s: the same values as its hand-off', async (_name, build, sender) => {
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    expect(await post(build())).toEqual(ACCEPTED)
    expect(threadRequests()).toEqual([
      expect.objectContaining({ channelId: TEAMS_ACTIVITY.channelId, sender }),
    ])
    const [handoff, ...others] = await settledHandoffs()
    expect(others).toEqual([])
    expect({
      providerUserId: handoff.providerUserId,
      providerDirectoryUserId: handoff.providerDirectoryUserId ?? null,
      providerChannelId: handoff.providerChannelId,
      serviceUrl: handoff.serviceUrl,
    }).toEqual(sender)
  })

  it('no log line holds it, whether control-api answers or fails', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      controlApi.setTeamsThreadState(TARGET_ID, 'sole')
      expect(await post(teamsThreadReply({ id: nextId() }))).toEqual(ACCEPTED)
      controlApi.setTeamsThreadResponse(TARGET_ID, {
        status: 502,
        body: { error: 'teams_sender_access_failed' },
      })
      expect(await post(teamsThreadReply({ id: nextId() }))).toEqual(UNKNOWN_THREAD)
      expect(threadRequests()).toEqual([
        expect.objectContaining({ sender: SENDER }),
        expect.objectContaining({ sender: SENDER }),
      ])
      expect(await settledHandoffs()).toHaveLength(1)
      const lines = [consoleLog, consoleWarn, consoleError].flatMap(spy =>
        spy.mock.calls.map((call: unknown[]) => String(call[0]))
      )
      // Witness: the failure of the second request is among the lines read here.
      expect(lines.filter(line => line.includes('teams_sender_access_failed'))).toHaveLength(1)
      for (const value of Object.values(SENDER)) {
        expect(lines.filter(line => line.includes(value))).toEqual([])
      }
    } finally {
      consoleLog.mockRestore()
    }
  })
})

describe('verify', () => {
  const enrolls = async (activity: Activity): Promise<void> => {
    expect(await post(activity)).toEqual(ACCEPTED)
    const handoffs = await settledHandoffs()
    expect(handoffs).toEqual([
      expect.objectContaining({
        kind: 'teams.enrollment',
        nonce: '123456',
        providerMessageId: activity.id,
      }),
    ])
  }

  it.each<[string, (options: TeamsMessageOptions) => Activity]>([
    ['after the bot in a channel', o => teamsChannelPost({ text: `${BOT} verify 123456`, ...o })],
    ['before the bot in a channel', o => teamsChannelPost({ text: `verify 123456 ${BOT}`, ...o })],
    ['after the bot in a group', o => teamsGroupMessage({ text: `${BOT} /verify 123456`, ...o })],
    ['alone in a private chat', o => teamsPersonalMessage({ text: 'verify 123456', ...o })],
  ])('a code typed %s enrolls', async (_name, build) => {
    await enrolls(build({ id: nextId() }))
  })

  it.each<[string, (options: TeamsMessageOptions) => Activity]>([
    ['in a channel post without a mention', o => plainPost({ ...o, text: 'verify 123456' })],
    ['in a group without a mention', o => plainGroup({ ...o, text: 'verify 123456' })],
    ['in a followed thread', o => teamsThreadReply({ text: 'verify 123456', ...o })],
    [
      'over a quote of the bot',
      o => teamsGroupQuoteOfBot({ text: `${TEAMS_QUOTE_TAG}verify 123456`, ...o }),
    ],
    [
      'behind another bot in a followed thread',
      o => teamsThreadReplyNamingAnotherBot({ text: `${OTHER_BOT} verify 123456`, ...o }),
    ],
    [
      'behind the bot and a person',
      o =>
        teamsChannelPost({
          text: `${BOT} ${PERSON} verify 123456`,
          entities: [teamsOwnMention(), teamsPersonMention()],
          ...o,
        }),
    ],
    [
      'next to a person in a private chat',
      o =>
        teamsPersonalMessage({
          text: `${PERSON} verify 123456`,
          entities: [teamsPersonMention()],
          ...o,
        }),
    ],
  ])('a code typed %s is ignored', async (_name, build) => {
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    expect(await post(build({ id: nextId() }))).toEqual(IGNORED)
    expect(await settledHandoffs()).toEqual([])

    // The same code behind the bot's own mention enrolls.
    channelReader.handoffs.length = 0
    await enrolls(teamsChannelPost({ id: nextId(), text: `${BOT} verify 123456` }))
  })
})

describe('route failures', () => {
  const ownMention = (options: TeamsMessageOptions): Activity => teamsChannelPost(options)
  const ownMentionAndAnotherBot = (options: TeamsMessageOptions): Activity =>
    teamsChannelPost({
      text: `${BOT} ${OTHER_BOT} hello`,
      entities: [teamsOwnMention(), teamsOtherBotMention()],
      ...options,
    })
  const participationErrors = (): Activity[] =>
    loggedErrors().filter(line => line.msg === 'control-api teams thread participation failed')

  const failures: [string, () => void, string][] = [
    [
      'a refusal',
      () =>
        controlApi.setTeamsThreadResponse(TARGET_ID, {
          status: 502,
          body: { error: 'fixture_refusal' },
        }),
      'fixture_refusal',
    ],
    [
      "a check of the sender's access without a result",
      () =>
        controlApi.setTeamsThreadResponse(TARGET_ID, {
          status: 502,
          body: { error: 'teams_sender_access_failed' },
        }),
      'teams_sender_access_failed',
    ],
    [
      'a control-api without the route',
      () =>
        controlApi.setTeamsThreadResponse(TARGET_ID, { status: 404, body: { error: 'not_found' } }),
      'not_found',
    ],
    [
      'an unknown thread state',
      () =>
        controlApi.setTeamsThreadResponse(TARGET_ID, {
          status: 200,
          body: { ok: true, threadState: 'fixture-unknown' },
        }),
      'teams_thread_state_missing',
    ],
    [
      'an answer without a thread state',
      () => controlApi.setTeamsThreadResponse(TARGET_ID, { status: 200, body: { ok: true } }),
      'teams_thread_state_missing',
    ],
    [
      'no answer in time',
      () => controlApi.setTeamsThreadResponse(TARGET_ID, 'never'),
      'AbortError',
    ],
  ]

  describe.each(failures)('%s', (_name, fail, error) => {
    it('a message that names only this bot is handed off, with one error log', async () => {
      fail()
      const message = ownMention({ id: nextId() })
      expect(await post(message)).toEqual(ACCEPTED)
      expect(controlApi.teamsThreadRequests).toHaveLength(1)
      expect(participationErrors()).toEqual([
        expect.objectContaining({ targetId: TARGET_ID, error }),
      ])
      expect(await settledHandoffs()).toEqual([
        expect.objectContaining({ providerMessageId: message.id, mentionedTargetBot: true }),
      ])
    })

    it.each<[string, (options: TeamsMessageOptions) => Activity, boolean]>([
      ['a message that also names another bot', ownMentionAndAnotherBot, true],
      ['a reply without a mention', teamsThreadReply, false],
    ])('%s is answered 502, and in full when it is delivered again', async (_n, build, named) => {
      fail()
      const message = build({ id: nextId() })
      expect(await post(message)).toEqual(UNKNOWN_THREAD)
      expect(controlApi.teamsThreadRequests).toHaveLength(1)
      expect(participationErrors()).toHaveLength(1)
      expect(await settledHandoffs()).toEqual([])

      controlApi.setTeamsThreadResponse(TARGET_ID, null)
      controlApi.setTeamsThreadState(TARGET_ID, 'sole')
      expect(await post(message)).toEqual(ACCEPTED)
      expect(await settledHandoffs()).toEqual([
        expect.objectContaining({ providerMessageId: message.id, mentionedTargetBot: named }),
      ])
    })
  })

  describe('when the request has used up its time', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    /** The next token check takes this long on the reader's clock. */
    function spendInTokenCheck(ms: number): void {
      vi.mocked(verifyTeamsAuthorization).mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + ms)
        return { ok: true }
      })
    }

    it('a message that names only this bot is handed off without the call', async () => {
      spendInTokenCheck(THREAD_DEADLINE_MS)
      const message = ownMention({ id: nextId() })
      expect(await post(message)).toEqual(ACCEPTED)
      expect(controlApi.teamsThreadRequests).toEqual([])
      expect(participationErrors()).toEqual([
        expect.objectContaining({ error: 'teams_thread_state_deadline' }),
      ])
      expect(await settledHandoffs()).toEqual([
        expect.objectContaining({ providerMessageId: message.id }),
      ])
    })

    it.each<[string, (options: TeamsMessageOptions) => Activity]>([
      ['a message that also names another bot', ownMentionAndAnotherBot],
      ['a reply without a mention', teamsThreadReply],
    ])('%s is answered 502 without the call, and in full the next time', async (_name, build) => {
      controlApi.setTeamsThreadState(TARGET_ID, 'sole')
      spendInTokenCheck(THREAD_DEADLINE_MS)
      const message = build({ id: nextId() })
      expect(await post(message)).toEqual(UNKNOWN_THREAD)
      expect(controlApi.teamsThreadRequests).toEqual([])
      expect(await settledHandoffs()).toEqual([])

      expect(await post(message)).toEqual(ACCEPTED)
      expect(controlApi.teamsThreadRequests).toHaveLength(1)
      expect(await settledHandoffs()).toEqual([
        expect.objectContaining({ providerMessageId: message.id }),
      ])
    })

    it('the call takes no longer than what is left', async () => {
      controlApi.setTeamsThreadResponse(TARGET_ID, 'never')
      const elapsed = async (): Promise<number> => {
        const start = performance.now()
        expect(await post(teamsThreadReply({ id: nextId() }))).toEqual(UNKNOWN_THREAD)
        return performance.now() - start
      }
      spendInTokenCheck(THREAD_DEADLINE_MS - 20)
      const nearDeadline = await elapsed()
      const wholeTimeout = await elapsed()
      expect(controlApi.teamsThreadRequests).toHaveLength(2)
      expect(wholeTimeout).toBeGreaterThanOrEqual(CONTROL_API_TIMEOUT_MS - 20)
      expect(nearDeadline).toBeLessThan(CONTROL_API_TIMEOUT_MS - 50)
    })
  })
})

describe('overlapping deliveries', () => {
  it('one event delivered twice at once asks twice and is handed off once', async () => {
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    let release = (): void => undefined
    const released = new Promise<void>(resolve => (release = resolve))
    controlApi.setTeamsThreadGate(() => released)
    const reply = teamsThreadReply({ id: nextId() })

    const answers = [post(reply), post(reply)]
    await vi.waitFor(() => expect(controlApi.teamsThreadRequests).toHaveLength(2))
    release()

    const settled = await Promise.all(answers)
    expect(settled).toHaveLength(2)
    expect(settled).toEqual(expect.arrayContaining([ACCEPTED, IGNORED]))
    expect(await settledHandoffs()).toEqual([
      expect.objectContaining({ providerMessageId: reply.id }),
    ])
  })

  it('an answer that arrives after the reader stopped waiting changes nothing', async () => {
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    let release = (): void => undefined
    const released = new Promise<void>(resolve => (release = resolve))
    controlApi.setTeamsThreadGate(() => released)
    const reply = teamsThreadReply({ id: nextId() })
    const mention = ownMentionPost()

    expect(await post(reply)).toEqual(UNKNOWN_THREAD)
    expect(await post(mention)).toEqual(ACCEPTED)
    expect(controlApi.teamsThreadRequests).toHaveLength(2)
    release()

    expect(await settledHandoffs()).toEqual([
      expect.objectContaining({ providerMessageId: mention.id, mentionedTargetBot: true }),
    ])
  })
})

function ownMentionPost(): Activity {
  return teamsChannelPost({ id: nextId() })
}
