/**
 * S26 (R54): every Slack post and update of the approval reader's Slack target
 * routes carries the notice marker `block_id` `evenfire_notice:approval_decision`:
 * - send-message (`chat.postMessage`): a decision notice, the
 *   attachments-upgrading notice, and the notice to the sender of a message that
 *   did not reach the agent;
 * - update-message (`chat.update`): the replaced message keeps a marker block,
 *   with no blocks from the caller, with `blocks: []` (the reader's own call)
 *   and with caller blocks.
 * Notice texts come from the reader's own builder (`planDecisionFeedback`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { planDecisionFeedback } from '../../workflow-approval-request-reader/src/decisionFeedback.js'
import { createApp } from '../src/app.js'
import { encodeSlackTargetId } from '../src/utils/slackTargetId.js'
import { MockGateway } from './mockGateway.js'

vi.mock('../src/db.js', () => ({
  pool: { query: vi.fn() },
}))

const READER_TOKEN = 'dev-wa-reader-token'
const MARKER = 'evenfire_notice:approval_decision'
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

function markedBlock(text: string) {
  return { type: 'section', block_id: MARKER, text: { type: 'mrkdwn', text } }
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

  it('send-message marks the attachments-upgrading notice with the same kind', async () => {
    const text = `<@U0USER0001> ${ATTACHMENTS_UPGRADING_NOTICE}`

    const res = await post('send-message', { channelId: 'C123', text })

    expect(res.status).toBe(200)
    const call = slackCall()
    expect(call.url).toContain('/chat.postMessage')
    expect(call.body.blocks).toEqual([markedBlock(text)])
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
