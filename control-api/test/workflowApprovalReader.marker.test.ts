/**
 * S26 (R54): every Slack post and update of the approval reader's Slack target
 * routes carries a notice marker `block_id`:
 * - send-message (`chat.postMessage`): `evenfire_notice:approval_decision` on a
 *   decision notice and on any notice without a `noticeKind`, which is what a
 *   reader from before that field sends; `evenfire_notice:sender_notice` on a
 *   notice to the sender of a message that did not reach the agent;
 * - update-message (`chat.update`): the replaced message keeps a marker block,
 *   `evenfire_notice:approval_decision`, with no blocks from the caller, with
 *   `blocks: []` (the reader's own call) and with caller blocks.
 * Notice texts come from the reader's own builder (`planDecisionFeedback`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { sendSlackTargetMessage } from '../../workflow-approval-request-reader/src/controlApiClient.js'
import { planDecisionFeedback } from '../../workflow-approval-request-reader/src/decisionFeedback.js'
import { createApp } from '../src/app.js'
import { encodeSlackTargetId } from '../src/utils/slackTargetId.js'
import { MockGateway } from './mockGateway.js'

vi.mock('../src/db.js', () => ({
  pool: { query: vi.fn() },
}))

const READER_TOKEN = 'dev-wa-reader-token'
const CONTROL_API_URL = 'http://control-api.test'
const MARKER = 'evenfire_notice:approval_decision'
const SENDER_MARKER = 'evenfire_notice:sender_notice'
// workflow-approval-request-reader/src/server.ts:60-61 (module-private constant).
const ATTACHMENTS_UPGRADING_NOTICE =
  'File attachments are temporarily unavailable while the assistant service is upgrading. Please resend your message in a moment.'

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

async function seedSlackTarget(gateway: MockGateway): Promise<string> {
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name: 'slack-app' },
      spec: {
        credentialsSecretRef: { name: 'slack-app-credentials' },
        hostRef: 'agent-a',
        slackSettings: { replyInThreads: true, workspaceId: 'T123' },
      },
    },
    'channels'
  )
  gateway.seedSecret('slack-app-credentials', 'channels', {
    data: {
      'slack-bot-token': b64('fixture-bot-token'),
      'slack-signing-secret': b64('fixture-signing-secret'),
    },
  })
  return encodeSlackTargetId('channels', 'slack-app')
}

function markedBlock(text: string, marker = MARKER) {
  return { type: 'section', block_id: marker, text: { type: 'mrkdwn', text } }
}

let app: ReturnType<typeof createApp>
let targetId: string
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(async () => {
  const gateway = new MockGateway('channels')
  targetId = await seedSlackTarget(gateway)
  app = createApp(gateway as never)
  fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ ok: true, ts: '1710000000.000009' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  )
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function post(route: 'send-message' | 'update-message', body: Record<string, unknown>) {
  return request(app)
    .post(
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        targetId
      )}/${route}`
    )
    .set('authorization', `Bearer ${READER_TOKEN}`)
    .set('x-service-token', 'workflow-approval-reader')
    .send(body)
}

/** The one Slack call the route made: its method path and its JSON body. */
function slackCall(): { url: string; body: Record<string, unknown> } {
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
  return { url, body: JSON.parse(String(init.body)) }
}

describe('approval reader Slack routes: notice marker', () => {
  it('send-message marks a decision notice', async () => {
    const plan = planDecisionFeedback({
      medium: 'slack',
      decision: 'approve',
      result: { ok: false, status: 503, error: 'mcp_host_unavailable' },
    })
    expect(plan.notice).not.toBeNull()
    const text = `<@U0USER0001> ${plan.notice!.text}`

    const res = await post('send-message', {
      channelId: 'C123',
      text,
      threadTs: '1710000000.000001',
      noticeKind: 'approval_decision',
    })

    expect(res.status).toBe(200)
    const call = slackCall()
    expect(call.url).toContain('/chat.postMessage')
    expect(call.body).toEqual({
      channel: 'C123',
      text,
      thread_ts: '1710000000.000001',
      blocks: [markedBlock(text)],
    })
  })

  it.each([
    { name: 'a notice to the sender', noticeKind: 'sender_notice', marker: SENDER_MARKER },
    { name: 'a notice of a reader without the field', noticeKind: undefined, marker: MARKER },
  ])('send-message marks $name', async ({ noticeKind, marker }) => {
    const text = `<@U0USER0001> ${ATTACHMENTS_UPGRADING_NOTICE}`

    const res = await post('send-message', { channelId: 'C123', text, noticeKind })

    expect(res.status).toBe(200)
    const call = slackCall()
    expect(call.url).toContain('/chat.postMessage')
    expect(call.body.blocks).toEqual([markedBlock(text, marker)])
  })

  it.each([
    { noticeKind: 'approval_decision', marker: MARKER },
    { noticeKind: 'sender_notice', marker: SENDER_MARKER },
  ] as const)("send-message takes the reader's own $noticeKind request", async testCase => {
    const slackAnswer = fetchMock.getMockImplementation()!
    // The reader's client sends to this app; every other call is the one to Slack.
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (!String(url).startsWith(CONTROL_API_URL)) return slackAnswer(url, init)
      const res = await request(app)
        .post(new URL(String(url)).pathname)
        .set(init.headers as Record<string, string>)
        .send(JSON.parse(String(init.body)))
      return new Response(JSON.stringify(res.body), { status: res.status })
    })

    const result = await sendSlackTargetMessage(
      {
        controlApiBaseUrl: CONTROL_API_URL,
        controlApiToken: READER_TOKEN,
        controlApiTimeoutMs: 5000,
      } as Parameters<typeof sendSlackTargetMessage>[0],
      { targetId, channelId: 'C123', text: 'a notice', noticeKind: testCase.noticeKind }
    )

    expect(result).toMatchObject({ ok: true })
    const slackCalls = fetchMock.mock.calls.filter(
      ([url]) => !String(url).startsWith(CONTROL_API_URL)
    )
    expect(slackCalls).toHaveLength(1)
    const sent = JSON.parse(String((slackCalls[0]![1] as RequestInit).body))
    expect(sent.blocks).toEqual([markedBlock('a notice', testCase.marker)])
  })

  it('send-message refuses a kind it does not know', async () => {
    const body = { channelId: 'C123', text: 'a notice' }

    const res = await post('send-message', { ...body, noticeKind: 'workflow_event' })

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'invalid_slack_message' })
    expect(fetchMock).not.toHaveBeenCalled()
    // Witness: the same request with a known kind is sent.
    expect((await post('send-message', { ...body, noticeKind: 'sender_notice' })).status).toBe(200)
    expect(slackCall().body.text).toBe(body.text)
  })

  const updates: Array<{ name: string; blocks?: unknown[]; expectedRest: unknown[] }> = [
    { name: 'the reader call (blocks: [])', blocks: [], expectedRest: [] },
    { name: 'no blocks from the caller', expectedRest: [] },
    {
      name: 'caller blocks',
      blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'by a reviewer' }] }],
      expectedRest: [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'by a reviewer' }] }],
    },
  ]

  it.each(updates)('update-message keeps a marker block: $name', async testCase => {
    const plan = planDecisionFeedback({
      medium: 'slack',
      decision: 'deny',
      result: { ok: true },
    })
    expect(plan.shared).not.toBeNull()
    const text = plan.shared!.text

    const res = await post('update-message', {
      channelId: 'C123',
      messageTs: '1710000000.000002',
      text,
      ...(testCase.blocks ? { blocks: testCase.blocks } : {}),
    })

    expect(res.status).toBe(200)
    const call = slackCall()
    expect(call.url).toContain('/chat.update')
    expect(call.body).toEqual({
      channel: 'C123',
      ts: '1710000000.000002',
      text,
      blocks: [markedBlock(text), ...testCase.expectedRest],
    })
  })
})
