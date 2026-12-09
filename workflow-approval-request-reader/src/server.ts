import { timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import {
  type ChannelReaderHandoffResult,
  type SlackTargetHandoffContext,
  type TeamsTargetHandoffContext,
  handoffSlackEnrollmentToChannelReader,
  handoffSlackMessageToChannelReader,
  handoffTeamsEnrollmentToChannelReader,
  handoffTeamsFileConsentToChannelReader,
  handoffTeamsMessageToChannelReader,
} from './channelReaderClient.js'
import {
  config,
  SLACK_ACK_BUDGET_MS,
  SLACK_HANDOFF_RESERVE_MS,
  SLACK_LAST_RETRY_NUM,
} from './config.js'
import {
  type SlackBotIdentityRequest,
  type SlackTargetMessageResult,
  type TeamsTargetMessageResult,
  resolveTeamsTarget,
  sendSlackTargetMessage,
  sendTeamsTargetMessage,
  updateSlackTargetMessage,
  updateTeamsTargetMessage,
  verifySlackTargetSignature,
} from './controlApiClient.js'
import { planDecisionFeedback } from './decisionFeedback.js'
import {
  type ReaderEnrollmentCommand,
  type ReaderMessageCommand,
  normalizeProviderDecision,
  normalizeProviderEnrollment,
  normalizeProviderMessage,
  normalizeProviderUrlVerification,
  normalizeSlackActionEnrollment,
  normalizeSlackActionMessage,
  normalizeSlackEventEnrollment,
  normalizeSlackEventMessage,
  normalizeTeamsFileConsent,
  slackEventReadsBotUserId,
} from './decisionHandler.js'
import { readerLogger } from './logger.js'
import {
  type McpHostDecisionResult,
  submitMcpHostDecision,
  submitMcpHostEnrollment,
} from './mcpHostClient.js'
import { mentionsOwnBot, startsWithOwnMention, withoutOwnMentions } from './slackMention.js'
import { verifyTeamsAuthorization } from './teamsAuth.js'
import { isToolApprovalActionValue } from './toolApprovalAction.js'

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024
const PROVIDER_EVENT_DEDUPE_TTL_MS = 10 * 60 * 1000
const ATTACHMENTS_UPGRADING_NOTICE =
  'File attachments are temporarily unavailable while the assistant service is upgrading. Please resend your message in a moment.'
const log = readerLogger.child({ module: 'server' })
type RequestStage =
  | 'route'
  | 'body'
  | 'provider_auth'
  | 'parse'
  | 'normalize'
  | 'mcp_host'
  | 'background_message'
const rateLimitBuckets = new Map<string, { windowStartedAt: number; count: number }>()
// In-memory dedupe is a best-effort retry guard only. A rolling restart can
// allow a Slack retry through again; downstream approval handling must remain
// idempotent and authorization-backed.
// A Teams entry is its expiry time. A Slack entry also keeps the envelope `event_id` of
// the delivery that wrote it, so a Slack retry of that delivery can be recognised.
type SlackDedupeEntry = { expiresAt: number; slackEventId: string | null }
const processedProviderEvents = new Map<string, number | SlackDedupeEntry>()
const TEAMS_WORKFLOW_APPROVAL_ACTION_RE =
  /^(?:approve|deny|approved|denied|reject|rejected):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?::sandbox-recipes\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)?(?::[0-9a-f]{16})?$/i
const TEAMS_COMPACT_WORKFLOW_APPROVAL_ACTION_RE =
  /^(?:a|d):[A-Za-z0-9_-]{22}:(?:~[0-9a-f]{16}|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::[0-9a-f]{16})?$/i

type SlackTargetContext = SlackTargetHandoffContext
type TeamsTargetContext = TeamsTargetHandoffContext & {
  appId: string
  appName?: string
}
type SlackDecisionFeedbackContext = {
  targetId: string
  channelId: string
  messageTs: string
  threadTs?: string | null
  /** The target's `slackSettings.replyInThreads`, as verified by control-api. */
  replyInThreads: boolean
}
type TeamsDecisionFeedbackContext = {
  targetId: string
  /** The provider channel id; control-api reads the group's settings with it. */
  conversationId: string
  /** The invoke payload's `conversation.id` (a channel thread carries its root). */
  threadConversationId: string
  /** The approval card's activity id. */
  messageId: string
  serviceUrl: string
}

type ProviderAuthResult =
  | {
      ok: true
      slackTarget: SlackTargetContext
      /**
       * The target bot's Slack user id: a string when the request asked control-api
       * for it (a payload with message identity), null otherwise. The Slack handler
       * branches on it.
       */
      slackBotUserId: string | null
      teamsTarget?: undefined
    }
  | { ok: true; slackTarget?: undefined; teamsTarget?: TeamsTargetContext }
  | { ok: false; status: number; error: string }

/** A Slack body parsed once, before the signature check; a parse error is kept for later. */
type SlackPayloadParse = { ok: true; payload: unknown } | { ok: false; error: unknown }

class RequestBodyError extends Error {
  constructor(
    readonly statusCode: number,
    readonly publicError: string
  ) {
    super(publicError)
    this.name = 'RequestBodyError'
  }
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    totalBytes += buffer.byteLength
    if (totalBytes > MAX_WEBHOOK_BODY_BYTES) {
      throw new RequestBodyError(413, 'payload_too_large')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function parseJson(body: Buffer): unknown {
  const text = body.toString('utf8')
  return text ? JSON.parse(text) : {}
}

function parseProviderPayload(medium: string, req: http.IncomingMessage, body: Buffer): unknown {
  if (
    medium === 'slack' &&
    String(req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')
  ) {
    const payload = new URLSearchParams(body.toString('utf8')).get('payload')
    if (!payload) throw new RequestBodyError(400, 'invalid_decision_payload')
    return JSON.parse(payload)
  }
  return parseJson(body)
}

/**
 * Parses a Slack body before the signature check, so the reader can tell control-api
 * whether it must read the bot's identity. The parse error is not answered here: the
 * handler rethrows it after a successful signature check, so a body that does not
 * parse still gets the signature check's answer first.
 */
function parseSlackPayloadBeforeAuth(req: http.IncomingMessage, body: Buffer): SlackPayloadParse {
  try {
    return { ok: true, payload: parseProviderPayload('slack', req, body) }
  } catch (error) {
    return { ok: false, error }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}

/**
 * Consumes one request from the bucket of `key` and answers whether the request is within
 * the budget. The caller builds the key from an authenticated provider result only, so no
 * bucket is written for a request that did not authenticate. Expired buckets are deleted
 * first, in the same synchronous step: the map holds one entry per key consumed within the
 * last window.
 */
function rateLimitAllowed(cfg: typeof config, key: string): boolean {
  const now = Date.now()
  pruneExpiredRateLimitBuckets(cfg, now)
  const bucket = rateLimitBuckets.get(key)
  if (!bucket) {
    rateLimitBuckets.set(key, { windowStartedAt: now, count: 1 })
    return true
  }
  bucket.count += 1
  return bucket.count <= cfg.rateLimitMaxRequests
}

/** Deletes every bucket whose window has ended. */
function pruneExpiredRateLimitBuckets(cfg: typeof config, now: number): void {
  for (const [key, bucket] of rateLimitBuckets) {
    if (now - bucket.windowStartedAt >= cfg.rateLimitWindowMs) rateLimitBuckets.delete(key)
  }
}

function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a)
  const bBuf = Buffer.from(b)
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf)
}

function slackWorkspaceFromPayload(payload: unknown): string | null {
  const body = asRecord(payload)
  const event = asRecord(body.event)
  const team = asRecord(body.team)
  return asString(body.team_id) || asString(event.team) || asString(team.id) || null
}

function teamsChannelData(payload: unknown): Record<string, unknown> {
  return asRecord(asRecord(payload).channelData)
}

function teamsWorkspaceFromPayload(payload: unknown): string | null {
  const body = asRecord(payload)
  const conversation = asRecord(body.conversation)
  const channelData = teamsChannelData(payload)
  const tenant = asRecord(channelData.tenant)
  return asString(tenant.id) || asString(conversation.tenantId) || null
}

function teamsConversationType(payload: unknown): string | null {
  return asString(asRecord(asRecord(payload).conversation).conversationType) || null
}

function teamsActivityId(payload: unknown): string | null {
  return asString(asRecord(payload).id) || null
}

function teamsConversationMessageId(payload: unknown): string | null {
  const conversationId = asString(asRecord(asRecord(payload).conversation).id)
  const match = conversationId.match(/[;?&]messageid=([^;?&]+)/i)
  if (!match?.[1]) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

function teamsReplyToMessageId(payload: unknown): string | null {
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

function teamsMessageHasMention(payload: unknown): boolean {
  const body = asRecord(payload)
  if (/<at>.*?<\/at>/i.test(asString(body.text))) return true
  const entities = Array.isArray(body.entities) ? body.entities : []
  return entities.some(entity => asString(asRecord(entity).type).toLowerCase() === 'mention')
}

function teamsActionValue(payload: unknown): string {
  const body = asRecord(payload)
  const value = asRecord(body.value)
  const direct = asString(value.action) || asString(value.value)
  if (direct) return direct
  const teams = asRecord(value.msteams)
  const nestedValue = asRecord(teams.value)
  return asString(nestedValue.action) || asString(teams.text) || asString(body.text)
}

/**
 * A run-id download click (`workflow_result_run:<uuid>`). Teams sends it as a
 * `messageBack` activity without a mention, so it passes a mention-only channel's filter.
 */
function teamsIsWorkflowResultAction(payload: unknown): boolean {
  return /^workflow_result_run:[0-9a-f-]{36}$/i.test(teamsActionValue(payload))
}

export function teamsIsToolApprovalAction(payload: unknown): boolean {
  return isToolApprovalActionValue(teamsActionValue(payload))
}

function teamsIsWorkflowApprovalAction(payload: unknown): boolean {
  const value = teamsActionValue(payload)
  return (
    TEAMS_WORKFLOW_APPROVAL_ACTION_RE.test(value) ||
    TEAMS_COMPACT_WORKFLOW_APPROVAL_ACTION_RE.test(value)
  )
}

function teamsCanUseMessage(target: TeamsTargetContext, payload: unknown): boolean {
  const type = asString(asRecord(payload).type)
  if (type === 'invoke') return true
  if (!target.replyOnlyWhenMentioned) return true
  return teamsConversationType(payload) === 'personal' || teamsMessageHasMention(payload)
}

function isSlackEventCallback(payload: unknown): boolean {
  return asString(asRecord(payload).type) === 'event_callback'
}

function isSlackBlockActions(payload: unknown): boolean {
  return asString(asRecord(payload).type) === 'block_actions'
}

function slackEventType(payload: unknown): string {
  return asString(asRecord(asRecord(payload).event).type)
}

function slackEventText(payload: unknown): string {
  return asString(asRecord(asRecord(payload).event).text)
}

/**
 * True when the event text starts with the target's own mention (`<@ID>` or
 * `<@ID|label>`), then whitespace or the end.
 */
function slackEventStartsWithMention(payload: unknown, botUserId: string): boolean {
  return startsWithOwnMention(slackEventText(payload), botUserId)
}

const SLACK_APPROVAL_COMMAND_WITH_TARGET_RE =
  /^[\\/](?:approve|deny)\s+([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)$/i
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The text a command is read from: the event text with every mention of the
 * target's own bot (`<@ID>` or `<@ID|label>`) removed, whitespace runs collapsed
 * and the ends trimmed. A mention of another id stays, so it never turns into a
 * command here.
 */
function slackCommandText(payload: unknown, botUserId: string): string {
  return withoutOwnMentions(slackEventText(payload), botUserId).replace(/\s+/g, ' ').trim()
}

/**
 * True when the event text contains the target's own mention (`<@ID>` or
 * `<@ID|label>`), in any position.
 */
function slackEventMentionsTargetBot(payload: unknown, botUserId: string): boolean {
  return mentionsOwnBot(slackEventText(payload), botUserId)
}

/**
 * The text approval commands channel-reader acts on, read from the command text:
 * the six fixed commands, and `/approve <workflow>` or `/deny <workflow>` (with
 * `\` in place of `/`) where the workflow name is neither `always` nor a UUID.
 */
export function slackEventIsInlineApprovalCommand(payload: unknown, botUserId: string): boolean {
  const text = slackCommandText(payload, botUserId).toLowerCase()
  if (
    text === '/approve' ||
    text === '/approve always' ||
    text === '/deny' ||
    text === '\\approve' ||
    text === '\\approve always' ||
    text === '\\deny'
  ) {
    return true
  }
  const target = SLACK_APPROVAL_COMMAND_WITH_TARGET_RE.exec(text)?.[1]
  return !!target && target !== 'always' && !UUID_RE.test(target)
}

function slackCanUseEvent(
  target: SlackTargetContext,
  botUserId: string,
  payload: unknown,
  channelId?: string | null
): boolean {
  if (!channelId) return false
  const eventType = slackEventType(payload)
  // A text approval command is always handed off, whatever the flag and the
  // conversation: channel-reader acts on a mentioned one, and on a bare one in a
  // 1:1 DM; it answers a bare one elsewhere with a notice, so no command is
  // dropped without a reply.
  if (
    (eventType === 'message' || eventType === 'app_mention') &&
    slackEventIsInlineApprovalCommand(payload, botUserId)
  ) {
    return true
  }
  if (!target.replyOnlyWhenMentioned) return eventType === 'message'
  if (channelId.startsWith('D')) return eventType === 'message' || eventType === 'app_mention'
  // Outside a DM a mention-only target acts on its own mention only: an `app_mention`
  // whose text mentions another app is not addressed to this one.
  if (eventType === 'app_mention') return slackEventMentionsTargetBot(payload, botUserId)
  return eventType === 'message' && slackEventStartsWithMention(payload, botUserId)
}

function slackMessageShouldStripAcceptedMention(
  target: SlackTargetContext,
  botUserId: string,
  payload: unknown,
  channelId?: string | null
): boolean {
  return (
    target.replyOnlyWhenMentioned &&
    !!channelId &&
    !channelId.startsWith('D') &&
    slackEventType(payload) === 'message' &&
    !slackEventIsInlineApprovalCommand(payload, botUserId) &&
    slackEventStartsWithMention(payload, botUserId)
  )
}

function slackCanUseEnrollmentEvent(
  target: SlackTargetContext,
  botUserId: string,
  payload: unknown,
  channelId?: string | null
): boolean {
  if (slackCanUseEvent(target, botUserId, payload, channelId)) return true
  const eventType = slackEventType(payload)
  return (
    eventType === 'app_mention' ||
    (eventType === 'message' && slackEventStartsWithMention(payload, botUserId))
  )
}

/**
 * Marks one provider event as seen by one channel. The key is the channel that
 * control-api resolved for the delivery's target, not the target id in the URL: two URL
 * spellings of one channel count as one, so an event delivered to both is handed off
 * once. The key still carries the channel because one message in a shared conversation
 * reaches every bot in it with the same event id: a delivery to one channel must never
 * suppress the delivery to another.
 */
function markProviderEventSeen(communicationChannelRef: string, providerEventId: string): boolean {
  const now = Date.now()
  pruneExpiredProviderEvents(now)
  const key = providerEventKey(communicationChannelRef, providerEventId)
  const entry = processedProviderEvents.get(key)
  if (entry !== undefined && dedupeEntryExpiresAt(entry) > now) return false
  processedProviderEvents.set(key, now + PROVIDER_EVENT_DEDUPE_TTL_MS)
  return true
}

function providerEventKey(communicationChannelRef: string, providerEventId: string): string {
  return `${communicationChannelRef}\n${providerEventId}`
}

function dedupeEntryExpiresAt(entry: number | SlackDedupeEntry): number {
  return typeof entry === 'number' ? entry : entry.expiresAt
}

/** Deletes every expired entry, Teams and Slack alike. */
function pruneExpiredProviderEvents(now: number): void {
  for (const [key, entry] of processedProviderEvents) {
    if (dedupeEntryExpiresAt(entry) <= now) processedProviderEvents.delete(key)
  }
}

/** The envelope `event_id` of a Slack Events API delivery; null for an interactive payload. */
function slackEnvelopeEventId(payload: unknown): string | null {
  return asString(asRecord(payload).event_id) || null
}

type SlackDeliverySite = 'message' | 'enrollment' | 'click'

/**
 * Decides, without writing, what one Slack delivery does with its channel's dedupe entry
 * (keyed as in `markProviderEventSeen`):
 * - no live entry: the delivery owns the key (`own`) and writes its entry before its
 *   handoff (`claimSlackDelivery`);
 * - at the message site, a Slack retry (retry number 1 or more) of the very envelope that
 *   wrote the live entry is handed off again (`forward`) without touching the entry:
 *   channel-reader holds the in-flight mark and decides;
 * - any other delivery that meets a live entry is ignored: a twin envelope (another
 *   `event_id`), a delivery with no `event_id`, a first delivery again, and every
 *   enrollment or click. An enrollment event with a provider event id also has a
 *   channel-reader mark, keyed by the receiving channel and that id and written when
 *   the confirm starts. Until channel-reader's TTL sweep removes it (ten minutes) or
 *   channel-reader restarts, a second hand-off of that event starts no second
 *   confirm; the reader still does not forward its retries.
 */
function decideSlackDelivery(
  key: string,
  site: SlackDeliverySite,
  slackEventId: string | null,
  slackRetryNum: number
): 'own' | 'forward' | 'ignore' {
  pruneExpiredProviderEvents(Date.now())
  const entry = processedProviderEvents.get(key)
  if (entry === undefined) return 'own'
  if (
    site === 'message' &&
    slackRetryNum >= 1 &&
    slackEventId !== null &&
    typeof entry !== 'number' &&
    entry.slackEventId === slackEventId
  ) {
    return 'forward'
  }
  return 'ignore'
}

/** Writes the entry of a delivery that owns its key. */
function claimSlackDelivery(key: string, slackEventId: string | null): void {
  processedProviderEvents.set(key, {
    expiresAt: Date.now() + PROVIDER_EVENT_DEDUPE_TTL_MS,
    slackEventId,
  })
}

async function logSlackDecisionFeedbackFailure(
  result: SlackTargetMessageResult,
  params: { approvalRequestId?: string; providerEventId: string; action: string }
): Promise<void> {
  if (result.ok) return
  log.warn('slack decision feedback failed', {
    approvalRequestId: params.approvalRequestId,
    providerEventId: params.providerEventId,
    action: params.action,
    status: result.status,
    error: result.error,
  })
}

type ProviderDecisionCommand = NonNullable<ReturnType<typeof normalizeProviderDecision>>

function logDecisionSubmissionCrash(command: ProviderDecisionCommand, err: unknown): void {
  log.error('provider decision submission crashed after acknowledgement', {
    medium: command.medium,
    approvalRequestId: command.approvalRequestId,
    providerEventId: command.providerEventId,
    error: err instanceof Error ? err.name : 'unknown_error',
  })
}

/**
 * Where a Slack decision notice goes: under the approval message (its own
 * thread when it is a reply) only when the channel replies in threads;
 * otherwise at the top level of the channel.
 */
function slackNoticeThreadTs(feedback: SlackDecisionFeedbackContext): string | undefined {
  return feedback.replyInThreads ? feedback.threadTs || feedback.messageTs : undefined
}

async function sendSlackDecisionNotice(
  cfg: typeof config,
  command: ProviderDecisionCommand,
  feedback: SlackDecisionFeedbackContext,
  text: string,
  action: string
): Promise<void> {
  const sendResult = await sendSlackTargetMessage(cfg, {
    targetId: feedback.targetId,
    channelId: feedback.channelId,
    text: `<@${command.providerUserId}> ${text}`,
    threadTs: slackNoticeThreadTs(feedback),
  })
  await logSlackDecisionFeedbackFailure(sendResult, {
    approvalRequestId: command.approvalRequestId,
    providerEventId: command.providerEventId,
    action,
  })
}

/**
 * Posts a Teams decision notice as a new plain-text message. control-api
 * places it from the channel's reply-in-threads setting; the reader passes
 * the card's ids only.
 */
async function sendTeamsDecisionNotice(
  cfg: typeof config,
  command: ProviderDecisionCommand,
  feedback: TeamsDecisionFeedbackContext,
  text: string,
  action: string
): Promise<void> {
  const sendResult = await sendTeamsTargetMessage(cfg, {
    targetId: feedback.targetId,
    conversationId: feedback.conversationId,
    threadConversationId: feedback.threadConversationId,
    replyToId: feedback.messageId,
    serviceUrl: feedback.serviceUrl,
    text,
  })
  await logTeamsDecisionFeedbackFailure(sendResult, {
    approvalRequestId: command.approvalRequestId,
    providerEventId: command.providerEventId,
    action,
  })
}

function feedbackDecision(command: ProviderDecisionCommand): 'approve' | 'deny' {
  return command.decision === 'deny' ? 'deny' : 'approve'
}

function logDecisionSubmissionFailure(
  command: ProviderDecisionCommand,
  result: McpHostDecisionResult
): void {
  log.warn('provider decision submission failed after acknowledgement', {
    medium: command.medium,
    approvalRequestId: command.approvalRequestId,
    providerEventId: command.providerEventId,
    status: result.status,
    error: result.error,
  })
}

function submitSlackDecisionInBackground(
  cfg: typeof config,
  command: ProviderDecisionCommand,
  feedback: SlackDecisionFeedbackContext | null
): void {
  void submitMcpHostDecision(cfg, command)
    .then(result => handleSlackDecisionResult(cfg, command, feedback, result))
    .catch(err => logDecisionSubmissionCrash(command, err))
}

async function handleSlackDecisionResult(
  cfg: typeof config,
  command: ProviderDecisionCommand,
  feedback: SlackDecisionFeedbackContext | null,
  result: McpHostDecisionResult
): Promise<void> {
  if (!result.ok) logDecisionSubmissionFailure(command, result)
  if (!feedback) return

  const plan = planDecisionFeedback({
    medium: 'slack',
    decision: feedbackDecision(command),
    result,
  })
  if (plan.shared) {
    const updateResult = await updateSlackTargetMessage(cfg, {
      targetId: feedback.targetId,
      channelId: feedback.channelId,
      messageTs: feedback.messageTs,
      text: plan.shared.text,
      blocks: [],
    })
    await logSlackDecisionFeedbackFailure(updateResult, {
      approvalRequestId: command.approvalRequestId,
      providerEventId: command.providerEventId,
      action: plan.shared.action,
    })
    return
  }
  await sendSlackDecisionNotice(cfg, command, feedback, plan.notice.text, plan.notice.action)
}

function submitTeamsDecisionInBackground(
  cfg: typeof config,
  command: ProviderDecisionCommand,
  feedback: TeamsDecisionFeedbackContext | null
): void {
  void submitMcpHostDecision(cfg, command)
    .then(result => handleTeamsDecisionResult(cfg, command, feedback, result))
    .catch(err => logDecisionSubmissionCrash(command, err))
}

async function handleTeamsDecisionResult(
  cfg: typeof config,
  command: ProviderDecisionCommand,
  feedback: TeamsDecisionFeedbackContext | null,
  result: McpHostDecisionResult
): Promise<void> {
  if (!result.ok) logDecisionSubmissionFailure(command, result)
  if (!feedback) return

  const plan = planDecisionFeedback({
    medium: 'teams',
    decision: feedbackDecision(command),
    result,
  })
  if (plan.shared) {
    // Replacing the card removes its buttons: only on a recorded decision or
    // an approval that is no longer pending.
    const updateResult = await updateTeamsTargetMessage(cfg, {
      targetId: feedback.targetId,
      conversationId: feedback.conversationId,
      messageId: feedback.messageId,
      serviceUrl: feedback.serviceUrl,
      text: plan.shared.text,
    })
    await logTeamsDecisionFeedbackFailure(updateResult, {
      approvalRequestId: command.approvalRequestId,
      providerEventId: command.providerEventId,
      action: plan.shared.action,
    })
    return
  }
  await sendTeamsDecisionNotice(cfg, command, feedback, plan.notice.text, plan.notice.action)
}

/**
 * The Slack retry number of a request: 0 without `x-slack-retry-num`, the header's number
 * when it is digits only and a safe integer, and null for any other value (a sign,
 * letters, or a repeated header, which Node joins with `, `). Slack sends 1 to 3.
 */
function parseSlackRetryNum(req: http.IncomingMessage): number | null {
  const header = req.headers['x-slack-retry-num']
  if (header === undefined) return 0
  if (typeof header !== 'string' || !/^[0-9]+$/.test(header)) return null
  const retryNum = Number(header)
  return Number.isSafeInteger(retryNum) ? retryNum : null
}

async function providerAuthorized(
  cfg: typeof config,
  medium: string,
  targetId: string | null,
  req: http.IncomingMessage,
  rawBody: Buffer,
  slackBotIdentity: SlackBotIdentityRequest,
  slackDeadline: number
): Promise<ProviderAuthResult> {
  if (medium === 'telegram') {
    if (!cfg.telegramWebhookSecret) {
      return { ok: false, status: 401, error: 'invalid_provider_signature' }
    }
    const ok = safeEqual(
      String(req.headers['x-telegram-bot-api-secret-token'] || ''),
      cfg.telegramWebhookSecret
    )
    return ok ? { ok: true } : { ok: false, status: 401, error: 'invalid_provider_signature' }
  }
  if (medium === 'slack') {
    const timestamp = String(req.headers['x-slack-request-timestamp'] || '')
    const signature = String(req.headers['x-slack-signature'] || '')
    if (!targetId) {
      return { ok: false, status: 400, error: 'slack_target_required' }
    }
    // Verification may use the pre-ack budget minus the share kept for the handoff.
    const waitMs = slackDeadline - Date.now() - SLACK_HANDOFF_RESERVE_MS
    const request = { targetId, timestamp, signature, rawBody, waitMs }
    const result =
      slackBotIdentity === 'required'
        ? await verifySlackTargetSignature(cfg, { ...request, botIdentity: 'required' })
        : await verifySlackTargetSignature(cfg, { ...request, botIdentity: 'not_required' })
    if (!result.ok) {
      return {
        ok: false,
        status: result.status ?? 401,
        error: result.error || 'invalid_provider_signature',
      }
    }
    return {
      ok: true,
      slackTarget: {
        targetId,
        hostRef: result.hostRef,
        communicationChannelRef: result.communicationChannelRef,
        providerWorkspaceId: result.providerWorkspaceId,
        replyInThreads: result.replyInThreads === true,
        replyOnlyWhenMentioned: result.replyOnlyWhenMentioned === true,
      },
      slackBotUserId: result.botUserId,
    }
  }
  if (medium === 'teams') {
    if (!targetId) {
      return { ok: false, status: 400, error: 'teams_target_required' }
    }
    const target = await resolveTeamsTarget(cfg, { targetId })
    if (!target.ok) {
      return {
        ok: false,
        status: target.status ?? 401,
        error: target.error || 'teams_target_resolve_failed',
      }
    }
    if (!target.appId) {
      return { ok: false, status: 409, error: 'teams_app_id_missing' }
    }
    const authHeader = String(req.headers.authorization || '')
    let serviceUrl: string | null = null
    try {
      serviceUrl = asString(asRecord(parseProviderPayload(medium, req, rawBody)).serviceUrl) || null
    } catch {
      serviceUrl = null
    }
    const verified = await verifyTeamsAuthorization({
      authorizationHeader: authHeader,
      appId: target.appId,
      serviceUrl,
      timeoutMs: cfg.controlApiTimeoutMs,
    })
    if (!verified.ok) {
      return { ok: false, status: 401, error: verified.error }
    }
    return {
      ok: true,
      teamsTarget: {
        targetId,
        hostRef: target.hostRef,
        communicationChannelRef: target.communicationChannelRef,
        providerWorkspaceId: target.providerWorkspaceId,
        replyOnlyWhenMentioned: target.replyOnlyWhenMentioned === true,
        appId: target.appId,
        appName: target.appName,
      },
    }
  }
  return { ok: false, status: 401, error: 'invalid_provider_signature' }
}

function slackEventMessageTs(payload: unknown): string | null {
  const body = asRecord(payload)
  const event = asRecord(body.event)
  const message = asRecord(body.message)
  const container = asRecord(body.container)
  return asString(event.ts) || asString(message.ts) || asString(container.message_ts) || null
}

function slackEventThreadTs(payload: unknown): string | null {
  const event = asRecord(asRecord(payload).event)
  const message = asRecord(asRecord(payload).message)
  return asString(event.thread_ts) || asString(message.thread_ts) || null
}

function slackDecisionFeedbackContext(
  targetId: string | null,
  payload: unknown,
  command: ReturnType<typeof normalizeProviderDecision>,
  replyInThreads: boolean
): SlackDecisionFeedbackContext | null {
  const messageTs = slackEventMessageTs(payload)
  if (!targetId || !command?.providerChannelId || !messageTs) return null
  return {
    targetId,
    channelId: command.providerChannelId,
    messageTs,
    threadTs: slackEventThreadTs(payload),
    replyInThreads,
  }
}

async function logTeamsDecisionFeedbackFailure(
  result: TeamsTargetMessageResult,
  params: { approvalRequestId?: string; providerEventId: string; action: string }
): Promise<void> {
  if (result.ok) return
  log.warn('teams decision feedback failed', {
    approvalRequestId: params.approvalRequestId,
    providerEventId: params.providerEventId,
    action: params.action,
    status: result.status,
    error: result.error,
  })
}

function teamsDecisionFeedbackContext(
  targetId: string | null,
  payload: unknown,
  command: ReturnType<typeof normalizeProviderDecision>
): TeamsDecisionFeedbackContext | null {
  const serviceUrl = asString(asRecord(payload).serviceUrl)
  const messageId = teamsReplyToMessageId(payload)
  if (!targetId || !command?.providerChannelId || !messageId || !serviceUrl) return null
  return {
    targetId,
    conversationId: command.providerChannelId,
    threadConversationId: asString(asRecord(asRecord(payload).conversation).id),
    messageId,
    serviceUrl,
  }
}

export function createServer(cfg = config): http.Server {
  return http.createServer(async (req, res) => {
    // A Slack request is answered within SLACK_ACK_BUDGET_MS of its arrival, before
    // Slack's own 3-second acknowledgement limit. Other media do not read it.
    const slackDeadline = Date.now() + SLACK_ACK_BUDGET_MS
    let stage: RequestStage = 'route'
    let medium = ''
    try {
      if (req.method === 'GET' && req.url === '/health') {
        writeJson(res, 200, { ok: true })
        return
      }

      const parsedUrl = new URL(req.url || '/', 'http://workflow-approval-request-reader.local')
      const segments = parsedUrl.pathname.split('/').filter(Boolean)
      if (req.method !== 'POST' || segments[0] !== 'webhooks' || !segments[1]) {
        writeJson(res, 404, { error: 'not_found' })
        return
      }

      medium = segments[1].toLowerCase()
      const targetId = segments[2] ? decodeURIComponent(segments[2]) : null
      if (!cfg.enabledMedia.has(medium)) {
        writeJson(res, 404, { error: 'medium_disabled' })
        return
      }
      stage = 'body'
      const rawBody = await readBody(req)
      stage = 'provider_auth'
      // The reader alone decides whether control-api reads the Slack bot's identity:
      // only a payload with message identity is matched against the bot's mentions.
      const slackParse = medium === 'slack' ? parseSlackPayloadBeforeAuth(req, rawBody) : null
      const needsBotIdentity =
        slackParse !== null && slackParse.ok && slackEventReadsBotUserId(slackParse.payload)
      const auth = await providerAuthorized(
        cfg,
        medium,
        targetId,
        req,
        rawBody,
        needsBotIdentity ? 'required' : 'not_required',
        slackDeadline
      )
      if (!auth.ok) {
        writeJson(res, auth.status, { error: auth.error })
        return
      }
      // No request consumes a rate-limit bucket before it authenticates. A Teams or
      // Telegram request consumes once, here, whatever the reader then does with it. Its
      // key is the Teams target that resolved and authenticated, or the medium for
      // Telegram, whose single webhook secret names no target.
      if (medium === 'teams' || medium === 'telegram') {
        let rateLimitKey: string
        if (medium === 'teams' && auth.teamsTarget) {
          rateLimitKey = `teams:${auth.teamsTarget.targetId}`
        } else if (medium === 'telegram') {
          rateLimitKey = 'telegram'
        } else {
          throw new Error('rate_limit_key_without_authenticated_target')
        }
        if (!rateLimitAllowed(cfg, rateLimitKey)) {
          writeJson(res, 429, { error: 'rate_limited' })
          return
        }
      }
      // A Slack request consumes its target's bucket after authentication, once, and only
      // where the reader acts on it: right before a handoff or a decision submission,
      // after the dedupe decision and before its entry is written, so a refused request
      // writes no entry. Answers 429 when the bucket is spent.
      const slackRateLimited = (): boolean => {
        if (!auth.slackTarget) throw new Error('slack_rate_limit_without_authenticated_target')
        if (rateLimitAllowed(cfg, `slack:${auth.slackTarget.targetId}`)) return false
        writeJson(res, 429, { error: 'rate_limited' })
        return true
      }
      // Read once for every Slack request, before any dedupe mark, limiter or handoff.
      let slackRetryNum = 0
      if (medium === 'slack') {
        const parsedRetryNum = parseSlackRetryNum(req)
        if (parsedRetryNum === null) {
          // The header value is not logged: it is outside Slack's signature.
          log.warn('slack_retry_num_invalid', { targetId })
          writeJson(res, 400, { error: 'invalid_slack_retry_num' })
          return
        }
        slackRetryNum = parsedRetryNum
      }
      stage = 'parse'
      if (slackParse !== null && !slackParse.ok) throw slackParse.error
      const payload =
        slackParse !== null ? slackParse.payload : parseProviderPayload(medium, req, rawBody)
      const challenge = normalizeProviderUrlVerification(medium, payload)
      if (challenge) {
        writeJson(res, 200, { challenge })
        return
      }
      if (medium === 'slack' && auth.slackTarget) {
        const workspaceId = slackWorkspaceFromPayload(payload)
        if (workspaceId && workspaceId !== auth.slackTarget.providerWorkspaceId) {
          writeJson(res, 403, { error: 'slack_workspace_mismatch' })
          return
        }
      }
      if (medium === 'teams' && auth.teamsTarget) {
        const workspaceId = teamsWorkspaceFromPayload(payload)
        if (workspaceId && workspaceId !== auth.teamsTarget.providerWorkspaceId) {
          writeJson(res, 403, { error: 'teams_tenant_mismatch' })
          return
        }
      }
      stage = 'normalize'
      if (medium === 'teams' && auth.teamsTarget) {
        const fileConsent = normalizeTeamsFileConsent(payload)
        if (fileConsent) {
          if (!markProviderEventSeen(auth.teamsTarget.communicationChannelRef, fileConsent.providerEventId)) {
            writeJson(res, 200, { ok: true, ignored: true })
            return
          }
          stage = 'background_message'
          void handoffTeamsFileConsentToChannelReader(cfg, auth.teamsTarget, fileConsent)
            .then(result => {
              if (!result.ok) {
                log.warn('teams file consent handoff failed', {
                  status: result.status,
                  error: result.error,
                  providerEventId: fileConsent.providerEventId,
                })
              }
            })
            .catch(err => {
              log.error('teams file consent handoff crashed', {
                error: err instanceof Error ? err.name : 'unknown_error',
              })
            })
          writeJson(res, 200, { ok: true })
          return
        }
      }
      if (medium === 'slack' && auth.slackTarget) {
        const slackTarget = auth.slackTarget
        // The reader answers Slack once the handoff has ended, in the same synchronous
        // step as the settle of the dedupe entry the delivery owns (`ownedKey`, null when
        // it wrote none). A retryable failure deletes that entry, so that a later delivery
        // of the event is handed off, and answers 503 so that Slack delivers it again;
        // at Slack's last retry (`retryNum` >= SLACK_LAST_RETRY_NUM) no delivery follows,
        // so it answers 200 and logs `slack_handoff_dropped` instead. `retryNum` is null
        // for a `block_actions` delivery, which Slack never retries, so a click is never
        // capped. Any other end answers 200 and keeps the entry. A definitive refusal is
        // never retried.
        const answerSlackHandoff = (
          result: ChannelReaderHandoffResult,
          ownedKey: string | null,
          retryNum: number | null,
          failureMessage: string,
          context: Record<string, unknown>
        ): void => {
          if (result.ok) {
            writeJson(res, 200, { ok: true })
            return
          }
          if (result.retryable) {
            if (ownedKey !== null) processedProviderEvents.delete(ownedKey)
            if (retryNum !== null && retryNum >= SLACK_LAST_RETRY_NUM) {
              // The field is `ownedEntry`: the logger redacts any key matching /key/i.
              log.error('slack_handoff_dropped', {
                status: result.status,
                error: result.error,
                ownedEntry: ownedKey !== null,
                ...context,
              })
              writeJson(res, 200, { ok: true })
              return
            }
            log.warn('slack_handoff_transient', {
              status: result.status,
              error: result.error,
              ...context,
            })
            writeJson(res, 503, { error: 'channel_reader_retry' })
            return
          }
          log.warn(failureMessage, { status: result.status, error: result.error, ...context })
          writeJson(res, 200, { ok: true })
        }
        // P-504: one duration record per Slack hand-off call. `waitMs` is read once and is
        // the wait the hand-off gets; `crashed` stays when `send` throws into the caller's
        // catch. Not in `postHandoff`, which Teams shares.
        const timedSlackHandoff = async (
          kind: 'message' | 'enrollment',
          send: (waitMs: number) => Promise<ChannelReaderHandoffResult>
        ): Promise<ChannelReaderHandoffResult> => {
          const startedAt = Date.now()
          const waitMs = slackDeadline - startedAt
          let outcome: 'ok' | 'retryable' | 'definitive' | 'crashed' = 'crashed'
          let failure: { status?: number; error: string } | null = null
          try {
            const result = await send(waitMs)
            if (result.ok) {
              outcome = 'ok'
            } else {
              outcome = result.retryable ? 'retryable' : 'definitive'
              failure =
                result.status === undefined
                  ? { error: result.error }
                  : { status: result.status, error: result.error }
            }
            return result
          } finally {
            log.info('slack_handoff_duration', {
              kind,
              targetId: slackTarget.targetId,
              hostRef: slackTarget.hostRef,
              outcome,
              durationMs: Date.now() - startedAt,
              waitMs,
              ...failure,
            })
          }
        }
        const handoffSlackEnrollment = async (
          enrollment: ReaderEnrollmentCommand,
          ownedKey: string | null,
          retryNum: number | null
        ): Promise<void> => {
          stage = 'background_message'
          let result: ChannelReaderHandoffResult
          try {
            result = await timedSlackHandoff('enrollment', waitMs =>
              handoffSlackEnrollmentToChannelReader(
                cfg,
                slackTarget,
                enrollment,
                slackEventMessageTs(payload),
                slackEventThreadTs(payload),
                waitMs
              )
            )
          } catch (err) {
            log.error('slack enrollment handoff crashed', {
              error: err instanceof Error ? err.name : 'unknown_error',
            })
            writeJson(res, 200, { ok: true })
            return
          }
          answerSlackHandoff(result, ownedKey, retryNum, 'slack enrollment handoff failed', {
            providerChannelId: enrollment.providerChannelId,
          })
        }
        // A channel-reader that predates attachment hand-offs refuses the kind with 400
        // `unsupported_handoff_kind`. Slack is already answered by then, so the notice is
        // sent in the background; both failure paths are logged and never reject.
        const sendSlackAttachmentsUpgradingNotice = async (
          message: ReaderMessageCommand
        ): Promise<void> => {
          try {
            const noticeResult = await sendSlackTargetMessage(cfg, {
              targetId: slackTarget.targetId,
              channelId: message.providerChannelId,
              text: `<@${message.providerUserId}> ${ATTACHMENTS_UPGRADING_NOTICE}`,
              threadTs: slackTarget.replyInThreads
                ? message.threadTs || message.providerMessageTs
                : undefined,
            })
            if (!noticeResult.ok) {
              log.warn('slack attachment upgrade notice failed', {
                providerEventId: message.providerEventId,
                status: noticeResult.status,
                error: noticeResult.error,
              })
            }
          } catch (err) {
            log.warn('slack attachment upgrade notice threw', {
              providerEventId: message.providerEventId,
              error: err instanceof Error ? err.name : 'unknown_error',
            })
          }
        }
        const handoffSlackMessage = async (
          message: ReaderMessageCommand,
          mentionedTargetBot: boolean,
          retryNum: number | null,
          ownedKey: string | null
        ): Promise<void> => {
          stage = 'background_message'
          let result: ChannelReaderHandoffResult
          try {
            result = await timedSlackHandoff('message', waitMs =>
              handoffSlackMessageToChannelReader(
                cfg,
                slackTarget,
                message,
                mentionedTargetBot,
                retryNum,
                waitMs
              )
            )
          } catch (err) {
            log.error('slack message handoff crashed', {
              error: err instanceof Error ? err.name : 'unknown_error',
            })
            writeJson(res, 200, { ok: true })
            return
          }
          answerSlackHandoff(result, ownedKey, retryNum, 'slack message handoff failed', {
            providerEventId: message.providerEventId,
          })
          if (!result.ok && result.status === 400 && result.error === 'unsupported_handoff_kind') {
            void sendSlackAttachmentsUpgradingNotice(message)
          }
        }

        // Branch 1: a message (a payload with message identity). control-api read the
        // bot's user id for it, and only this branch reads mentions.
        if (auth.slackBotUserId !== null) {
          const botUserId = auth.slackBotUserId
          const enrollment = normalizeSlackEventEnrollment(payload, { botUserId })
          if (enrollment) {
            if (
              !slackCanUseEnrollmentEvent(
                slackTarget,
                botUserId,
                payload,
                enrollment.providerChannelId
              )
            ) {
              writeJson(res, 200, { ok: true, ignored: true })
              return
            }
            let ownedKey: string | null = null
            if (enrollment.providerEventId) {
              const dedupeKey = providerEventKey(
                slackTarget.communicationChannelRef,
                enrollment.providerEventId
              )
              const slackEventId = slackEnvelopeEventId(payload)
              if (
                decideSlackDelivery(dedupeKey, 'enrollment', slackEventId, slackRetryNum) ===
                'ignore'
              ) {
                writeJson(res, 200, { ok: true, ignored: true })
                return
              }
              if (slackRateLimited()) return
              claimSlackDelivery(dedupeKey, slackEventId)
              ownedKey = dedupeKey
            } else if (slackRateLimited()) {
              return
            }
            await handoffSlackEnrollment(enrollment, ownedKey, slackRetryNum)
            return
          }
          const message = normalizeSlackEventMessage(payload, { botUserId })
          if (message) {
            if (!slackCanUseEvent(slackTarget, botUserId, payload, message.providerChannelId)) {
              writeJson(res, 200, { ok: true, ignored: true })
              return
            }
            const handoffMessage = slackEventIsInlineApprovalCommand(payload, botUserId)
              ? { ...message, content: slackCommandText(payload, botUserId) }
              : slackMessageShouldStripAcceptedMention(
                    slackTarget,
                    botUserId,
                    payload,
                    message.providerChannelId
                  )
                ? normalizeSlackEventMessage(payload, { botUserId, stripLeadingMention: true })
                : message
            if (!handoffMessage) {
              writeJson(res, 200, { ok: true, ignored: true })
              return
            }
            const dedupeKey = providerEventKey(
              slackTarget.communicationChannelRef,
              handoffMessage.providerEventId
            )
            const slackEventId = slackEnvelopeEventId(payload)
            const delivery = decideSlackDelivery(dedupeKey, 'message', slackEventId, slackRetryNum)
            if (delivery === 'ignore') {
              writeJson(res, 200, { ok: true, ignored: true })
              return
            }
            if (slackRateLimited()) return
            if (delivery === 'own') claimSlackDelivery(dedupeKey, slackEventId)
            await handoffSlackMessage(
              handoffMessage,
              slackEventMentionsTargetBot(payload, botUserId),
              slackRetryNum,
              delivery === 'own' ? dedupeKey : null
            )
            return
          }
          writeJson(res, 200, { ok: true, ignored: true })
          return
        }
        // Branch 2: every other Slack event subscription arrives as an `event_callback`,
        // and none of them carries a decision: Slack sends button clicks as
        // `block_actions`. An event that is not a usable message (a bot's own post, an
        // edit, `app_home_opened`) is acknowledged. Answering 400 makes Slack retry it up
        // to three times.
        if (isSlackEventCallback(payload)) {
          writeJson(res, 200, { ok: true, ignored: true })
          return
        }
        // Branch 3: every other payload type (`block_actions` clicks, and any other type,
        // which keeps the decision path's answer). None of these reads a mention.
        const actionEnrollment = normalizeSlackActionEnrollment(payload)
        if (actionEnrollment) {
          if (slackRateLimited()) return
          // A `block_actions` delivery: Slack never retries it, so it is never capped.
          await handoffSlackEnrollment(actionEnrollment, null, null)
          return
        }
        const actionMessage = normalizeSlackActionMessage(payload)
        if (actionMessage) {
          const dedupeKey = providerEventKey(
            slackTarget.communicationChannelRef,
            actionMessage.providerEventId
          )
          if (decideSlackDelivery(dedupeKey, 'click', null, slackRetryNum) === 'ignore') {
            writeJson(res, 200, { ok: true, ignored: true })
            return
          }
          if (slackRateLimited()) return
          claimSlackDelivery(dedupeKey, null)
          await handoffSlackMessage(actionMessage, false, null, dedupeKey)
          return
        }
      } else {
        const enrollment = normalizeProviderEnrollment(medium, payload)
        if (enrollment) {
          if (medium === 'teams' && auth.teamsTarget) {
            if (!teamsCanUseMessage(auth.teamsTarget, payload)) {
              writeJson(res, 200, { ok: true, ignored: true })
              return
            }
            if (
              enrollment.providerEventId &&
              !markProviderEventSeen(auth.teamsTarget.communicationChannelRef, enrollment.providerEventId)
            ) {
              writeJson(res, 200, { ok: true, ignored: true })
              return
            }
            stage = 'background_message'
            void handoffTeamsEnrollmentToChannelReader(
              cfg,
              auth.teamsTarget,
              enrollment,
              teamsActivityId(payload)
            )
              .then(result => {
                if (!result.ok) {
                  log.warn('teams enrollment handoff failed', {
                    status: result.status,
                    error: result.error,
                    providerChannelId: enrollment.providerChannelId,
                  })
                }
              })
              .catch(err => {
                log.error('teams enrollment handoff crashed', {
                  error: err instanceof Error ? err.name : 'unknown_error',
                })
              })
            writeJson(res, 200, { ok: true })
            return
          }
          stage = 'mcp_host'
          const result = await submitMcpHostEnrollment(cfg, enrollment)
          const { status, ...body } = result
          writeJson(res, result.ok ? 200 : (status ?? 409), body)
          return
        }
        if (medium === 'teams' && auth.teamsTarget) {
          const isWorkflowApprovalAction = teamsIsWorkflowApprovalAction(payload)
          const message = isWorkflowApprovalAction
            ? null
            : normalizeProviderMessage(medium, payload)
          if (message) {
            if (
              !teamsCanUseMessage(auth.teamsTarget, payload) &&
              !teamsIsWorkflowResultAction(payload) &&
              !teamsIsToolApprovalAction(payload)
            ) {
              writeJson(res, 200, { ok: true, ignored: true })
              return
            }
            if (!markProviderEventSeen(auth.teamsTarget.communicationChannelRef, message.providerEventId)) {
              writeJson(res, 200, { ok: true, ignored: true })
              return
            }
            stage = 'background_message'
            const teamsTarget = auth.teamsTarget
            void handoffTeamsMessageToChannelReader(cfg, teamsTarget, message)
              .then(async result => {
                if (!result.ok) {
                  log.warn('teams message handoff failed', {
                    status: result.status,
                    error: result.error,
                    providerEventId: message.providerEventId,
                  })
                  if (
                    result.status === 400 &&
                    result.error === 'unsupported_handoff_kind' &&
                    message.serviceUrl
                  ) {
                    try {
                      const noticeResult = await sendTeamsTargetMessage(cfg, {
                        targetId: teamsTarget.targetId,
                        conversationId: message.providerChannelId,
                        threadConversationId:
                          message.providerConversationId ?? message.providerChannelId,
                        replyToId: message.providerReplyToMessageId ?? message.providerMessageTs,
                        serviceUrl: message.serviceUrl,
                        text: ATTACHMENTS_UPGRADING_NOTICE,
                      })
                      if (!noticeResult.ok) {
                        log.warn('teams attachment upgrade notice failed', {
                          providerEventId: message.providerEventId,
                          status: noticeResult.status,
                          error: noticeResult.error,
                        })
                      }
                    } catch (err) {
                      log.warn('teams attachment upgrade notice threw', {
                        providerEventId: message.providerEventId,
                        error: err instanceof Error ? err.name : 'unknown_error',
                      })
                    }
                  }
                }
              })
              .catch(err => {
                log.error('teams message handoff crashed', {
                  error: err instanceof Error ? err.name : 'unknown_error',
                })
              })
            writeJson(res, 200, { ok: true })
            return
          }
        }
      }
      const command = normalizeProviderDecision(medium, payload)
      if (!command) {
        writeJson(res, 400, { error: 'invalid_decision_payload' })
        return
      }
      const routedCommand =
        medium === 'slack' && auth.slackTarget
          ? { ...command, mcpHostRef: auth.slackTarget.hostRef }
          : medium === 'teams' && auth.teamsTarget
            ? { ...command, mcpHostRef: auth.teamsTarget.hostRef }
            : command

      if (medium === 'slack' && isSlackBlockActions(payload)) {
        if (slackRateLimited()) return
        stage = 'background_message'
        submitSlackDecisionInBackground(
          cfg,
          routedCommand,
          slackDecisionFeedbackContext(
            targetId,
            payload,
            routedCommand,
            auth.slackTarget?.replyInThreads === true
          )
        )
        writeJson(res, 200, { ok: true })
        return
      }

      if (medium === 'teams' && auth.teamsTarget) {
        stage = 'background_message'
        submitTeamsDecisionInBackground(
          cfg,
          routedCommand,
          teamsDecisionFeedbackContext(targetId, payload, routedCommand)
        )
        writeJson(res, 200, { ok: true })
        return
      }

      if (medium === 'slack' && slackRateLimited()) return
      stage = 'mcp_host'
      const result = await submitMcpHostDecision(cfg, routedCommand)
      const { status, ...body } = result
      writeJson(res, result.ok ? 200 : (status ?? 409), body)
    } catch (err) {
      if (err instanceof RequestBodyError) {
        writeJson(res, err.statusCode, { error: err.publicError })
        return
      }
      if (err instanceof SyntaxError) {
        log.warn('invalid provider payload json', {
          stage,
          medium,
          url: req.url,
        })
        writeJson(res, 400, { error: 'invalid_json' })
        return
      }
      log.error('unhandled error', {
        stage,
        medium,
        url: req.url,
        error: err instanceof Error ? err.name : 'unknown_error',
      })
      writeJson(res, 500, { error: 'internal_error' })
    }
  })
}
