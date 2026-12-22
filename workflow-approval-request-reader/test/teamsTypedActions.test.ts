// A button's action value, pressed or typed. A press acts anywhere; the same value typed by
// a person acts only in a personal chat or when the message names the bot, and is ordinary
// text everywhere else.
//
// The server cases run the real server and its real control-api, channel-reader and
// mcp-host clients against fakes on loopback. Only the Teams token check is mocked.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { TeamsAdapter } from '../../channel-reader/src/channels/teams.js'
import type { ReaderConfig } from '../src/config.js'
import {
  isTeamsActionText,
  normalizeTeamsDecision,
  normalizeTeamsFileConsent,
  normalizeTeamsMessage,
  teamsAction,
  teamsHasUsableIdentity,
  teamsPressAction,
  teamsSourceMessageId,
} from '../src/decisionHandler.js'
import {
  TEAMS_ACTIVITY,
  TEAMS_QUOTE_TAG,
  teamsCardButtonData,
  teamsCardPress,
  teamsChannelPost,
  teamsGroupMessage,
  teamsGroupQuoteOfBot,
  teamsPersonalMessage,
  teamsThreadReply,
  teamsThreadReplyNamingAnotherBot,
} from './fixtures/teamsActivities.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  startFakeChannelReader,
  startFakeControlApi,
  waitForHandoffs,
} from './helpers/fakeBoundaries.js'

// channel-reader's config reads these when its Teams adapter is imported; the values are the
// ones its own tests set.
vi.hoisted(() => {
  process.env.CLERUM_HOST_REF ??= 'test-host'
  process.env.CLERUM_CONVERSATION_QUEUE_MAX_DEPTH ??= '64'
  process.env.CLERUM_CONVERSATION_QUEUE_MAX_TOTAL ??= '256'
})

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn().mockResolvedValue({ ok: true }),
}))

const APPROVAL_ID = '00000000-0000-4000-8000-0000000000a1'
const RUN_ID = '00000000-0000-4000-8000-0000000000b1'
const COMPACT_ID = Buffer.from(APPROVAL_ID.replace(/-/g, ''), 'hex').toString('base64url')
const BOT = `<at>${TEAMS_ACTIVITY.botName}</at>`

const APPROVE = `approve:${APPROVAL_ID}`
const COMPACT_DENY = `d:${COMPACT_ID}:fixture-recipe`
const TOOL = 'tool:a:abcdefghijklmnop'
const DOWNLOAD = `workflow_result_run:${RUN_ID}`
const ACTIONS = [APPROVE, COMPACT_DENY, TOOL, DOWNLOAD]

type Activity = Record<string, unknown>

/** What the reader's builders make of one activity: a decision, a download, or text. */
function outcome(activity: Activity): string {
  const decision = normalizeTeamsDecision(activity)
  if (decision) return `${decision.decision} ${decision.approvalRequestId}`
  const message = normalizeTeamsMessage(activity)
  if (!message) return 'nothing'
  return message.workflowRunId ? `download ${message.workflowRunId}` : `text ${message.content}`
}

const EXECUTED: Record<string, string> = {
  [APPROVE]: `approve ${APPROVAL_ID}`,
  [COMPACT_DENY]: `deny ${APPROVAL_ID}`,
  // channel-reader executes a tool value: the reader hands it off as content.
  [TOOL]: `text ${TOOL}`,
  [DOWNLOAD]: `download ${RUN_ID}`,
}

describe('the action of an activity', () => {
  describe.each(ACTIONS)('%s', value => {
    it.each([
      ['in a channel', teamsCardPress(value)],
      ['in a group chat', teamsCardPress(value, { conversation: 'group' })],
      ['in a personal chat', teamsCardPress(value, { conversation: 'personal' })],
      ['with a button label as text', teamsCardPress(value, { overrides: { text: 'Allow' } })],
      [
        'with the whole button data as value',
        teamsCardPress(value, { overrides: { value: teamsCardButtonData(value, 'Allow') } }),
      ],
      ['as an invoke', teamsCardPress(value, { overrides: { type: 'invoke', text: undefined } })],
    ])('acts when pressed %s', (_where, press) => {
      expect(teamsPressAction(press)).toBe(value)
      expect(teamsAction(press)).toBe(value)
      expect(outcome(press)).toBe(EXECUTED[value])
      expect(teamsSourceMessageId(press)).toBe(TEAMS_ACTIVITY.cardMessageId)
    })

    it.each([
      ['in a personal chat', teamsPersonalMessage({ text: value })],
      ['in a channel with the own mention', teamsChannelPost({ text: `${BOT} ${value}` })],
      ['in a group chat with the own mention', teamsGroupMessage({ text: `${BOT} ${value}` })],
      [
        'in a group chat over a quote of the bot',
        teamsGroupQuoteOfBot({ text: `${TEAMS_QUOTE_TAG}${value}` }),
      ],
    ])('acts when typed %s', (_where, typed) => {
      expect(teamsPressAction(typed)).toBe('')
      expect(teamsAction(typed)).toBe(value)
      expect(outcome(typed)).toBe(EXECUTED[value])
      expect(teamsSourceMessageId(typed)).toBe(TEAMS_ACTIVITY.messageId)
    })

    it.each([
      ['in a thread', teamsThreadReply({ text: value })],
      ['in a group chat', teamsGroupMessage({ text: value, entities: [] })],
      ['in a thread, naming another bot', teamsThreadReplyNamingAnotherBot({ text: value })],
    ])('is text when typed %s without naming the bot', (_where, typed) => {
      expect(teamsAction(typed)).toBe('')
      expect(outcome(typed)).toBe(`text ${value}`)
      expect(normalizeTeamsMessage(typed)).toMatchObject({
        content: value,
        providerSourceMessageId: TEAMS_ACTIVITY.messageId,
      })
      // Witness: the text is an action value, and pressed in the same thread it acts.
      expect(isTeamsActionText(value)).toBe(true)
      expect(outcome(teamsCardPress(value))).toBe(EXECUTED[value])
    })
  })

  it.each([`/approve ${APPROVAL_ID}`, `/deny ${APPROVAL_ID}`])(
    '"%s" is ordinary text everywhere',
    text => {
      expect(isTeamsActionText(text)).toBe(false)
      for (const activity of [
        teamsPersonalMessage({ text }),
        teamsChannelPost({ text: `${BOT} ${text}` }),
        teamsThreadReply({ text }),
      ]) {
        expect(outcome(activity)).toBe(`text ${text}`)
      }
    }
  )

  it.each([
    ['another action', { action: 'open' }],
    ['no action', { note: 'fixture' }],
  ])('a message whose value holds %s is typed text and its own source', (_name, value) => {
    const typed = teamsThreadReply({
      text: TOOL,
      overrides: { value, replyToId: TEAMS_ACTIVITY.cardMessageId },
    })
    expect(teamsPressAction(typed)).toBe('')
    expect(teamsAction(typed)).toBe('')
    expect(teamsSourceMessageId(typed)).toBe(TEAMS_ACTIVITY.messageId)
    expect(normalizeTeamsMessage(typed)).toMatchObject({
      content: TOOL,
      providerSourceMessageId: TEAMS_ACTIVITY.messageId,
    })
    // Witness: with the action value in `value`, the same activity is a press of its card.
    const press = { ...typed, value: { action: TOOL } }
    expect(teamsAction(press)).toBe(TOOL)
    expect(teamsSourceMessageId(press)).toBe(TEAMS_ACTIVITY.cardMessageId)
  })

  it('a press that names no card has no source', () => {
    const press = teamsCardPress(TOOL, { cardMessageId: null })
    expect(teamsAction(press)).toBe(TOOL)
    expect(teamsSourceMessageId(press)).toBe('')
    expect(normalizeTeamsMessage(press)?.providerSourceMessageId).toBe('')
  })

  it('an invoke that is not a press keeps its content, or its text, as text', () => {
    const invoke = (fields: Activity): Activity => ({
      ...teamsCardPress(TOOL),
      type: 'invoke',
      text: undefined,
      ...fields,
    })
    const consent = invoke({
      name: 'fileConsent/invoke',
      value: { type: 'fileUpload', action: 'accept', context: { workflowRunId: 'not-a-run' } },
    })
    expect(normalizeTeamsFileConsent(consent)).toBeNull()
    expect(teamsAction(consent)).toBe('')
    expect(normalizeTeamsMessage(consent)).toMatchObject({
      content: 'accept',
      providerSourceMessageId: TEAMS_ACTIVITY.cardMessageId,
    })
    expect(outcome(invoke({ value: {}, text: `${BOT} hello` }))).toBe('text hello')
    expect(outcome(invoke({ value: {}, text: APPROVE }))).toBe(EXECUTED[APPROVE])
    expect(outcome(invoke({ value: {} }))).toBe('nothing')
  })

  it('an activity has a usable identity only with a sender, a conversation and an id', () => {
    expect(teamsHasUsableIdentity(teamsThreadReply())).toBe(true)
    expect(teamsHasUsableIdentity(teamsCardPress(TOOL))).toBe(true)
    for (const overrides of [
      { from: {} },
      { conversation: {}, channelData: { tenant: { id: TEAMS_ACTIVITY.tenantId } } },
      { id: '' },
      { type: 'messageUpdate' },
      { from: { id: TEAMS_ACTIVITY.senderId, aadObjectId: 'not-a-guid' } },
    ]) {
      expect(teamsHasUsableIdentity(teamsThreadReply({ overrides }))).toBe(false)
    }
  })
})

describe('the press fixture', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('carries the button data of the card channel-reader posts', async () => {
    const posted: Activity[] = []
    vi.stubGlobal('fetch', async (_url: string, init: { body: unknown }) => {
      if (typeof init.body !== 'string') {
        return Response.json({ access_token: 'fixture-token', expires_in: 3600 })
      }
      posted.push(JSON.parse(init.body))
      return Response.json({ id: TEAMS_ACTIVITY.cardMessageId })
    })
    const adapter = new TeamsAdapter()
    await adapter.connect({
      teamsAppId: 'fixture-app',
      teamsAppPassword: 'fixture-password',
      teamsTenantId: TEAMS_ACTIVITY.tenantId,
      teamsServiceUrlsByConversationId: new Map([
        [TEAMS_ACTIVITY.channelId, TEAMS_ACTIVITY.serviceUrl],
      ]),
    })
    await adapter.sendMessage(TEAMS_ACTIVITY.channelId, 'Approve?', undefined, undefined, {
      teamsActions: [{ title: 'Allow', value: TOOL }],
    })
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({
      attachments: [
        {
          content: {
            actions: [{ type: 'Action.Submit', data: teamsCardButtonData(TOOL, 'Allow') }],
          },
        },
      ],
    })
  })
})

describe('typed and pressed values through the webhook', () => {
  const TARGET_ID = 'teams:typed-actions'
  const HOST_REF = 'host-teams-typed-actions'
  let createServer: (cfg: ReaderConfig) => http.Server
  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let mcpHost: http.Server
  const decisions: Array<{ approvalRequestId: string; decision: string }> = []
  let server: http.Server
  let sequence = 0

  const nextId = (): string => {
    sequence += 1
    return String(1_700_000_001_000 + sequence)
  }

  async function listen(target: http.Server): Promise<string> {
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
    const url = new URL('http://127.0.0.1')
    url.port = String((target.address() as AddressInfo).port)
    return url.origin
  }

  async function post(activity: Activity): Promise<{ status: number; body: unknown }> {
    const { port } = server.address() as AddressInfo
    const url = new URL('http://127.0.0.1')
    url.port = String(port)
    url.pathname = `/webhooks/teams/${encodeURIComponent(TARGET_ID)}`
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer teams-fake-token' },
      body: JSON.stringify(activity),
    })
    return { status: response.status, body: await response.json() }
  }

  /** What one accepted activity caused: exactly one decision or one hand-off body. */
  async function caused(activity: Activity): Promise<Activity> {
    decisions.length = 0
    channelReader.handoffs.length = 0
    expect(await post(activity)).toEqual({ status: 200, body: { ok: true } })
    await vi.waitFor(() =>
      expect(decisions.length + channelReader.handoffs.length).toBeGreaterThan(0)
    )
    expect(decisions.length + channelReader.handoffs.length).toBe(1)
    return decisions[0] ?? channelReader.handoffs[0]!.body
  }

  const EXECUTED_BODY: Record<string, Activity> = {
    [APPROVE]: { approvalRequestId: APPROVAL_ID, decision: 'approve' },
    [COMPACT_DENY]: { approvalRequestId: APPROVAL_ID, decision: 'deny' },
    [TOOL]: { kind: 'teams.message', content: TOOL },
    [DOWNLOAD]: { kind: 'teams.message', workflowRunId: RUN_ID },
  }

  beforeAll(async () => {
    ;({ createServer } = await import('../src/server.js'))
    controlApi = await startFakeControlApi({
      slackTargets: [],
      teamsTargets: [
        {
          targetId: TARGET_ID,
          hostRef: HOST_REF,
          namespace: 'channels',
          name: 'teams-typed-actions',
          providerWorkspaceId: TEAMS_ACTIVITY.tenantId,
          appId: 'fixture-app',
        },
      ],
    })
    channelReader = await startFakeChannelReader()
    mcpHost = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const { approvalRequestId, decision } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      decisions.push({ approvalRequestId, decision })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ success: true }))
    })
    const mcpHostBaseUrl = await listen(mcpHost)
    server = createServer({
      port: 0,
      mcpHostBaseUrl: '',
      mcpHostRef: '',
      mcpHostTargets: [{ hostRef: HOST_REF, baseUrl: mcpHostBaseUrl }],
      enabledMedia: new Set(['teams']),
      mcpHostTimeoutMs: 5000,
      mcpHostMessageTimeoutMs: 5000,
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 1000,
      controlApiBaseUrl: controlApi.baseUrl,
      controlApiToken: 'control-api-test-token',
      controlApiTimeoutMs: 4000,
      channelReaderUrlTemplate: channelReader.urlTemplate,
      channelReaderHandoffToken: 'handoff-test-token',
      channelReaderHandoffTimeoutMs: 5000,
    })
    await listen(server)
  })

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await new Promise<void>(resolve => mcpHost.close(() => resolve()))
    await controlApi.close()
    await channelReader.close()
  })

  beforeEach(() => {
    channelReader.handoffs.length = 0
    decisions.length = 0
    controlApi.teamsThreadRequests.length = 0
    controlApi.setTeamsThreadState(TARGET_ID, 'none')
  })

  it.each(ACTIONS)('%s typed in a group chat without naming the bot does nothing', async value => {
    expect(await post(teamsGroupMessage({ id: nextId(), text: value, entities: [] }))).toEqual({
      status: 200,
      body: { ok: true, ignored: true },
    })
    // Witness: the only thing that follows is what the pressed value causes.
    expect(
      await caused(teamsCardPress(value, { id: nextId(), conversation: 'group' }))
    ).toMatchObject(EXECUTED_BODY[value]!)
  })

  it.each(ACTIONS)(
    '%s typed in a thread only this bot follows is handed off as text',
    async value => {
      controlApi.setTeamsThreadState(TARGET_ID, 'sole')
      const id = nextId()
      const body = await caused(teamsThreadReply({ id, text: value }))
      expect(body).toMatchObject({
        kind: 'teams.message',
        content: value,
        mentionedTargetBot: false,
        providerMessageId: id,
        providerSourceMessageId: id,
      })
      expect(body).not.toHaveProperty('workflowRunId')
      expect(controlApi.teamsThreadRequests).toHaveLength(1)

      // Witness: pressed in the same thread it executes, and nobody asks for the thread.
      const pressed = await caused(teamsCardPress(value, { id: nextId() }))
      expect(pressed).toMatchObject(EXECUTED_BODY[value]!)
      expect(controlApi.teamsThreadRequests).toHaveLength(1)
    }
  )

  it.each(ACTIONS)('%s typed where the bot is addressed executes', async value => {
    for (const activity of [
      teamsPersonalMessage({ id: nextId(), text: value }),
      teamsGroupMessage({ id: nextId(), text: `${BOT} ${value}` }),
      teamsChannelPost({ id: nextId(), text: `${BOT} ${value}` }),
      teamsGroupQuoteOfBot({ id: nextId(), text: `${TEAMS_QUOTE_TAG}${value}` }),
    ]) {
      expect(await caused(activity)).toMatchObject(EXECUTED_BODY[value]!)
    }
  })

  it('a press hands off its card as the source, and no source without a card', async () => {
    const withCard = await caused(teamsCardPress(TOOL, { id: nextId() }))
    expect(withCard).toMatchObject({ providerSourceMessageId: TEAMS_ACTIVITY.cardMessageId })
    const withoutCard = await caused(teamsCardPress(TOOL, { id: nextId(), cardMessageId: null }))
    expect(withoutCard).toMatchObject({ kind: 'teams.message', content: TOOL })
    expect(withoutCard).not.toHaveProperty('providerSourceMessageId')
  })

  it('a message whose value is not an action goes through the gate as text', async () => {
    const overrides = { value: { action: 'open' }, replyToId: TEAMS_ACTIVITY.cardMessageId }
    expect(await post(teamsThreadReply({ id: nextId(), text: TOOL, overrides }))).toEqual({
      status: 200,
      body: { ok: true, ignored: true },
    })
    expect(controlApi.teamsThreadRequests).toHaveLength(1)
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    const id = nextId()
    expect(await caused(teamsThreadReply({ id, text: TOOL, overrides }))).toMatchObject({
      content: TOOL,
      mentionedTargetBot: false,
      providerMessageId: id,
      providerSourceMessageId: id,
    })
  })

  it('an approval command with a request id is text, and the gate decides', async () => {
    const text = `/approve ${APPROVAL_ID}`
    expect(await post(teamsGroupMessage({ id: nextId(), text, entities: [] }))).toEqual({
      status: 200,
      body: { ok: true, ignored: true },
    })
    expect(await caused(teamsPersonalMessage({ id: nextId(), text }))).toMatchObject({
      kind: 'teams.message',
      content: text,
    })
  })

  it('an invoke that is not a press is handed off as before, or refused when it is empty', async () => {
    const invoke = (value: Activity): Activity =>
      teamsCardPress(TOOL, {
        id: nextId(),
        overrides: { type: 'invoke', name: 'fileConsent/invoke', text: undefined, value },
      })
    const body = await caused(invoke({ action: 'accept', context: {} }))
    expect(body).toMatchObject({
      kind: 'teams.message',
      content: 'accept',
      providerSourceMessageId: TEAMS_ACTIVITY.cardMessageId,
    })
    expect(await post(invoke({}))).toEqual({
      status: 400,
      body: { error: 'invalid_decision_payload' },
    })
    expect(controlApi.teamsThreadRequests).toHaveLength(0)
    expect(await waitForHandoffs(channelReader, 1)).toHaveLength(1)
  })
})
