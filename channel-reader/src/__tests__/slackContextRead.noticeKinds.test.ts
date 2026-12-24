import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type {
  ApprovalRequestedNotificationDelivery,
  NotificationDelivery,
  PluginWorkloadSdkNotificationDelivery,
  WorkflowRunCompletedNotificationDelivery,
} from '../notificationDeliveryClient'
import {
  SLACK_NOTICE_KINDS,
  type SlackContextRawMessage,
  type SlackContextSendersAnswer,
} from '../slackContextRead'
import { formatNotificationDelivery } from '../workflowApprovalNotificationFormatter'
import { buildUnnamedSlackContext } from './fixtures/unnamedContextRead'

// J-M2a (S5): every notice kind a producer writes is read back as that kind.
// The kinds are written out on purpose: a list derived from SLACK_NOTICE_KINDS
// would shrink with it. The markers are taken from their producers (R2-L7):
//   channel-reader: the first Slack block of formatNotificationDelivery's
//     output for an approval request, a run completion and a plugin
//     notification (workflowApprovalNotificationFormatter.ts);
//   control-api: the SLACK_NOTICE_MARKER_* constants, read from the source of
//     workflowApprovalNotificationDeliveryWorker.ts and
//     routes/internal/workflowApprovalReader.ts, exactly one match per name.

const CONTROL_API_SRC = resolve(__dirname, '../../../control-api/src')

/** The value of `const <name> = '<value>'` in a control-api source file; exactly one match. */
function controlApiMarker(file: string, name: string): string {
  const source = readFileSync(resolve(CONTROL_API_SRC, file), 'utf8')
  const matches = [...source.matchAll(new RegExp(`^const ${name} = '([^']+)'$`, 'gm'))]
  if (matches.length !== 1) {
    throw new Error(`${name}: ${matches.length} matches in control-api/src/${file}, expected 1`)
  }
  return matches[0]![1]!
}

const APPROVAL_REQUEST_ID = '11111111-2222-4333-8444-555555555555'
const WORKFLOW_RUN_ID = '66666666-7777-4888-9999-aaaaaaaaaaaa'

const approvalDelivery: ApprovalRequestedNotificationDelivery = {
  id: 'nd-approval',
  eventType: 'approval.requested',
  attempts: 1,
  medium: 'slack',
  providerUserId: 'U123',
  providerWorkspaceId: 'T123',
  providerChannelId: 'D123',
  payload: {
    approvalRequestId: APPROVAL_REQUEST_ID,
    recipeNamespace: 'sandbox-recipes',
    recipeName: 'due-diligence',
    title: 'Approve',
    body: 'Approve the run',
  },
}

const completedDelivery: WorkflowRunCompletedNotificationDelivery = {
  id: 'nd-completed',
  eventType: 'workflow.run.completed',
  attempts: 1,
  medium: 'slack',
  providerUserId: 'U123',
  providerWorkspaceId: 'T123',
  providerChannelId: 'U123',
  payload: {
    workflowRunId: WORKFLOW_RUN_ID,
    approvalRequestId: APPROVAL_REQUEST_ID,
    recipeNamespace: 'sandbox-recipes',
    recipeName: 'due-diligence',
    phase: 'Succeeded',
    providerMedium: 'slack',
    providerChannelId: 'U123',
    hasDownloadableItems: true,
  },
}

const pluginDelivery: PluginWorkloadSdkNotificationDelivery = {
  id: 'nd-plugin',
  eventType: 'plugin_workload_sdk.notification',
  attempts: 1,
  medium: 'slack',
  providerUserId: 'U123',
  providerWorkspaceId: 'T123',
  providerChannelId: 'C123',
  payload: {
    notificationId: 'not-1',
    origin: 'plugin_workload_sdk',
    recipeNamespace: 'sandbox-recipes',
    recipeName: 'sdk-recipe',
    callerRef: 'api',
    eventType: 'lead.followup.due',
    title: 'Follow up',
    body: 'Lead is due today',
  },
}

/** The block_id of the first Slack block the channel-reader formatter builds for `delivery`. */
function formatterMarker(delivery: NotificationDelivery): string {
  const formatted = formatNotificationDelivery(delivery, {
    communicationChannelRef: 'channels/slack',
  })
  const blockId = formatted.sendOptions?.slackBlocks?.[0]?.block_id
  if (typeof blockId !== 'string') {
    throw new Error(`the ${delivery.eventType} post has no block_id on its first Slack block`)
  }
  return blockId
}

const WORKER = 'services/workflowApprovalNotificationDeliveryWorker.ts'
const READER = 'routes/internal/workflowApprovalReader.ts'

const MARKERS: ReadonlyArray<readonly [kind: string, producer: string, marker: string]> = [
  ['approval_requested', 'channel-reader formatter', formatterMarker(approvalDelivery)],
  [
    'approval_requested',
    `control-api ${WORKER}`,
    controlApiMarker(WORKER, 'SLACK_NOTICE_MARKER_APPROVAL_REQUESTED'),
  ],
  [
    'workflow_event',
    `control-api ${WORKER}`,
    controlApiMarker(WORKER, 'SLACK_NOTICE_MARKER_WORKFLOW_EVENT'),
  ],
  [
    'approval_decision',
    `control-api ${READER}`,
    controlApiMarker(READER, 'SLACK_NOTICE_MARKER_APPROVAL_DECISION'),
  ],
  [
    'sender_notice',
    `control-api ${READER}`,
    controlApiMarker(READER, 'SLACK_NOTICE_MARKER_SENDER_NOTICE'),
  ],
  ['workflow_run_completed', 'channel-reader formatter', formatterMarker(completedDelivery)],
  ['plugin_notification', 'channel-reader formatter', formatterMarker(pluginDelivery)],
]

describe('Slack context read of every notice kind (J-M2a, S5)', () => {
  const THIS_BOT = 'UBOT00001'
  const answer: SlackContextSendersAnswer = {
    members: [],
    thisBot: THIS_BOT,
    evenfireBots: [],
    readableExternalBots: [],
  }

  it.each(MARKERS)(
    'reads a post of this bot marked as %s by the %s as that notice kind',
    (kind, _producer, marker) => {
      const text = `Notice text for ${kind}`
      // The block shape control-api posts (workflowApprovalNotificationDeliveryWorker.ts
      // workflow_event section): one marked mrkdwn section carrying the notice text.
      const message: SlackContextRawMessage = {
        ts: '1700000000.000100',
        user: THIS_BOT,
        text,
        blocks: [{ type: 'section', block_id: marker, text: { type: 'mrkdwn', text } }],
      }

      const context = buildUnnamedSlackContext(
        'channel',
        { root: null, messages: [message], omittedEarlier: 0 },
        answer,
        new Set()
      )

      expect(context.messages).toEqual([
        {
          ts: message.ts,
          author: 'evenfire_notice',
          authorId: THIS_BOT,
          authorName: 'unnamed account',
          text,
          noticeKind: kind,
        },
      ])
      expect(context.omittedOutside).toBe(0)
    }
  )

  it('has a row for every kind the context read recognises', () => {
    expect([...SLACK_NOTICE_KINDS].sort()).toEqual(
      [...new Set(MARKERS.map(([kind]) => kind))].sort()
    )
  })
})
