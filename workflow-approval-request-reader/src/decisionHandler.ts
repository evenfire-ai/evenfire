import { slackEditCheck, slackEventFields, slackEventId } from './slackEventFields.js'
import {
  SLACK_ANY_MENTION_SOURCE,
  ownMentionLengthAt,
  withoutLeadingOwnMention,
} from './slackMention.js'
import { teamsCleanText, teamsNaming, teamsTextWithoutMentions } from './teamsNaming.js'
import { isToolApprovalActionValue } from './toolApprovalAction.js'

export type ApprovalDecision = 'approve' | 'deny'
export type ApprovalMedium = 'telegram' | 'slack' | 'teams'

export type ReaderDecisionCommand = {
  approvalRequestId?: string
  mcpHostRef?: string | null
  medium: ApprovalMedium
  providerUserId: string
  /** Teams: `from.aadObjectId` of the verified activity, as received. */
  providerDirectoryUserId?: string
  providerWorkspaceId?: string | null
  providerChannelId?: string | null
  providerChannelType?: string | null
  providerEventId: string
  /** Teams: `serviceUrl` of the verified activity, as received. */
  serviceUrl?: string
  decision?: ApprovalDecision
  note?: string | null
  // Figure D: 8-byte sha256 of communication_channel_ref, extracted from the
  // provider action value. Propagated to mcp-host → control-api so the D1 STRICT
  // filter can prove the callback came from the bot that delivered.
  channelAlias?: string | null
}

export type ReaderEnrollmentCommand = {
  nonce: string
  mcpHostRef?: string | null
  communicationChannelRef?: string | null
  medium: 'telegram' | 'slack' | 'teams'
  providerUserId: string
  /** Teams: `from.aadObjectId` of the verified activity, as received. */
  providerDirectoryUserId?: string
  providerWorkspaceId?: string | null
  providerChannelId?: string | null
  providerConversationId?: string | null
  providerReplyToMessageId?: string | null
  providerChannelType?: string | null
  providerChannelTitle?: string | null
  providerTeamId?: string | null
  providerTeamsChannelId?: string | null
  providerEventId?: string | null
  serviceUrl?: string | null
}

export type ProviderAttachmentDownloadRef =
  | {
      provider: 'slack'
      fileId: string
      urlPrivateDownload?: string | null
      urlPrivate?: string | null
      fileAccess?: string | null
      isExternal?: boolean
    }
  | {
      provider: 'teams'
      mode: 'file_download_info'
      downloadUrl: string
      uniqueId?: string | null
    }
  | {
      provider: 'teams'
      mode: 'inline_content'
      contentUrl: string
      serviceUrl: string
    }

export type ProviderAttachmentDescriptorV1 = {
  providerAttachmentId: string
  filename: string | null
  declaredMediaType: string | null
  reportedSizeBytes: number | null
  downloadRef: ProviderAttachmentDownloadRef
}

export type ProviderAttachmentExtractionError = {
  filename: string | null
  code: string
  message: string
}

export type ReaderMessageCommand = {
  content: string
  workflowRunId?: string
  mcpHostRef?: string | null
  communicationChannelRef?: string | null
  medium: 'slack' | 'teams'
  providerUserId: string
  /** Teams: `from.aadObjectId` of the verified activity, as received. */
  providerDirectoryUserId?: string
  providerWorkspaceId: string
  providerChannelId: string
  providerConversationId?: string | null
  providerThreadRootId?: string | null
  providerReplyToMessageId?: string | null
  /** Teams: `teamsSourceMessageId` of the activity; empty when a press names no card. */
  providerSourceMessageId?: string
  providerEventId: string
  providerMessageTs: string
  /** `edited.ts` of a Slack edit; absent for every other message. */
  providerMessageEditTs?: string
  threadTs?: string | null
  slackEventKind?: 'event_callback' | 'block_actions'
  attachments?: ProviderAttachmentDescriptorV1[]
  attachmentErrors?: ProviderAttachmentExtractionError[]
  providerChannelType?: string | null
  serviceUrl?: string | null
}

export type ReaderTeamsFileConsentCommand = {
  action: 'accept' | 'decline'
  workflowRunId: string
  artifactName: string
  providerUserId: string
  /** `from.aadObjectId` of the verified activity, as received. */
  providerDirectoryUserId?: string
  providerWorkspaceId: string
  providerChannelId: string
  providerConversationId: string
  providerReplyToMessageId: string
  providerChannelType?: string | null
  providerEventId: string
  providerMessageId: string
  serviceUrl: string
  uploadInfo?: {
    contentUrl: string
    uploadUrl: string
    uniqueId: string
    name?: string
    fileType?: string
  }
}

export type SlackMessageNormalizeOptions = {
  /** The receiving target's bot user id: only its own mention is ever removed. */
  botUserId: string
}

export type SlackEnrollmentNormalizeOptions = {
  /** The receiving target's bot user id: only its own mention may lead a verify command. */
  botUserId: string
}

const APPROVAL_COMMAND_RE =
  /^(approve|deny|approved|denied|reject|rejected):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::(sandbox-recipes\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?))?(?::([0-9a-f]{16}))?$/i
// 4th group (optional): channelAlias — present on Figure D deliveries
// (worker embeds sha256(comm_channel_ref).slice(0,16) / 64-bit), absent on
// legacy/Figure C.
const COMPACT_APPROVAL_COMMAND_RE =
  /^(a|d):([A-Za-z0-9_-]{22}):(~[0-9a-f]{16}|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::([0-9a-f]{16}))?$/i
const WORKFLOW_RESULT_RUN_ACTION_RE =
  /^workflow_result_run:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function teamsChannelData(payload: unknown): Record<string, unknown> {
  return asRecord(asRecord(payload).channelData)
}

function teamsTenantId(payload: unknown): string {
  const body = asRecord(payload)
  const conversation = asRecord(body.conversation)
  const channelData = teamsChannelData(payload)
  const tenant = asRecord(channelData.tenant)
  return asString(tenant.id) || asString(conversation.tenantId)
}

function teamsConversationId(payload: unknown): string {
  return asString(asRecord(asRecord(payload).conversation).id)
}

/** The `;messageid=` value of the conversation id: the root of the message's thread. */
export function teamsConversationMessageId(payload: unknown): string {
  const conversationId = teamsConversationId(payload)
  const match = conversationId.match(/[;?&]messageid=([^;?&]+)/i)
  if (!match?.[1]) return ''
  try {
    return decodeURIComponent(match[1])
  } catch {
    // Not percent-encoded: the value is the id itself.
    return match[1]
  }
}

function teamsProviderChannelId(payload: unknown): string {
  const channel = asRecord(teamsChannelData(payload).channel)
  return asString(channel.id) || teamsConversationId(payload)
}

function teamsProviderTeamId(payload: unknown): string | null {
  return asString(asRecord(teamsChannelData(payload).team).id) || null
}

function teamsProviderTeamsChannelId(payload: unknown): string | null {
  return asString(asRecord(teamsChannelData(payload).channel).id) || null
}

function teamsConversationType(payload: unknown): string | null {
  return asString(asRecord(asRecord(payload).conversation).conversationType) || null
}

function teamsConversationTitle(payload: unknown): string | null {
  const body = asRecord(payload)
  const conversation = asRecord(body.conversation)
  const channelData = teamsChannelData(payload)
  const channel = asRecord(channelData.channel)
  const team = asRecord(channelData.team)
  const from = asRecord(body.from)
  return (
    asString(channel.name) ||
    asString(team.name) ||
    asString(conversation.name) ||
    asString(from.name) ||
    null
  )
}

function teamsUserId(payload: unknown): string {
  return asString(asRecord(asRecord(payload).from).id)
}

export function teamsActivityId(payload: unknown): string {
  return asString(asRecord(payload).id)
}

function teamsProviderEventId(identity: {
  tenantId: string
  channelId: string
  activityId: string
}): string {
  return `teams:${identity.tenantId}:${identity.channelId}:${identity.activityId}`
}

function teamsReplyToMessageId(payload: unknown): string {
  const body = asRecord(payload)
  const channelData = teamsChannelData(payload)
  return (
    asString(body.replyToId) ||
    asString(channelData.replyToId) ||
    asString(channelData.messageId) ||
    teamsConversationMessageId(payload) ||
    teamsActivityId(payload)
  )
}

function teamsThreadRootId(payload: unknown): string {
  return teamsConversationMessageId(payload) || teamsActivityId(payload)
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

const TEAMS_FILE_TYPE_TO_MEDIA_TYPE: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
}

function teamsDeclaredMediaTypeFromFileType(fileType: string): string | null {
  const normalized = fileType.trim().replace(/^\.+/, '').toLowerCase()
  if (!normalized) return null
  if (normalized.includes('/')) return normalized
  return TEAMS_FILE_TYPE_TO_MEDIA_TYPE[normalized] ?? null
}

function deterministicTeamsAttachmentId(activityId: string, index: number): string {
  return `teams:${activityId}:${index}`
}

function extractTeamsAttachments(
  payload: unknown,
  activityId: string,
  serviceUrl: string
): {
  attachments: ProviderAttachmentDescriptorV1[]
  attachmentErrors: ProviderAttachmentExtractionError[]
} {
  const body = asRecord(payload)
  if (asString(body.type) !== 'message') {
    return { attachments: [], attachmentErrors: [] }
  }
  const rawAttachments = Array.isArray(body.attachments) ? body.attachments : []
  const attachments: ProviderAttachmentDescriptorV1[] = []
  const attachmentErrors: ProviderAttachmentExtractionError[] = []

  for (let index = 0; index < rawAttachments.length; index += 1) {
    const att = asRecord(rawAttachments[index])
    const rawContentType = asString(att.contentType)
    const baseContentType = rawContentType.split(';')[0].trim().toLowerCase()
    if (baseContentType === 'text/html') continue

    const filename = typeof att.name === 'string' && att.name.trim().length > 0 ? att.name : null

    if (baseContentType === 'application/vnd.microsoft.teams.file.download.info') {
      const content = asRecord(att.content)
      const downloadUrl = asString(content.downloadUrl)
      if (!downloadUrl || !isHttpUrl(downloadUrl)) {
        attachmentErrors.push({
          filename,
          code: 'provider_scope_unsupported',
          message: 'Microsoft Teams did not provide a downloadable file URL for this attachment.',
        })
        continue
      }
      const uniqueId = asString(content.uniqueId) || null
      attachments.push({
        providerAttachmentId: uniqueId || deterministicTeamsAttachmentId(activityId, index),
        filename,
        declaredMediaType: teamsDeclaredMediaTypeFromFileType(asString(content.fileType)),
        reportedSizeBytes: null,
        downloadRef: {
          provider: 'teams',
          mode: 'file_download_info',
          downloadUrl,
          uniqueId,
        },
      })
      continue
    }

    const contentUrl = asString(att.contentUrl)
    if (contentUrl && isHttpUrl(contentUrl)) {
      attachments.push({
        providerAttachmentId: deterministicTeamsAttachmentId(activityId, index),
        filename,
        declaredMediaType: rawContentType || null,
        reportedSizeBytes: null,
        downloadRef: {
          provider: 'teams',
          mode: 'inline_content',
          contentUrl,
          serviceUrl,
        },
      })
      continue
    }

    attachmentErrors.push({
      filename,
      code: 'provider_scope_unsupported',
      message: 'Microsoft Teams did not provide a downloadable content URL for this attachment.',
    })
  }

  return { attachments, attachmentErrors }
}

function teamsServiceUrl(payload: unknown): string {
  return asString(asRecord(payload).serviceUrl)
}

function teamsIsInvoke(payload: unknown): boolean {
  return asString(asRecord(payload).type) === 'invoke'
}

/** What a card's button sent in `value`, whether or not it is an action of ours. */
function teamsPressedContent(payload: unknown): string {
  const value = asRecord(asRecord(payload).value)
  const teams = asRecord(value.msteams)
  const nestedValue = asRecord(teams.value)
  return (
    asString(value.action) ||
    asString(value.value) ||
    asString(nestedValue.action) ||
    asString(teams.text)
  )
}

/** The text of an `invoke`, which no person types: what its button sent, else its text. */
function teamsInvokeText(payload: unknown): string {
  return teamsPressedContent(payload) || teamsTextWithoutMentions(payload)
}

/**
 * True when the text is a value one of our buttons carries: a workflow decision, a tool
 * approval or a result download. It does not say whether a button was pressed.
 */
export function isTeamsActionText(text: string): boolean {
  return (
    parseApprovalCommand(text) !== null ||
    WORKFLOW_RESULT_RUN_ACTION_RE.test(text) ||
    isToolApprovalActionValue(text)
  )
}

/** The action value a pressed button carries, or '' when the activity is not a press. */
export function teamsPressAction(payload: unknown): string {
  const pressed = teamsPressedContent(payload)
  return isTeamsActionText(pressed) ? pressed : ''
}

/**
 * The action an activity asks for, or '' when it asks for none: the pressed one; else the
 * typed one, only in a personal chat or when the message names this bot. The same value
 * typed anywhere else is ordinary text. No person types an `invoke`, so its text needs no
 * naming.
 */
export function teamsAction(payload: unknown): string {
  const pressed = teamsPressAction(payload)
  if (pressed) return pressed
  let typed: string
  if (teamsIsInvoke(payload)) {
    typed = teamsInvokeText(payload)
  } else {
    const { kind, named } = teamsNaming(payload)
    if (kind !== 'personal' && !named) return ''
    typed = teamsCleanText(payload)
  }
  return isTeamsActionText(typed) ? typed : ''
}

/**
 * The id of the message an activity is about, to compare with the thread root: the card
 * for a pressed button, and the message itself for typed text. A press carries its card in
 * `replyToId`, and its own activity id names only the press, so the result is empty for a
 * press without `replyToId`. Typed text may also carry `replyToId`, which names another
 * message and is not used. A `message` whose `value` holds something other than an action
 * is typed text; an `invoke` with any content in `value` comes from a card.
 */
export function teamsSourceMessageId(payload: unknown): string {
  const fromCard = teamsIsInvoke(payload) ? teamsPressedContent(payload) : teamsPressAction(payload)
  return fromCard ? asString(asRecord(payload).replyToId) : teamsActivityId(payload)
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * `from.aadObjectId` of a verified Teams activity: absent (or empty) stays absent,
 * and a value that is not a GUID refuses the identity. A card's content is never read.
 */
function teamsDirectoryUserId(
  payload: unknown
): { ok: true; value: string | null } | { ok: false } {
  const raw = asRecord(asRecord(payload).from).aadObjectId
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'string') return { ok: false }
  const value = raw.trim()
  if (!value) return { ok: true, value: null }
  return GUID_RE.test(value) ? { ok: true, value } : { ok: false }
}

function teamsMessageIdentity(payload: unknown): {
  tenantId: string
  userId: string
  directoryUserId: string | null
  channelId: string
  conversationId: string
  threadRootId: string
  replyToMessageId: string
  /** `teamsAction`: what the activity decides or downloads is read here, never in `text`. */
  action: string
  text: string
  activityId: string
  conversationType?: string | null
  conversationTitle?: string | null
  teamId?: string | null
  teamsChannelId?: string | null
  serviceUrl: string
} | null {
  const body = asRecord(payload)
  const type = asString(body.type)
  if (type !== 'message' && type !== 'invoke') return null
  const tenantId = teamsTenantId(payload)
  const userId = teamsUserId(payload)
  const directoryUserId = teamsDirectoryUserId(payload)
  if (!directoryUserId.ok) return null
  const channelId = teamsProviderChannelId(payload)
  const conversationId = teamsConversationId(payload)
  const threadRootId = teamsThreadRootId(payload)
  const replyToMessageId = teamsReplyToMessageId(payload)
  const action = teamsAction(payload)
  const text = action || (type === 'invoke' ? teamsInvokeText(payload) : teamsCleanText(payload))
  const activityId = teamsActivityId(payload)
  const serviceUrl = teamsServiceUrl(payload)
  if (
    !tenantId ||
    !userId ||
    !channelId ||
    !conversationId ||
    !replyToMessageId ||
    !activityId ||
    !serviceUrl
  ) {
    return null
  }
  return {
    tenantId,
    userId,
    directoryUserId: directoryUserId.value,
    channelId,
    conversationId,
    threadRootId,
    replyToMessageId,
    action,
    text,
    activityId,
    conversationType: teamsConversationType(payload),
    conversationTitle: teamsConversationTitle(payload),
    teamId: teamsProviderTeamId(payload),
    teamsChannelId: teamsProviderTeamsChannelId(payload),
    serviceUrl,
  }
}

/** Who sent a Teams activity, with the values its hand-off to channel-reader carries. */
export type TeamsSenderIdentity = {
  providerUserId: string
  /** The sender's directory id; null when the activity carries none. */
  providerDirectoryUserId: string | null
  /** The channel, or the whole conversation id when the activity names no channel. */
  providerChannelId: string
  serviceUrl: string
}

/** Null when the activity lacks something a Teams command needs (`teamsMessageIdentity`). */
export function teamsSenderIdentity(payload: unknown): TeamsSenderIdentity | null {
  const identity = teamsMessageIdentity(payload)
  return (
    identity && {
      providerUserId: identity.userId,
      providerDirectoryUserId: identity.directoryUserId,
      providerChannelId: identity.channelId,
      serviceUrl: identity.serviceUrl,
    }
  )
}

/** One forwarded message inside a Slack message: an attachment with `is_share: true`. */
type SlackSharedMessage = { authorName: string; authorId: string; text: string }

/**
 * The shared messages a Slack event carries, in attachment order. A share whose text is
 * empty after trimming is dropped: it carries no content, so it neither makes an event a
 * message nor renders a block.
 */
function slackSharedMessages(attachments: unknown[]): SlackSharedMessage[] {
  return attachments
    .map(asRecord)
    .filter(attachment => attachment.is_share === true)
    .map(attachment => ({
      authorName: asString(attachment.author_name),
      authorId: asString(attachment.author_id),
      text: asString(attachment.text),
    }))
    .filter(share => share.text.trim() !== '')
}

function extractSlackAttachments(rawFiles: unknown[]): ProviderAttachmentDescriptorV1[] {
  const attachments: ProviderAttachmentDescriptorV1[] = []
  for (const rawFile of rawFiles) {
    const file = asRecord(rawFile)
    const fileId = asString(file.id)
    if (!fileId) continue
    const filename = asString(file.name) || asString(file.title) || null
    const declaredMediaType = asString(file.mimetype) || null
    const reportedSizeBytes =
      typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0
        ? file.size
        : null
    attachments.push({
      providerAttachmentId: fileId,
      filename,
      declaredMediaType,
      reportedSizeBytes,
      downloadRef: {
        provider: 'slack',
        fileId,
        urlPrivateDownload: asString(file.url_private_download) || null,
        urlPrivate: asString(file.url_private) || null,
        fileAccess: asString(file.file_access) || null,
        isExternal: Boolean(file.is_external),
      },
    })
  }
  return attachments
}

/**
 * What a Slack payload may be and still be read. `subtypes`: the subtypes a post may
 * carry; a thread reply also sent to the channel (`thread_broadcast`) is a message, and
 * enrollment keeps reading only plain posts and file shares. `edits`: whether a
 * `message_changed` edit is read (messages read it; enrollment does not, as at the base).
 */
type SlackIdentityAdmission = { subtypes: ReadonlySet<string>; edits: boolean }
const SLACK_MESSAGE_ADMISSION: SlackIdentityAdmission = {
  subtypes: new Set(['file_share', 'thread_broadcast']),
  edits: true,
}
const SLACK_ENROLLMENT_ADMISSION: SlackIdentityAdmission = {
  subtypes: new Set(['file_share']),
  edits: false,
}

/**
 * A person's Slack message, read through the edit accessor (`slackEventFields`). A
 * `message_changed` event is read only as an edit: it carries `edited`, a person wrote it
 * and its text changed (`slackEditCheck`); every other update is not a message.
 */
function slackMessageIdentity(
  payload: unknown,
  admission: SlackIdentityAdmission
): {
  teamId: string
  userId: string
  channelId: string
  /** The top-level text: the comment of a forward, empty when none was typed. */
  text: string
  shares: SlackSharedMessage[]
  /** The reader's event id; the edit identity for a message that carries `edited`. */
  eventId: string
  threadTs: string | null
  /** The message's ts; for an edit, the original message's ts. */
  ts: string
  /** `edited.ts`, for a message that carries `edited`; null otherwise. */
  editedTs: string | null
  eventType: 'message' | 'app_mention'
  attachments: ProviderAttachmentDescriptorV1[]
} | null {
  const body = asRecord(payload)
  if (asString(body.type) !== 'event_callback') return null
  const fields = slackEventFields(payload)
  const eventType = fields.type
  if (eventType !== 'message' && eventType !== 'app_mention') return null
  if (fields.changed && (!admission.edits || slackEditCheck(payload) !== 'edit')) return null
  if ((fields.subtype && !admission.subtypes.has(fields.subtype)) || fields.botId) return null

  const teamId = asString(body.team_id) || fields.team
  const userId = fields.user
  const channelId = fields.channel
  const text = fields.text
  const ts = fields.ts
  const eventId = slackEventId(payload, fields)
  // A forward without a comment has an empty top-level text; its content is the share.
  // Shares with empty text are already dropped, so they never make the event usable.
  const shares = slackSharedMessages(fields.attachments)
  const attachments = extractSlackAttachments(fields.files)
  if (!teamId || !userId || !channelId || !eventId) return null
  if (!text && shares.length === 0 && attachments.length === 0) return null
  return {
    teamId,
    userId,
    channelId,
    text,
    shares,
    eventId,
    ts,
    threadTs: fields.threadTs || null,
    editedTs: fields.editedTs || null,
    eventType,
    attachments,
  }
}

/**
 * True when the payload is a Slack message the reader matches against the target
 * bot's mentions, an edit included: the only payloads for which control-api must read
 * the bot's user id. An update without `edited`, with an unchanged text, or by a bot is
 * not one, so the bot's id is not asked for it.
 */
export function slackEventReadsBotUserId(payload: unknown): boolean {
  return slackMessageIdentity(payload, SLACK_MESSAGE_ADMISSION) !== null
}

function slackDownloadActionIdentity(payload: unknown): ReaderMessageCommand | null {
  const body = asRecord(payload)
  if (asString(body.type) !== 'block_actions') return null
  const actions = Array.isArray(body.actions) ? body.actions : []
  const action = asRecord(actions[0])
  const raw = asString(action.value ?? action.action_id)
  const runMatch = raw.match(WORKFLOW_RESULT_RUN_ACTION_RE)
  if (!runMatch) return null
  const workflowRunId = runMatch[1].toLowerCase()

  const user = asRecord(body.user)
  const team = asRecord(body.team)
  const channel = asRecord(body.channel)
  const message = asRecord(body.message)
  const container = asRecord(body.container)
  const providerUserId = asString(user.id)
  const providerWorkspaceId = asString(team.id)
  const providerChannelId = asString(channel.id) || asString(container.channel_id)
  const providerMessageTs =
    asString(container.message_ts) || asString(message.ts) || asString(action.action_ts)
  if (!providerUserId || !providerWorkspaceId || !providerChannelId || !providerMessageTs) {
    return null
  }

  const providerEventPart =
    asString(body.trigger_id) ||
    asString(action.action_ts) ||
    `${providerUserId}:workflow_result:${workflowRunId}`
  return {
    medium: 'slack',
    content: 'Download the completed workflow result',
    workflowRunId,
    providerUserId,
    providerWorkspaceId,
    providerChannelId,
    providerEventId: `slack:${providerWorkspaceId}:${providerChannelId}:${providerEventPart}`,
    providerMessageTs,
    threadTs: asString(message.thread_ts) || asString(container.thread_ts) || null,
    slackEventKind: 'block_actions',
  }
}

function slackToolApprovalActionIdentity(payload: unknown): ReaderMessageCommand | null {
  const body = asRecord(payload)
  if (asString(body.type) !== 'block_actions') return null
  const actions = Array.isArray(body.actions) ? body.actions : []
  const action = asRecord(actions[0])
  const raw = asString(action.value ?? action.action_id)
  if (!isToolApprovalActionValue(raw)) return null

  const user = asRecord(body.user)
  const team = asRecord(body.team)
  const channel = asRecord(body.channel)
  const message = asRecord(body.message)
  const container = asRecord(body.container)
  const providerUserId = asString(user.id)
  const providerWorkspaceId = asString(team.id)
  const providerChannelId = asString(channel.id) || asString(container.channel_id)
  const providerMessageTs =
    asString(container.message_ts) || asString(message.ts) || asString(action.action_ts)
  if (!providerUserId || !providerWorkspaceId || !providerChannelId || !providerMessageTs) {
    return null
  }

  const providerEventPart =
    asString(body.trigger_id) || asString(action.action_ts) || `${providerUserId}:${raw}`
  return {
    medium: 'slack',
    content: raw,
    providerUserId,
    providerWorkspaceId,
    providerChannelId,
    providerEventId: `slack:${providerWorkspaceId}:${providerChannelId}:${providerEventPart}`,
    providerMessageTs,
    threadTs: asString(message.thread_ts) || asString(container.thread_ts) || null,
    slackEventKind: 'block_actions',
  }
}

const SLACK_USER_ID = /^[UW][A-Z0-9]+$/

/**
 * The first line of a forwarded block. It names the author when the share carries a name.
 * With a user id alone it carries a mention of that user, which channel-reader replaces
 * with the name Slack gives. Any other author id says nothing to a reader and is left out.
 *
 * The author chose the name, so it loses its angle brackets: a name such as `<@U…>` would
 * be replaced with another person's name, or count as a mention of this bot.
 */
function slackShareHeader(share: SlackSharedMessage): string {
  const authorName = share.authorName.replace(/[<>]/g, '').trim()
  if (authorName) return `Forwarded message from ${authorName}:`
  if (SLACK_USER_ID.test(share.authorId)) return `Forwarded message from <@${share.authorId}>:`
  return 'Forwarded message:'
}

/**
 * Removes a leading mention of the target's own bot (`<@ID>` or `<@ID|label>`); any
 * other leading mention stays.
 */
function stripLeadingSlackMention(text: string, botUserId: string): string {
  return withoutLeadingOwnMention(text, botUserId).trim()
}

/**
 * Where a Slack message was posted, for the leading-mention strip: a one-to-one DM (a
 * channel id that starts with `D`) or a channel or group DM. Slack sends both a `message`
 * and an `app_mention` copy of a post that mentions the app only in a channel or group DM.
 */
type SlackConversationKind = 'one_to_one_dm' | 'channel_or_group'

function slackConversationKind(channelId: string): SlackConversationKind {
  return channelId.startsWith('D') ? 'one_to_one_dm' : 'channel_or_group'
}

/**
 * The content handed off for a Slack message: the comment (the top-level text), then a
 * blank line and one block per forwarded message with text, in order, separated by blank
 * lines. Without a comment the content is the blocks alone. A block's header names the
 * author by name, by a mention when the share carries only a user id, or not at all.
 *
 * The comment is the text without the target's leading mention, whatever follows the
 * mention, so the `message` and the `app_mention` copy of one post hand off the same
 * content. The one exception is a `message` in a one-to-one DM, which Slack sends without
 * an `app_mention` copy: its comment is the text as typed, trimmed.
 */
function slackMessageContent(
  payload: unknown,
  text: string,
  shares: SlackSharedMessage[],
  options: SlackMessageNormalizeOptions,
  conversation: SlackConversationKind
): string {
  const comment =
    conversation === 'one_to_one_dm' && slackEventFields(payload).type === 'message'
      ? text.trim()
      : stripLeadingSlackMention(text, options.botUserId)
  if (shares.length === 0) return comment
  const forwarded = shares.map(share => `${slackShareHeader(share)}\n${share.text}`).join('\n\n')
  return comment ? `${comment}\n\n${forwarded}` : forwarded
}

function parseApprovalCommand(value: unknown): {
  decision: ApprovalDecision
  approvalRequestId: string
  mcpHostRef?: string
  channelAlias?: string
} | null {
  const raw = asString(value)
  const match = raw.match(APPROVAL_COMMAND_RE)
  if (match) {
    return {
      decision: /^(approve|approved)$/i.test(match[1]) ? 'approve' : 'deny',
      approvalRequestId: match[2],
      ...(match[3] ? { mcpHostRef: match[3] } : {}),
      ...(match[4] ? { channelAlias: match[4].toLowerCase() } : {}),
    }
  }

  const compact = raw.match(COMPACT_APPROVAL_COMMAND_RE)
  if (!compact) return null
  try {
    const hex = Buffer.from(compact[2], 'base64url').toString('hex')
    if (hex.length !== 32) return null
    return {
      decision: compact[1].toLowerCase() === 'a' ? 'approve' : 'deny',
      approvalRequestId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(
        16,
        20
      )}-${hex.slice(20)}`,
      mcpHostRef: `sandbox-recipes/${compact[3].toLowerCase()}`,
      ...(compact[4] ? { channelAlias: compact[4].toLowerCase() } : {}),
    }
  } catch {
    return null
  }
}

export function normalizeGenericDecision(
  medium: ApprovalMedium,
  payload: unknown
): ReaderDecisionCommand | null {
  const body = asRecord(payload)
  const decision = asString(body.decision)
  const approvalRequestId = asString(body.approvalRequestId)
  const mcpHostRef = asString(body.mcpHostRef)
  const providerUserId = asString(body.providerUserId)
  const providerEventId = asString(body.providerEventId)
  const hasLegacyApproval = (decision === 'approve' || decision === 'deny') && approvalRequestId
  if (!hasLegacyApproval || !providerUserId || !providerEventId) {
    return null
  }
  return {
    medium,
    ...(approvalRequestId ? { approvalRequestId } : {}),
    ...(mcpHostRef ? { mcpHostRef } : {}),
    providerUserId,
    providerWorkspaceId: asString(body.providerWorkspaceId) || null,
    providerChannelId: asString(body.providerChannelId) || null,
    providerEventId,
    ...(decision === 'approve' || decision === 'deny' ? { decision } : {}),
    note: asString(body.note) || null,
  }
}

export function normalizeTelegramDecision(payload: unknown): ReaderDecisionCommand | null {
  const body = asRecord(payload)
  const callback = asRecord(body.callback_query)
  const command = parseApprovalCommand(callback.data)
  const from = asRecord(callback.from)
  const message = asRecord(callback.message)
  const chat = asRecord(message.chat)
  const providerUserId = String(from.id ?? '').trim()
  if (!command || !providerUserId) return normalizeGenericDecision('telegram', payload)
  const providerChannelId = String(chat.id ?? '').trim()
  if (!providerChannelId) return null
  const providerEventId = asString(callback.id)
  return {
    medium: 'telegram',
    approvalRequestId: command.approvalRequestId,
    ...(command.mcpHostRef ? { mcpHostRef: command.mcpHostRef } : {}),
    providerUserId,
    providerChannelId,
    providerChannelType: asString(chat.type) || null,
    providerEventId: providerEventId
      ? `telegram:${providerChannelId}:${providerEventId}`
      : `telegram:${providerChannelId}:${providerUserId}:${command.approvalRequestId}`,
    decision: command.decision,
    ...(command.channelAlias ? { channelAlias: command.channelAlias } : {}),
  }
}

export function normalizeSlackDecision(payload: unknown): ReaderDecisionCommand | null {
  const body = asRecord(payload)
  const actions = Array.isArray(body.actions) ? body.actions : []
  const action = asRecord(actions[0])
  const command = parseApprovalCommand(action.value ?? action.action_id)
  const user = asRecord(body.user)
  const team = asRecord(body.team)
  const channel = asRecord(body.channel)
  const providerUserId = asString(user.id)
  if (!command || !providerUserId) return normalizeGenericDecision('slack', payload)
  const providerWorkspaceId = asString(team.id)
  const providerChannelId = asString(channel.id)
  if (!providerWorkspaceId || !providerChannelId) return null
  const providerEventPart = asString(body.trigger_id) || asString(action.action_ts)
  return {
    medium: 'slack',
    approvalRequestId: command.approvalRequestId,
    ...(command.mcpHostRef ? { mcpHostRef: command.mcpHostRef } : {}),
    providerUserId,
    providerWorkspaceId,
    providerChannelId,
    providerEventId: `slack:${providerWorkspaceId}:${providerChannelId}:${
      providerEventPart || `${providerUserId}:${command.approvalRequestId}`
    }`,
    decision: command.decision,
    ...(command.channelAlias ? { channelAlias: command.channelAlias } : {}),
  }
}

export function normalizeTeamsDecision(payload: unknown): ReaderDecisionCommand | null {
  const identity = teamsMessageIdentity(payload)
  if (!identity) return normalizeGenericDecision('teams', payload)
  const command = parseApprovalCommand(identity.action)
  if (!command) return normalizeGenericDecision('teams', payload)
  return {
    medium: 'teams',
    approvalRequestId: command.approvalRequestId,
    ...(command.mcpHostRef ? { mcpHostRef: command.mcpHostRef } : {}),
    providerUserId: identity.userId,
    ...(identity.directoryUserId ? { providerDirectoryUserId: identity.directoryUserId } : {}),
    providerWorkspaceId: identity.tenantId,
    providerChannelId: identity.channelId,
    providerChannelType: identity.conversationType ?? null,
    providerEventId: teamsProviderEventId(identity),
    serviceUrl: identity.serviceUrl,
    decision: command.decision,
    ...(command.channelAlias ? { channelAlias: command.channelAlias } : {}),
  }
}

export function normalizeTelegramEnrollment(payload: unknown): ReaderEnrollmentCommand | null {
  const body = asRecord(payload)
  const message = asRecord(body.message)
  const text = asString(message.text)
  const match = text.match(/^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{16,})$/)
  const from = asRecord(message.from)
  const chat = asRecord(message.chat)
  const providerUserId = String(from.id ?? '').trim()
  const providerChannelId = String(chat.id ?? '').trim()
  if (!match || !providerUserId || !providerChannelId) return null
  return {
    medium: 'telegram',
    nonce: match[1],
    providerUserId,
    providerChannelId,
  }
}

/**
 * A `verify <code>` command in a Slack `message` or `app_mention` event with no
 * subtype or a file share (`SLACK_ENROLLMENT_ADMISSION`). A `message_changed` edit is
 * never read; an event that carries `edited` (the `app_mention` copy of an edit) is read
 * like any other, with the edit event id `<ts>:edited:<edited.ts>`. Null for every other
 * payload, a thread reply also sent to the channel (`thread_broadcast`) included.
 */
export function normalizeSlackEventEnrollment(
  payload: unknown,
  options: SlackEnrollmentNormalizeOptions
): ReaderEnrollmentCommand | null {
  const message = slackMessageIdentity(payload, SLACK_ENROLLMENT_ADMISSION)
  if (!message) return null
  // A verify command may start with the target's own mention (`<@ID>` or
  // `<@ID|label>`), never another one's.
  const ownMentionLength = ownMentionLengthAt(message.text, 0, options.botUserId)
  const command =
    ownMentionLength > 0 ? message.text.slice(ownMentionLength).trimStart() : message.text
  const match = command.match(/^\/?verify\s+(\d{6})$/i)
  if (!match) return null
  return {
    medium: 'slack',
    nonce: match[1],
    providerUserId: message.userId,
    providerWorkspaceId: message.teamId,
    providerChannelId: message.channelId,
    providerEventId: `slack:${message.teamId}:${message.channelId}:${message.eventId}`,
  }
}

/**
 * A click on a `workflow_approval_link:<code>` action. It reads no mention, so it needs
 * no bot user id. The server calls it only for payloads without message identity.
 */
export function normalizeSlackActionEnrollment(payload: unknown): ReaderEnrollmentCommand | null {
  const body = asRecord(payload)
  const actions = Array.isArray(body.actions) ? body.actions : []
  const action = asRecord(actions[0])
  const raw = asString(action.value ?? action.action_id)
  const match = raw.match(/^workflow_approval_link:(\d{6})$/)
  const user = asRecord(body.user)
  const team = asRecord(body.team)
  const channel = asRecord(body.channel)
  const providerUserId = asString(user.id)
  const providerWorkspaceId = asString(team.id)
  const providerChannelId = asString(channel.id)
  const providerChannelType = asString(channel.type)
  const providerChannelName = asString(channel.name)
  if (!match || !providerUserId || !providerWorkspaceId || !providerChannelId) return null
  return {
    medium: 'slack',
    nonce: match[1],
    providerUserId,
    providerWorkspaceId,
    providerChannelId,
    providerChannelType: providerChannelType || null,
    providerChannelTitle: providerChannelName ? `#${providerChannelName.replace(/^#/, '')}` : null,
  }
}

export function normalizeTeamsEnrollment(payload: unknown): ReaderEnrollmentCommand | null {
  const identity = teamsMessageIdentity(payload)
  if (!identity) return null
  const match = identity.text.match(/^\/?verify\s+(\d{6})$/i)
  if (!match) return null
  return {
    medium: 'teams',
    nonce: match[1],
    providerUserId: identity.userId,
    ...(identity.directoryUserId ? { providerDirectoryUserId: identity.directoryUserId } : {}),
    providerWorkspaceId: identity.tenantId,
    providerChannelId: identity.channelId,
    providerConversationId: identity.conversationId,
    providerReplyToMessageId: identity.replyToMessageId,
    providerChannelType: identity.conversationType ?? null,
    providerChannelTitle: identity.conversationTitle ?? null,
    providerTeamId: identity.teamId ?? null,
    providerTeamsChannelId: identity.teamsChannelId ?? null,
    providerEventId: teamsProviderEventId(identity),
    serviceUrl: identity.serviceUrl,
  }
}

export function normalizeSlackUrlVerification(payload: unknown): string | null {
  const body = asRecord(payload)
  if (asString(body.type) !== 'url_verification') return null
  return asString(body.challenge) || null
}

/**
 * A tool approval or download click (`block_actions`). It reads no mention, so it
 * needs no bot user id.
 */
export function normalizeSlackActionMessage(payload: unknown): ReaderMessageCommand | null {
  const toolApprovalAction = slackToolApprovalActionIdentity(payload)
  if (toolApprovalAction) return toolApprovalAction
  return slackDownloadActionIdentity(payload)
}

/** A `verify <code>` command, bare or behind a leading mention of any user, labelled or not. */
const SLACK_VERIFY_COMMAND_RE = new RegExp(
  `^(?:${SLACK_ANY_MENTION_SOURCE}\\s*)?\\/?verify\\s+\\d{6}$`,
  'i'
)

/**
 * A Slack message (a payload with message identity, see `slackEventReadsBotUserId`)
 * to hand to the agent. Null for every other payload and for a `verify <code>`
 * command, bare or behind a leading mention of any user: behind the target's own
 * mention it is enrolment, behind anyone else's it is not ours.
 */
export function normalizeSlackEventMessage(
  payload: unknown,
  options: SlackMessageNormalizeOptions
): ReaderMessageCommand | null {
  const message = slackMessageIdentity(payload, SLACK_MESSAGE_ADMISSION)
  if (!message) return null
  if (SLACK_VERIFY_COMMAND_RE.test(message.text)) return null
  const content = slackMessageContent(
    payload,
    message.text,
    message.shares,
    options,
    slackConversationKind(message.channelId)
  )
  if (!content && message.attachments.length === 0) return null
  return {
    medium: 'slack',
    content,
    providerUserId: message.userId,
    providerWorkspaceId: message.teamId,
    providerChannelId: message.channelId,
    providerEventId: `slack:${message.teamId}:${message.channelId}:${message.eventId}`,
    providerMessageTs: message.ts,
    threadTs: message.threadTs,
    slackEventKind: 'event_callback',
    ...(message.attachments.length > 0 ? { attachments: message.attachments } : {}),
    // An edit: channel-reader makes the Host's message id the edit identity from it.
    ...(message.editedTs ? { providerMessageEditTs: message.editedTs } : {}),
  }
}

/**
 * True when the Slack message's text is a `verify <code>` command, bare or behind a
 * leading mention of any user (`SLACK_VERIFY_COMMAND_RE`).
 */
export function slackEventIsVerifyCommand(payload: unknown): boolean {
  return SLACK_VERIFY_COMMAND_RE.test(slackEventFields(payload).text)
}

function teamsDownloadActionIdentity(payload: unknown): ReaderMessageCommand | null {
  const identity = teamsMessageIdentity(payload)
  if (!identity) return null
  const runMatch = identity.action.match(WORKFLOW_RESULT_RUN_ACTION_RE)
  if (!runMatch) return null
  return {
    medium: 'teams',
    content: 'Download the completed workflow result',
    workflowRunId: runMatch[1].toLowerCase(),
    providerUserId: identity.userId,
    ...(identity.directoryUserId ? { providerDirectoryUserId: identity.directoryUserId } : {}),
    providerWorkspaceId: identity.tenantId,
    providerChannelId: identity.channelId,
    providerConversationId: identity.conversationId,
    providerThreadRootId: identity.threadRootId,
    providerReplyToMessageId: identity.replyToMessageId,
    providerSourceMessageId: teamsSourceMessageId(payload),
    providerChannelType: identity.conversationType ?? null,
    providerEventId: teamsProviderEventId(identity),
    providerMessageTs: identity.activityId,
    serviceUrl: identity.serviceUrl,
  }
}

export function normalizeTeamsMessage(payload: unknown): ReaderMessageCommand | null {
  const downloadAction = teamsDownloadActionIdentity(payload)
  if (downloadAction) return downloadAction

  const identity = teamsMessageIdentity(payload)
  if (!identity) return null
  if (parseApprovalCommand(identity.action)) return null
  if (/^\/?verify\s+\d{6}$/i.test(identity.text)) return null
  const { attachments, attachmentErrors } = extractTeamsAttachments(
    payload,
    identity.activityId,
    identity.serviceUrl
  )
  const content = identity.text.trim()
  if (!content && attachments.length === 0 && attachmentErrors.length === 0) return null
  return {
    medium: 'teams',
    content,
    providerUserId: identity.userId,
    ...(identity.directoryUserId ? { providerDirectoryUserId: identity.directoryUserId } : {}),
    providerWorkspaceId: identity.tenantId,
    providerChannelId: identity.channelId,
    providerConversationId: identity.conversationId,
    providerThreadRootId: identity.threadRootId,
    providerReplyToMessageId: identity.replyToMessageId,
    providerSourceMessageId: teamsSourceMessageId(payload),
    providerChannelType: identity.conversationType ?? null,
    providerEventId: teamsProviderEventId(identity),
    providerMessageTs: identity.activityId,
    serviceUrl: identity.serviceUrl,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(attachmentErrors.length > 0 ? { attachmentErrors } : {}),
  }
}

export function normalizeTeamsFileConsent(payload: unknown): ReaderTeamsFileConsentCommand | null {
  const body = asRecord(payload)
  if (asString(body.type) !== 'invoke' || asString(body.name) !== 'fileConsent/invoke') {
    return null
  }
  const identity = teamsMessageIdentity(payload)
  if (!identity) return null
  const value = asRecord(body.value)
  const action = asString(value.action).toLowerCase()
  if (action !== 'accept' && action !== 'decline') return null
  const context = asRecord(value.context)
  const workflowRunId = asString(context.workflowRunId)
  const artifactName = asString(context.artifactName)
  if (
    !GUID_RE.test(workflowRunId) ||
    !artifactName ||
    artifactName.length > 255 ||
    artifactName.includes('/') ||
    artifactName.includes('\\')
  ) {
    return null
  }

  const uploadInfoRecord = asRecord(value.uploadInfo)
  const contentUrl = asString(uploadInfoRecord.contentUrl)
  const uploadUrl = asString(uploadInfoRecord.uploadUrl)
  const uniqueId = asString(uploadInfoRecord.uniqueId)
  if (action === 'accept' && (!contentUrl || !uploadUrl || !uniqueId)) return null

  return {
    action,
    workflowRunId,
    artifactName,
    providerUserId: identity.userId,
    ...(identity.directoryUserId ? { providerDirectoryUserId: identity.directoryUserId } : {}),
    providerWorkspaceId: identity.tenantId,
    providerChannelId: identity.channelId,
    providerConversationId: identity.conversationId,
    providerReplyToMessageId: identity.replyToMessageId,
    providerChannelType: identity.conversationType ?? null,
    providerEventId: teamsProviderEventId(identity),
    providerMessageId: identity.activityId,
    serviceUrl: identity.serviceUrl,
    ...(action === 'accept'
      ? {
          uploadInfo: {
            contentUrl,
            uploadUrl,
            uniqueId,
            ...(asString(uploadInfoRecord.name) ? { name: asString(uploadInfoRecord.name) } : {}),
            ...(asString(uploadInfoRecord.fileType)
              ? { fileType: asString(uploadInfoRecord.fileType) }
              : {}),
          },
        }
      : {}),
  }
}

export function normalizeProviderEnrollment(
  medium: string,
  payload: unknown
): ReaderEnrollmentCommand | null {
  switch (medium.toLowerCase()) {
    case 'telegram':
      return normalizeTelegramEnrollment(payload)
    case 'slack':
      throw new Error('Slack payloads are normalized by the event and action functions')
    case 'teams':
      return normalizeTeamsEnrollment(payload)
    default:
      return null
  }
}

export function normalizeProviderDecision(
  medium: string,
  payload: unknown
): ReaderDecisionCommand | null {
  switch (medium.toLowerCase()) {
    case 'telegram':
      return normalizeTelegramDecision(payload)
    case 'slack':
      return normalizeSlackDecision(payload)
    case 'teams':
      return normalizeTeamsDecision(payload)
    default:
      return null
  }
}

export function normalizeProviderMessage(
  medium: string,
  payload: unknown
): ReaderMessageCommand | null {
  switch (medium.toLowerCase()) {
    case 'slack':
      throw new Error('Slack payloads are normalized by the event and action functions')
    case 'teams':
      return normalizeTeamsMessage(payload)
    default:
      return null
  }
}

export function normalizeProviderUrlVerification(medium: string, payload: unknown): string | null {
  switch (medium.toLowerCase()) {
    case 'slack':
      return normalizeSlackUrlVerification(payload)
    default:
      return null
  }
}
