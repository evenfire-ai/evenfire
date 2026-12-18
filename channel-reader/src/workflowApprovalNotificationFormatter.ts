import { createHash } from 'node:crypto'
import { SLACK_SECTION_TEXT_LIMIT, escapeSlackText } from './channels/slackText'
import type {
  ApprovalRequestedNotificationDelivery,
  NotificationDelivery,
  PluginWorkloadSdkNotificationDelivery,
  WorkflowRunCompletedNotificationDelivery,
} from './notificationDeliveryClient'
import { SLACK_NOTICE_BLOCK_ID_PREFIX, type SlackNoticeKind } from './slackContextRead'
import {
  telegramWorkflowApprovalCallbackData,
  telegramWorkflowResultCallbackData,
} from './telegramCallbackData'
import type { SendMessageOptions, SlackBlock } from './types'

export type FormattedNotificationDelivery = {
  content: string
  sendOptions?: SendMessageOptions
}

export type FormatNotificationDeliveryOptions = {
  communicationChannelRef?: string | null
}

const TELEGRAM_PROVIDER_USER_ID_RE = /^\d{1,20}$/
const SLACK_PROVIDER_USER_ID_RE = /^[UW][A-Z0-9]{2,31}$/
const CHANNEL_ALIAS_LEN = 16
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const APPROVAL_ACTION_RE =
  /^([a-z]+):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::.*)?$/i

/**
 * The kinds of notice this formatter posts on Slack. Each Slack post carries a
 * block whose `block_id` is SLACK_NOTICE_BLOCK_ID_PREFIX followed by the kind,
 * so when the app later reads the thread or channel as context
 * (`slackContextRead.ts`), a post of an Evenfire bot carrying one is labelled a
 * notice of that kind instead of a message.
 */
type SlackNoticeFormatterKind = Extract<
  SlackNoticeKind,
  'approval_requested' | 'workflow_run_completed' | 'plugin_notification'
>

/**
 * Where to cut Slack-escaped `text` so the first piece fits one section block:
 * at the last line break in its second half when there is one, otherwise at
 * the limit, moved back so it splits neither an entity (`&amp;`, `&lt;`,
 * `&gt;`, the only `&` an escaped text holds) nor a surrogate pair. A text
 * that is not Slack-escaped and whose only `&` before the limit is its first
 * unit is cut at the limit.
 */
function slackSectionCut(text: string): number {
  const lineBreak = text.lastIndexOf('\n', SLACK_SECTION_TEXT_LIMIT - 1)
  if (lineBreak >= SLACK_SECTION_TEXT_LIMIT / 2) return lineBreak + 1
  let cut = SLACK_SECTION_TEXT_LIMIT
  const entityStart = text.lastIndexOf('&', cut - 1)
  if (entityStart >= 0 && text.indexOf(';', entityStart) >= cut) cut = entityStart
  if (isHighSurrogate(text.charCodeAt(cut - 1))) cut -= 1
  if (cut >= 1) return cut
  // Only a text that is not Slack-escaped can bring the cut back to its first
  // unit (an `&` there is not an entity): cut at the limit, which keeps every
  // piece non-empty, so slackNoticeSections always ends.
  return isHighSurrogate(text.charCodeAt(SLACK_SECTION_TEXT_LIMIT - 1))
    ? SLACK_SECTION_TEXT_LIMIT - 1
    : SLACK_SECTION_TEXT_LIMIT
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

/**
 * The mrkdwn section blocks that show a Slack notice, the first one marked.
 * When blocks are present Slack shows them instead of the message text, and a
 * section holds at most `SLACK_SECTION_TEXT_LIMIT` characters, so a longer
 * text (a plugin notification) is shown over several sections. With
 * `verbatim`, every section's text object sets `verbatim: true`, so Slack
 * shows its plain text as written: it parses no typed mention (`@here`,
 * `@channel`, `@everyone`) and links no channel name or URL.
 */
function slackNoticeSections(
  kind: SlackNoticeFormatterKind,
  text: string,
  verbatim: boolean
): SlackBlock[] {
  const pieces: string[] = []
  let rest = text
  while (rest.length > SLACK_SECTION_TEXT_LIMIT) {
    const cut = slackSectionCut(rest)
    pieces.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  pieces.push(rest)
  return pieces.map((piece, index) => ({
    type: 'section',
    ...(index === 0 ? { block_id: `${SLACK_NOTICE_BLOCK_ID_PREFIX}${kind}` } : {}),
    text: { type: 'mrkdwn', text: piece, ...(verbatim ? { verbatim: true } : {}) },
  }))
}

function escapeTelegramHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function isSharedProviderChannel(delivery: NotificationDelivery): boolean {
  return (
    String(delivery.providerChannelId || '').trim() !== String(delivery.providerUserId || '').trim()
  )
}

function communicationChannelAlias(communicationChannelRef?: string | null): string | null {
  return communicationChannelRef
    ? createHash('sha256').update(communicationChannelRef).digest('hex').slice(0, CHANNEL_ALIAS_LEN)
    : null
}

function approvalActionKind(value: string | undefined): 'approve' | 'deny' | null {
  const normalized = value?.trim().toLowerCase() || ''
  if (normalized.startsWith('approve:') || normalized.startsWith('approved:')) return 'approve'
  if (
    normalized.startsWith('deny:') ||
    normalized.startsWith('denied:') ||
    normalized.startsWith('reject:') ||
    normalized.startsWith('rejected:')
  ) {
    return 'deny'
  }
  return null
}

function slackApprovalActionValue(params: {
  decision: 'approve' | 'deny'
  approvalRequestId: string
  workflowRef: string
  communicationChannelRef?: string | null
}): string {
  const base = `${params.decision}:${params.approvalRequestId}:${params.workflowRef}`
  const channelAlias = communicationChannelAlias(params.communicationChannelRef)
  return channelAlias ? `${base}:${channelAlias}` : base
}

function slackApprovalSendOptions(
  delivery: ApprovalRequestedNotificationDelivery,
  content: string,
  options: FormatNotificationDeliveryOptions
): SendMessageOptions {
  const workflowRef = `${delivery.payload.recipeNamespace}/${delivery.payload.recipeName}`
  const rawActions =
    delivery.payload.actions && delivery.payload.actions.length > 0
      ? delivery.payload.actions
      : [
          { id: `approve:${delivery.payload.approvalRequestId}`, label: 'Approve' },
          { id: `deny:${delivery.payload.approvalRequestId}`, label: 'Deny' },
        ]
  const elements = rawActions
    .map(action => {
      const match = action.id.match(APPROVAL_ACTION_RE)
      const decision = approvalActionKind(action.id)
      if (!match || !decision) return null
      return {
        type: 'button' as const,
        action_id: `workflow_approval_${decision}`,
        text: {
          type: 'plain_text' as const,
          text: action.label || (decision === 'approve' ? 'Approve' : 'Deny'),
        },
        value: slackApprovalActionValue({
          decision,
          approvalRequestId: match[2] || delivery.payload.approvalRequestId,
          workflowRef,
          communicationChannelRef: options.communicationChannelRef,
        }),
        ...(decision === 'approve' ? { style: 'primary' as const } : {}),
        ...(decision === 'deny' ? { style: 'danger' as const } : {}),
      }
    })
    .filter((element): element is NonNullable<typeof element> => !!element)

  const sections = slackNoticeSections('approval_requested', content, false)
  return {
    slackBlocks: elements.length > 0 ? [...sections, { type: 'actions', elements }] : sections,
  }
}

function teamsApprovalSendOptions(
  delivery: ApprovalRequestedNotificationDelivery,
  options: FormatNotificationDeliveryOptions
): SendMessageOptions | undefined {
  if (delivery.medium !== 'teams') return undefined

  const workflowRef = `${delivery.payload.recipeNamespace}/${delivery.payload.recipeName}`
  const rawActions =
    delivery.payload.actions && delivery.payload.actions.length > 0
      ? delivery.payload.actions
      : [
          { id: `approve:${delivery.payload.approvalRequestId}`, label: 'Approve' },
          { id: `deny:${delivery.payload.approvalRequestId}`, label: 'Deny' },
        ]
  const actions = rawActions
    .map(action => {
      const match = action.id.match(APPROVAL_ACTION_RE)
      const decision = approvalActionKind(action.id)
      if (!match || !decision) return null
      return {
        title: action.label || (decision === 'approve' ? 'Approve' : 'Deny'),
        value: slackApprovalActionValue({
          decision,
          approvalRequestId: match[2] || delivery.payload.approvalRequestId,
          workflowRef,
          communicationChannelRef: options.communicationChannelRef,
        }),
        ...(decision === 'approve' ? { style: 'positive' as const } : {}),
        ...(decision === 'deny' ? { style: 'destructive' as const } : {}),
      }
    })
    .filter((action): action is NonNullable<typeof action> => !!action)

  return actions.length > 0 ? { teamsActions: actions } : undefined
}

function completionMessageForPhase(
  recipeName: string,
  phase: WorkflowRunCompletedNotificationDelivery['payload']['phase'],
  sharedChannel: boolean,
  hasDownloadableItems: boolean
): string {
  if (phase === 'Succeeded') {
    if (!hasDownloadableItems) {
      return 'Workflow ' + recipeName + ' completed.'
    }
    return sharedChannel
      ? 'Workflow ' + recipeName + ' completed. Results are ready for the verified user.'
      : 'Workflow ' + recipeName + ' completed. Results are ready.'
  }
  return 'Workflow ' + recipeName + ' finished with status ' + phase + '.'
}

function formatWorkflowApprovalNotification(
  delivery: ApprovalRequestedNotificationDelivery,
  options: FormatNotificationDeliveryOptions
): FormattedNotificationDelivery {
  const recipeName = delivery.payload.recipeName
  const content = `Approve workflow ${recipeName}?`
  return {
    content,
    ...(delivery.medium === 'telegram'
      ? {
          sendOptions: {
            telegramInlineKeyboard: [
              [
                {
                  text: 'Approve',
                  callbackData: telegramWorkflowApprovalCallbackData(
                    'approve',
                    delivery.payload.approvalRequestId
                  ),
                },
                {
                  text: 'Deny',
                  callbackData: telegramWorkflowApprovalCallbackData(
                    'deny',
                    delivery.payload.approvalRequestId
                  ),
                },
              ],
            ],
          },
        }
      : delivery.medium === 'slack'
        ? { sendOptions: slackApprovalSendOptions(delivery, content, options) }
        : { sendOptions: teamsApprovalSendOptions(delivery, options) }),
  }
}

function telegramResultSendOptions(
  workflowRunId: string,
  base: SendMessageOptions = {}
): SendMessageOptions | undefined {
  const callbackData = telegramWorkflowResultCallbackData(workflowRunId)
  if (!callbackData) return undefined
  return {
    ...base,
    telegramInlineKeyboard: [[{ text: 'Download result', callbackData }]],
  }
}

/**
 * The blocks of a Slack completion notice: the marked text, then a download
 * button when the run has downloadable items and a valid run id.
 */
function slackResultSendOptions(
  workflowRunId: string,
  content: string,
  hasDownloadableItems: boolean
): SendMessageOptions {
  const sections = slackNoticeSections('workflow_run_completed', content, false)
  const normalized = workflowRunId.trim()
  if (!hasDownloadableItems || !UUID_RE.test(normalized)) return { slackBlocks: sections }
  return {
    slackBlocks: [
      ...sections,
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'workflow_result_download',
            text: { type: 'plain_text', text: 'Download result' },
            value: `workflow_result_run:${normalized}`,
          },
        ],
      },
    ],
  }
}

function teamsResultSendOptions(workflowRunId: string): SendMessageOptions | undefined {
  const normalized = workflowRunId.trim()
  if (!UUID_RE.test(normalized)) return undefined
  return {
    teamsActions: [{ title: 'Download result', value: `workflow_result_run:${normalized}` }],
  }
}

function workflowCompletionHasDownloadableItems(
  delivery: WorkflowRunCompletedNotificationDelivery
): boolean {
  return delivery.payload.phase === 'Succeeded' && delivery.payload.hasDownloadableItems === true
}

function formatWorkflowRunCompletedNotification(
  delivery: WorkflowRunCompletedNotificationDelivery
): FormattedNotificationDelivery {
  const recipeName = delivery.payload.recipeName?.trim() || 'workflow'
  const workflowRunId = delivery.payload.workflowRunId?.trim() || ''
  const sharedChannel = isSharedProviderChannel(delivery)
  const hasDownloadableItems = workflowCompletionHasDownloadableItems(delivery)
  const message = completionMessageForPhase(
    recipeName,
    delivery.payload.phase,
    sharedChannel,
    hasDownloadableItems
  )
  if (!sharedChannel) {
    const sendOptions =
      delivery.medium === 'slack'
        ? slackResultSendOptions(workflowRunId, message, hasDownloadableItems)
        : hasDownloadableItems
          ? delivery.medium === 'telegram'
            ? telegramResultSendOptions(workflowRunId)
            : delivery.medium === 'teams'
              ? teamsResultSendOptions(workflowRunId)
              : undefined
          : undefined
    return {
      content: message,
      ...(sendOptions ? { sendOptions } : {}),
    }
  }

  if (delivery.medium === 'slack' && SLACK_PROVIDER_USER_ID_RE.test(delivery.providerUserId)) {
    const content = '<@' + delivery.providerUserId + '> ' + message
    return {
      content,
      sendOptions: slackResultSendOptions(workflowRunId, content, hasDownloadableItems),
    }
  }

  if (
    delivery.medium === 'telegram' &&
    TELEGRAM_PROVIDER_USER_ID_RE.test(delivery.providerUserId)
  ) {
    const sendOptions = hasDownloadableItems
      ? telegramResultSendOptions(workflowRunId, { parseMode: 'telegram-html' })
      : undefined
    return {
      content:
        '<a href="tg://user?id=' +
        delivery.providerUserId +
        '">User</a> ' +
        escapeTelegramHtml(message),
      ...(sendOptions ? { sendOptions } : { sendOptions: { parseMode: 'telegram-html' as const } }),
    }
  }

  const sendOptions =
    delivery.medium === 'slack'
      ? slackResultSendOptions(workflowRunId, 'Verified user ' + message, hasDownloadableItems)
      : hasDownloadableItems
        ? delivery.medium === 'telegram'
          ? telegramResultSendOptions(workflowRunId)
          : delivery.medium === 'teams'
            ? teamsResultSendOptions(workflowRunId)
            : undefined
        : undefined
  return {
    content: 'Verified user ' + message,
    ...(sendOptions ? { sendOptions } : {}),
  }
}

/**
 * Plugin Workload SDK notification (plan §4.3): the payload's title/body
 * were validated and authorized by control-api. No reply commands — these are
 * informational intents from recipe workloads. On Slack the text is escaped
 * with `escapeSlackText`, so markup a plugin author writes (`<!channel>`,
 * `<@U…>`, `<url|label>`) is shown as text instead of notifying or linking.
 * Its sections set `verbatim: true`, so a typed `@here`, `@channel` or
 * `@everyone` notifies nobody, and a channel name or a URL is shown as plain
 * text, not as a link.
 * On Teams it is sent as a plain-text Adaptive Card, so Markdown and HTML
 * show as written. Telegram is sent unchanged.
 */
function formatPluginWorkloadSdkNotification(
  delivery: PluginWorkloadSdkNotificationDelivery
): FormattedNotificationDelivery {
  const title = delivery.payload.title?.trim() || 'Workflow notification'
  const body = delivery.payload.body?.trim() ?? ''
  const content = body ? `${title}\n${body}` : title
  if (delivery.medium === 'teams') {
    return { content, sendOptions: { teamsPlainText: true } }
  }
  if (delivery.medium === 'slack') {
    const escaped = escapeSlackText(content)
    return {
      content: escaped,
      sendOptions: { slackBlocks: slackNoticeSections('plugin_notification', escaped, true) },
    }
  }
  return { content }
}

export function formatNotificationDelivery(
  delivery: NotificationDelivery,
  options: FormatNotificationDeliveryOptions = {}
): FormattedNotificationDelivery {
  if (delivery.eventType === 'approval.requested') {
    return formatWorkflowApprovalNotification(delivery, options)
  }
  if (delivery.eventType === 'workflow.run.completed') {
    return formatWorkflowRunCompletedNotification(delivery)
  }
  if (delivery.eventType === 'plugin_workload_sdk.notification') {
    return formatPluginWorkloadSdkNotification(delivery)
  }
  const unknown = delivery as { eventType?: unknown }
  throw new Error(`unsupported_notification_delivery_event:${String(unknown.eventType)}`)
}
