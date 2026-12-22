/**
 * S26 (R54 family): every Slack post of the approval notification delivery
 * worker carries the notice marker `block_id` `evenfire_notice:<kind>`.
 * - approval.requested: `approval_requested`, on the section block;
 * - every other event (approval.updated, workflow.run.completed):
 *   `workflow_event`, on a section block that carries the post's text.
 * Telegram posts carry no Block Kit blocks.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  claimUserBoundNotificationDeliveries,
  markUserBoundNotificationDeliveryFailed,
  markUserBoundNotificationDeliverySent,
  markUserBoundNotificationDeliverySkippedNoBot,
} from '../src/services/notificationDeliveryQueueService.js'
import {
  type DeliveryWorkerConfig,
  deliverWorkflowApprovalNotificationsOnce,
} from '../src/services/workflowApprovalNotificationDeliveryWorker.js'

vi.mock('../src/services/notificationDeliveryQueueService.js', () => ({
  claimUserBoundNotificationDeliveries: vi.fn(),
  markUserBoundNotificationDeliveryFailed: vi.fn(),
  markUserBoundNotificationDeliverySent: vi.fn(),
  markUserBoundNotificationDeliverySkippedNoBot: vi.fn(),
}))

const claimMock = vi.mocked(claimUserBoundNotificationDeliveries)

const config: DeliveryWorkerConfig = {
  enabled: true,
  intervalMs: 1000,
  batchSize: 10,
  telegramApiRoot: 'http://provider.local',
  slackApiRoot: 'http://provider.local',
}

const APPROVAL_ID = '99999999-8888-7777-6666-555555555555'

function slackDelivery(eventType: string, payload: Record<string, unknown>) {
  return {
    id: 'delivery-1',
    eventType,
    attempts: 1,
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T-fixture',
    providerChannelId: 'C-fixture',
    mcpHostRef: 'sandbox-recipes/runtime-recipe',
    communicationChannelRef: 'channels/slack-a',
    payload: {
      approvalRequestId: APPROVAL_ID,
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'runtime-recipe',
      ...payload,
    },
  } as any
}

const cases = [
  {
    name: 'approval.requested',
    delivery: slackDelivery('approval.requested', {
      title: 'Approve runtime recipe',
      body: 'Approval requested for sandbox-recipes/runtime-recipe',
      actions: [
        { id: `approve:${APPROVAL_ID}`, decision: 'approve', label: 'Approve' },
        { id: `deny:${APPROVAL_ID}`, decision: 'deny', label: 'Deny' },
      ],
      metadata: {},
    }),
    marker: 'evenfire_notice:approval_requested',
    text: 'Approve runtime recipe\nApproval requested for sandbox-recipes/runtime-recipe',
    blockTypes: ['section', 'actions'],
  },
  {
    name: 'approval.updated',
    delivery: slackDelivery('approval.updated', { status: 'cancelled' }),
    marker: 'evenfire_notice:workflow_event',
    text: 'Approval cancelled for sandbox-recipes/runtime-recipe',
    blockTypes: ['section'],
  },
  {
    name: 'workflow.run.completed',
    delivery: slackDelivery('workflow.run.completed', {
      workflowRunId: 'run-1',
      phase: 'Succeeded',
      message: 'Workflow runtime-recipe completed.',
    }),
    marker: 'evenfire_notice:workflow_event',
    text: 'Workflow Succeeded for sandbox-recipes/runtime-recipe\nWorkflow runtime-recipe completed.',
    blockTypes: ['section'],
  },
]

describe('approval notification delivery worker: Slack notice marker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(markUserBoundNotificationDeliverySent).mockResolvedValue(true)
    vi.mocked(markUserBoundNotificationDeliveryFailed).mockResolvedValue(true)
    vi.mocked(markUserBoundNotificationDeliverySkippedNoBot).mockResolvedValue(true)
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true }),
    } as Response)
  })

  it.each(cases)('$name: the first block carries $marker', async testCase => {
    claimMock.mockResolvedValueOnce([]).mockResolvedValueOnce([testCase.delivery])
    const resolver = { resolve: vi.fn().mockResolvedValue({ slackBotToken: 'fixture-bot-token' }) }

    await expect(deliverWorkflowApprovalNotificationsOnce(config, resolver)).resolves.toBe(1)

    const calls = vi.mocked(global.fetch).mock.calls
    expect(calls).toHaveLength(1)
    expect(String(calls[0]![0])).toBe('http://provider.local/chat.postMessage')
    const body = JSON.parse(String((calls[0]![1] as RequestInit).body))
    expect(body.text).toBe(testCase.text)
    expect(body.blocks.map((block: { type: string }) => block.type)).toEqual(testCase.blockTypes)
    expect(body.blocks[0]).toEqual({
      type: 'section',
      block_id: testCase.marker,
      text: { type: 'mrkdwn', text: testCase.text },
    })
    expect(vi.mocked(markUserBoundNotificationDeliverySent)).toHaveBeenCalledWith('delivery-1')
  })

  it('Telegram posts carry no blocks', async () => {
    claimMock
      .mockResolvedValueOnce([
        { ...cases[1]!.delivery, medium: 'telegram', providerChannelId: '123' },
      ])
      .mockResolvedValueOnce([])
    const resolver = {
      resolve: vi.fn().mockResolvedValue({ telegramBotToken: 'fixture-telegram-token' }),
    }

    await expect(deliverWorkflowApprovalNotificationsOnce(config, resolver)).resolves.toBe(1)

    // Witness: the Telegram send ran with the same text.
    const calls = vi.mocked(global.fetch).mock.calls
    expect(calls).toHaveLength(1)
    const body = JSON.parse(String((calls[0]![1] as RequestInit).body))
    expect(body.text).toBe('Approval cancelled for sandbox-recipes/runtime-recipe')
    expect(body.blocks).toBeUndefined()
  })
})
