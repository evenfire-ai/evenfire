import { describe, expect, it } from 'vitest'
import { renderChannelContextBlock } from '../../agent/channelContext'
import { isChannelContextNoticeKind, validateChannelContext } from '../channelContextValidation'
import { slackChannelContext } from './fixtures/channelContextBody'

// Written out on purpose: a list derived from NOTICE_KINDS would shrink with it. Copy of
// channel-reader SLACK_NOTICE_KINDS (channel-reader/src/slackContextRead.ts), which
// labels these kinds from the markers their producers post:
//   approval_requested      channel-reader slackNoticeSections('approval_requested', …) in
//                           workflowApprovalNotificationFormatter.ts, and control-api
//                           SLACK_NOTICE_MARKER_APPROVAL_REQUESTED
//                           (services/workflowApprovalNotificationDeliveryWorker.ts)
//   workflow_event          control-api SLACK_NOTICE_MARKER_WORKFLOW_EVENT
//                           (services/workflowApprovalNotificationDeliveryWorker.ts)
//   approval_decision       control-api SLACK_NOTICE_MARKER_APPROVAL_DECISION
//                           (routes/internal/workflowApprovalReader.ts)
//   workflow_run_completed  channel-reader slackNoticeSections('workflow_run_completed', …)
//                           in workflowApprovalNotificationFormatter.ts
//   plugin_notification     channel-reader slackNoticeSections('plugin_notification', …)
//                           in workflowApprovalNotificationFormatter.ts
const NOTICE_KINDS = [
  'approval_requested',
  'workflow_event',
  'approval_decision',
  'workflow_run_completed',
  'plugin_notification',
] as const

// Every character of CHANNEL_CONTEXT_LINE_BREAK that JSON does not escape.
const UNESCAPED_LINE_BREAKS = [
  ['U+0085', '\u0085'],
  ['U+2028', '\u2028'],
  ['U+2029', '\u2029'],
] as const

/** The recorded producer body with fields of message 1 (its evenfire_notice line) changed. */
function withNoticeFields(fields: Record<string, unknown>): Record<string, unknown> {
  const context = slackChannelContext()
  const messages: Record<string, unknown>[] = context.messages.map(entry => ({ ...entry }))
  expect(messages[1].author).toBe('evenfire_notice')
  Object.assign(messages[1], fields)
  return { ...context, messages }
}

describe('validateChannelContext: notice kinds', () => {
  it.each(NOTICE_KINDS)('accepts and renders the notice kind %s', kind => {
    expect(isChannelContextNoticeKind(kind)).toBe(true)

    const validation = validateChannelContext(
      withNoticeFields({ author: 'evenfire_notice', noticeKind: kind })
    )
    expect(validation.ok).toBe(true)
    if (!validation.ok) return
    const block = renderChannelContextBlock(validation.value, 1_000_000)
    expect(block).toContain(`evenfire_notice (${kind}) `)
  })

  it('refuses an unknown notice kind', () => {
    expect(isChannelContextNoticeKind('approve_now')).toBe(false)
    expect(
      validateChannelContext(
        withNoticeFields({ author: 'evenfire_notice', noticeKind: 'approve_now' })
      )
    ).toEqual({ ok: false, reason: 'channelContext message noticeKind is not a known notice kind' })
  })
})

describe('validateChannelContext: line breaks in ts and authorId', () => {
  // Without these characters in CHANNEL_CONTEXT_LINE_BREAK the Slack id check right after
  // refuses the same value, so here only the reason would change. That the renderer refuses
  // them is pinned in agent/__tests__/channelContext.escapes.test.ts.
  const rows = UNESCAPED_LINE_BREAKS.flatMap(([label, ch]) => [
    ['ts', label, `1765000005${ch}000200`] as const,
    ['authorId', label, `U0THIS${ch}BOT01`] as const,
  ])

  it.each(rows)('refuses a %s holding %s as a line break', (field, _label, value) => {
    expect(validateChannelContext(withNoticeFields({ [field]: value }))).toEqual({
      ok: false,
      reason: 'channelContext message ts and authorId must not contain line breaks',
    })
  })
})
