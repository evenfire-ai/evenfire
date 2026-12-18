import { describe, expect, it } from 'vitest'
import {
  SLACK_NOTICE_KINDS,
  type SlackContextRawMessage,
  type SlackContextSendersAnswer,
  buildSlackChannelContext,
} from '../slackContextRead'

// J-M2a (S5): every notice kind a producer writes is read back as that kind.
// Written out on purpose: a list derived from SLACK_NOTICE_KINDS would shrink with it.
// Markers as their producers write them:
//   approval_requested      channel-reader formatter (slackApprovalSendOptions) and
//                           control-api workflowApprovalNotificationDeliveryWorker.ts SLACK_NOTICE_MARKER_APPROVAL_REQUESTED
//   workflow_event          control-api workflowApprovalNotificationDeliveryWorker.ts SLACK_NOTICE_MARKER_WORKFLOW_EVENT
//   approval_decision       control-api routes/internal/workflowApprovalReader.ts SLACK_NOTICE_MARKER_APPROVAL_DECISION
//   workflow_run_completed  channel-reader formatter (slackResultSendOptions)
//   plugin_notification     channel-reader formatter (formatPluginWorkloadSdkNotification)
const MARKERS = [
  ['approval_requested', 'evenfire_notice:approval_requested'],
  ['workflow_event', 'evenfire_notice:workflow_event'],
  ['approval_decision', 'evenfire_notice:approval_decision'],
  ['workflow_run_completed', 'evenfire_notice:workflow_run_completed'],
  ['plugin_notification', 'evenfire_notice:plugin_notification'],
] as const

describe('Slack context read of every notice kind (J-M2a, S5)', () => {
  const THIS_BOT = 'UBOT00001'
  const answer: SlackContextSendersAnswer = {
    members: [],
    thisBot: THIS_BOT,
    evenfireBots: [],
    readableExternalBots: [],
  }

  it.each(MARKERS)('reads a post of this bot marked %s as that notice kind', (kind, marker) => {
    const text = `Notice text for ${kind}`
    // The block shape control-api posts (workflowApprovalNotificationDeliveryWorker.ts
    // workflow_event section): one marked mrkdwn section carrying the notice text.
    const message: SlackContextRawMessage = {
      ts: '1700000000.000100',
      user: THIS_BOT,
      text,
      blocks: [{ type: 'section', block_id: marker, text: { type: 'mrkdwn', text } }],
    }

    const context = buildSlackChannelContext(
      'channel',
      { root: null, messages: [message], omittedEarlier: 0 },
      answer,
      new Set()
    )

    expect(context.messages).toEqual([
      { ts: message.ts, author: 'evenfire_notice', authorId: THIS_BOT, text, noticeKind: kind },
    ])
    expect(context.omittedOutside).toBe(0)
  })

  it('has a row for every kind the context read recognises', () => {
    expect([...SLACK_NOTICE_KINDS].sort()).toEqual(MARKERS.map(([kind]) => kind).sort())
  })
})
