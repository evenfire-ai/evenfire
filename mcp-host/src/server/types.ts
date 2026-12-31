/**
 * R2 — one selectable model in the `GET /v1/runtime/models` projection. Mirrors
 * the enabled allowlist entry for the Host's provider; `models` is `[hostDefault]`
 * (name only) when the allowlist is unavailable (`degraded`).
 */
import type {
  AuthorityBindingV2,
  TrustedEdgeActionContextV2,
} from '@clerum/action-context-contracts'
import type { FileReferenceV1, LocationReferenceV1 } from '@clerum/gfs-interaction-policy'
import type {
  FileReferenceResolution,
  LocationReferenceResolution,
} from '../agent/fileReferenceResolver'
import type { ModelWireEntry } from '../config/modelResolution.js'
import type { ApprovalMode } from '../core/approval/approvalMode'
import type { ShellCardDescriptor } from '../core/approval/shellCard'
import type { ApprovalDecision } from '../core/extensions/approvalTypes'
import type { Attachment, TraceContextV1 } from '../core/types'
import type { McpServerStatusEntry } from '../mcp/serverStatus'
import type { ApprovalInputPreview } from '../progress/types'
import type { TaskError } from '../queue/types'

export interface ProviderIdentity {
  medium: 'telegram' | 'slack' | 'teams'
  providerUserId: string
  /** Microsoft Entra object id of the sender (`from.aadObjectId`), a GUID. */
  providerDirectoryUserId?: string | null
  providerWorkspaceId?: string | null
  providerChannelId: string
  providerChannelType?: string | null
  providerEventId?: string
  /**
   * Teams Bot Connector address of the delivery. The Host forwards it to
   * control-api on resolve, code-confirm and workflow approval decision calls,
   * copies it into a workflow trigger's `providerBinding.serviceUrl` (stored by
   * control-api with the approval request) and into a cron job's in-memory
   * `origin.serviceUrl`.
   * `allowlistProviderIdentity` drops it from the identity kept on approvals,
   * tasks and pending results.
   */
  serviceUrl?: string | null
  providerTarget?: {
    hostRef: string
    communicationChannelNamespace: string
    communicationChannelName: string
    providerBotId?: string | null
    providerBotUsername?: string | null
  }
}

export interface ProviderDecisionIdentity extends ProviderIdentity {
  providerEventId: string
}

export interface ChannelAttachmentIngestError {
  filename: string | null
  code: string
  message: string
}

export interface ChannelAttachmentIngestMetadataV1 {
  channelType: 'telegram' | 'slack' | 'teams'
  channelId: string
  sender: string
  sessionThreadId?: string
  messageId: string
  providerIdentity: ProviderIdentity
  providerAttachmentId: string
  filename: string | null
  declaredMediaType: string | null
}

export type ChannelAttachmentReceiptV1 =
  | {
      ok: true
      attachmentId: string
      fileReference: FileReferenceV1
      expiresAt: string
      width?: number
      height?: number
      visualValid?: boolean
      documentReadOverLimit?: boolean
      deduplicated?: boolean
    }
  | {
      ok: false
      error: {
        code: string
        message: string
        retryable: boolean
      }
    }

/**
 * Who wrote one message of a Slack context read, as channel-reader classified
 * it. `member` is a sender linked to an active Evenfire user;
 * `workspace_member` is an unlinked full member of the receiving Slack
 * workspace (not a guest, not a bot, not deleted).
 */
export type ChannelContextAuthor =
  | 'member'
  | 'workspace_member'
  | 'this_bot'
  | 'evenfire_bot'
  | 'evenfire_notice'
  | 'external_bot'

/** The closed list of notice kinds an Evenfire notice marker can carry. */
export type ChannelContextNoticeKind =
  | 'approval_requested'
  | 'workflow_event'
  | 'approval_decision'
  | 'sender_notice'
  | 'workflow_run_completed'
  | 'plugin_notification'

export interface ChannelContextMessage {
  ts: string
  author: ChannelContextAuthor
  authorId: string
  /** The name channel-reader shows for `authorId`. Other people choose it: quote it. */
  authorName?: string
  text: string
  /**
   * The notice kind channel-reader read from an Evenfire notice marker; it
   * sends it only with `author: 'evenfire_notice'`. Rendered on notice lines.
   */
  noticeKind?: ChannelContextNoticeKind
  /** The thread root, kept only when its sender is included. */
  root?: true
}

/**
 * What a mention in a channel message is, as the provider reports it. `self` is
 * the account this Host answers as.
 */
export type ChannelMentionKind = 'person' | 'bot' | 'self' | 'channel' | 'user_group' | 'unknown'

/**
 * One mention channel-reader replaced: `text` is what the model reads in its
 * place, such as `@Ana` or `#general`. Other people choose it: quote it.
 */
export interface ChannelMention {
  kind: ChannelMentionKind
  text: string
}

/**
 * The Slack conversation a message was sent in, read by channel-reader before
 * the hand-off: for a mention, and for a thread reply without one. Only included
 * senders' text is present; excluded senders are counted in `omittedOutside`. The
 * Host renders it as model-only input.
 */
export interface SlackChannelContext {
  kind: 'slack.context.v1'
  scope: 'thread' | 'channel'
  messages: ChannelContextMessage[]
  /** Messages of excluded senders: counted, text dropped. */
  omittedOutside: number
  /** Included messages left out at the character stop or the read bound. */
  omittedEarlier: number
  /** What the mentions in the texts of `messages` are. */
  mentions?: ChannelMention[]
  /**
   * The message does not mention this Host's app. Absent means that it does: a
   * channel-reader that does not know this field reads only for a mention.
   */
  unmentioned?: true
}

/** A message that the Teams message quotes. */
export interface TeamsChannelContextQuote {
  /** The Microsoft Graph id of the message: digits. */
  ts: string
  author: Exclude<ChannelContextAuthor, 'external_bot'>
  /** Lower-case GUID of the person or app. */
  authorId: string
  /** The name Teams shows for `authorId`. Other people choose it: quote it. */
  authorName: string
  text: string
}

/** One message of a Teams context read. */
export interface TeamsChannelContextMessage extends TeamsChannelContextQuote {
  /** The first post of the thread; scope `thread` only. */
  root?: true
}

/**
 * The Teams conversation a message was sent in, under the rules of
 * {@link SlackChannelContext}. The shape mirrors `TeamsChannelContextV1` in
 * channel-reader (`channel-reader/src/teamsContextTypes.ts`).
 */
export interface TeamsChannelContext {
  kind: 'teams.context.v1'
  /** `personal` is a 1:1 chat, sent only for the messages it quotes: nothing is read there. */
  scope: 'thread' | 'channel' | 'chat' | 'personal'
  /** Empty on scope `personal`. */
  messages: TeamsChannelContextMessage[]
  omittedOutside: number
  /** At least how many earlier messages are missing. */
  omittedEarlier: number
  mentions?: ChannelMention[]
  /** The message does not name the bot: a reply in a thread it follows. */
  unmentioned?: true
  /** The messages that the message quotes, in its order. */
  quoted?: TeamsChannelContextQuote[]
  /** How many quoted messages are not in `quoted`. Absent when none. */
  omittedQuotes?: number
}

export type ChannelContext = SlackChannelContext | TeamsChannelContext

export interface IncomingMessage {
  content: string
  /**
   * `content` with Slack mentions replaced by names, for people and the model to
   * read. Commands, access checks and workflow targets read `content`. Accepted
   * only from the `channel-reader` caller on a Slack message with
   * `providerIdentity`.
   */
  readableContent?: string
  /**
   * What the mentions in `readableContent` are, for the model only: no check
   * reads it. Accepted under the same condition as `readableContent`.
   */
  mentions?: ChannelMention[]
  channelType: 'telegram' | 'email' | 'slack' | 'teams' | 'rpc'
  channelId: string
  sender: string
  /**
   * The name channel-reader shows for `sender`, which stays the identity. The
   * person chooses it: quote it. Accepted under the same condition as
   * `readableContent`, and on a Teams message beside its `channelContext`.
   */
  senderName?: string
  timestamp: string
  messageId: string
  hostRef: string
  threadId?: string
  /**
   * Issue #1640 R1-M3 — reply target of workflow notifications, sent by
   * channel-reader apart from the session partition `threadId`. `null` means
   * top-level; an absent key means the reply target is `threadId`.
   */
  replyThreadId?: string | null
  attachments?: Attachment[]
  /**
   * Issue #1640 — Host-issued opaque IDs of inbound channel attachments
   * persisted via `POST /v1/runtime/channel-attachments/ingest`.
   * Rejected/stripped on `channelType === 'rpc'`.
   */
  channelAttachmentIds?: string[]
  /**
   * Issue #1640 — Per-file ingest/download errors surfaced to the user on the
   * same turn. Rejected/stripped on `channelType === 'rpc'`.
   */
  attachmentIngestErrors?: ChannelAttachmentIngestError[]
  /**
   * The conversation of the message, read by channel-reader. Accepted only from
   * the `channel-reader` caller on a Slack or Teams message with
   * `providerIdentity`, and only with the kind of that channel
   * (`validateChannelContext`, `validateTeamsChannelContext`). It
   * reaches the model only through the loop's model-only projection; the
   * durable approval row does not keep it (`sourceMessageForResume`).
   */
  channelContext?: ChannelContext
  /**
   * Server-owned: live verified linked user ID resolved on external channel
   * admission BEFORE `MessageQueue.admit`. Client input is always discarded.
   */
  admittedLinkedUserId?: string
  metadata?: Record<string, unknown>
  providerIdentity?: ProviderIdentity
  /**
   * Set by `MessageQueue.createTaskFromCron` only: the origin's provider
   * target on a cron turn, carried without a `providerIdentity` so the
   * identity gates stay off. Read by `resolveCronTaskSessionKey` (the cron
   * task's key) and by `cron_manage` create (the new job's origin). A channel
   * message's key reads `providerIdentity.providerTarget` and ignores this
   * field. The message route deletes a client-sent value.
   */
  providerTarget?: ProviderIdentity['providerTarget']
  traceContext?: TraceContextV1 | null
  /**
   * R2 — optional per-session model that rides WITH the message. Because a
   * suspended Host (replicas=0) cannot serve `POST /v1/runtime/model`, the
   * desktop piggybacks the user's pick here so it is applied to THIS task when
   * the message wakes the Host. Only honoured for the `rpc` channel; a
   * non-allowlisted value is ignored (fail-open on the message).
   */
  model?: string
  /**
   * First Desktop message only. Honoured when this call creates the rpc
   * session; ignored when the session already exists. A channel payload
   * cannot store a mode with this field.
   */
  approvalMode?: ApprovalMode
  /** Server-derived per-effect authority. Client input is always discarded. */
  authorityV2?: AuthorityBindingV2
  /** Optional CAS base for a visual message's explicit model selection. */
  modelSelectionRevision?: number
  /** Server-owned immutable visual selection; incoming callers cannot set it. */
  imageModel?: { provider: string; model: string }
  /**
   * Issue #666 — structured references to files the user picked (Global
   * Files). The route validates them; admission resolves each against gfsc.
   */
  fileReferences?: FileReferenceV1[]
  /** Server-owned: admission's resolution of `fileReferences`; callers cannot set it. */
  fileReferenceResolutions?: FileReferenceResolution[]
  /**
   * The Global Files folder the user pointed at as the place this request is
   * about. The route validates it; admission resolves it against gfsc together
   * with `fileReferences`.
   */
  locationReferences?: LocationReferenceV1[]
  /** Server-owned: admission's resolution of `locationReferences`; callers cannot set it. */
  locationReferenceResolutions?: LocationReferenceResolution[]
}

export type RuntimeCallerKind = 'rpc-proxy' | 'channel-reader' | 'workflow-approval-request-reader'

export interface RuntimeCallerContext {
  caller: RuntimeCallerKind
  hostRef?: string
  requestId?: string
  userId?: string
  teamId?: string
  channelType?: string
  channelId?: string
  sender?: string
  /** Present only after strict parsing of rpc-proxy's v2 trusted-edge envelope. */
  actionContextV2?: TrustedEdgeActionContextV2
  /**
   * Scopes of the verified V1 edge assertion. Set by the runtime edge guard for caller
   * rpc-proxy only.
   */
  edgeAssertionScopes?: readonly string[]
}

export interface MessageResponse {
  success: boolean
  status?: 'completed' | 'waiting_approval' | 'pending' | 'cancelled'
  response?: string
  attachments?: Attachment[]
  error?: TaskError
  model?: string
  taskId?: string
  /**
   * Issue #666 — ids of every incoming attachment (images and files) the Host
   * validated and handed to the task, on the sync response and on the
   * `?async=true` ack. Absent on a text-only message and on every refusal. A
   * client that sent files and gets a success without its ids is talking to a
   * Host that cannot read file attachments.
   */
  acceptedAttachmentIds?: string[]
  /**
   * Issue #666 — ids of every structured file reference the Host resolved and
   * listed in the turn, whatever its availability. Absent when the message
   * carried none and on every refusal.
   */
  acceptedFileReferenceIds?: string[]
  /**
   * Ids of every location reference the Host resolved and listed in the turn,
   * whatever its availability. Absent when the message carried none and on
   * every refusal; a client that sent a folder and gets a success without its
   * id is talking to a Host that dropped it.
   */
  acceptedLocationReferenceIds?: string[]
  /**
   * Issue #654 — the session's model-selection revision after the Host accepted
   * a piggybacked `model`, or the winning revision on a CAS conflict.
   *
   * The send IS the write, so its result must travel back on the same response:
   * `POST /v1/runtime/model` is unreachable on a suspended Host, which is why
   * the selection rides the message in the first place.
   *
   * Present when:
   *  - the piggybacked `model` was written: the new revision (the previous
   *    one + 1). A text-only message always writes, even the Host default;
   *  - an IMAGE message's `model` already WAS the effective model (the explicit
   *    selection, or the Host default when there is none): nothing is written
   *    and this is the unchanged current revision. The image carries the model
   *    the client displays, which is not a user pick, so it must not pin it;
   *  - an image message's `modelSelectionRevision` was stale: the winning
   *    revision, with `LLM_MODEL_SELECTION_CONFLICT`.
   *
   * Absent when the message carried no `model`, when the `modelSelectionRevision`
   * itself was invalid, when an image message was refused because the requested
   * model cannot read images (`LLM_IMAGE_INPUT_*`; the selection is NOT written,
   * so the revision the client holds is still current), or when the selection
   * was rejected. (During a boot fallback the task runs on another pair; if THAT
   * pair refuses the image, the requested selection was already written and the
   * refusal carries its new revision.) Absent on a successful ack after a piggyback means the Host
   * IGNORED the selection.
   */
  modelSelectionRevision?: number
  usage?: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
  approval?: {
    taskId: string
    requestId: string
    userId: string
    notification: string
    // U5 — connect_required discriminator, mirrored from the SSE `suspended`
    // event so a REST poll rebuilds the connect suspension. Absent reason ⇒
    // generic approval (back-compat). mcpServerName set iff
    // reason==='connect_required'.
    reason?: 'approval_required' | 'connect_required'
    mcpServerName?: string
    /** false when the card must not offer "Always approve". */
    alwaysApproveAllowed?: false
    /** Shell card buttons. Omitted when this suspension is not a shell card. */
    shellCard?: ShellCardDescriptor
    /**
     * Set only when a task-result poll, or a synchronous message's response,
     * shows a helper sub-agent's open card
     * (`projectHelperCardTaskResultApproval`): the card's name, as its
     * `suspended` event carries it. The parent's own card names its tool in
     * `notification`.
     */
    displayName?: string
    /**
     * Set only on a helper card, and only when the card has one (a shell
     * call): the redacted, bounded input from its `suspended` event.
     */
    inputPreview?: ApprovalInputPreview
  }
}

export interface StatusResponse {
  agent: {
    state: string
    currentTaskId: string | null
    tasksProcessed: number
    tasksSucceeded: number
    tasksFailed: number
    uptime: number
  }
  queue: {
    pending: number
    processing: number
    completed: number
    failed: number
  }
  cronJobs: number
  /**
   * One entry per pending approval, with only its start time: this route
   * serves every user of the Host, so it names no request, user or tool.
   */
  pendingApprovals?: Array<{ since: string }>
  /**
   * Per-MCP-server health snapshot (spec §4.2). Omitted by older mcp-host
   * builds; consumers MUST treat absence as "unknown for every server".
   */
  mcpServers?: McpServerStatusEntry[]
  /**
   * When set, the Host is degraded and refusing new tasks. Consumers should
   * surface this in status banners and disable the chat composer while it
   * is non-null. Currently the only reason emitted is `llm_key_missing`,
   * raised when the referenced LLM Secret is missing or lacks the
   * provider-matching key.
   */
  degraded?: {
    reason: 'llm_key_missing'
    message: string
  } | null
  /**
   * R2 — the Host's configured (default) provider + model. Optional for
   * forward/backward compat (older builds omit it; consumers treat absence as
   * "unknown"). This is the Host DEFAULT, not a per-session selection — the
   * per-session model is served by `GET /v1/runtime/models`.
   */
  model?: {
    provider: string
    name: string
  }
  /**
   * R5 — the provider/model pair currently SERVING the Host. Present only when a
   * failover policy is configured; `fallback: true` means a configured fallback
   * entry is serving (the desktop shows an "operating with fallback" badge). On
   * lazy recovery the engine flips `fallback` back to false. Optional for
   * forward/backward compat (older builds / no-policy Hosts omit it).
   *
   * `name` is a DELIBERATE alias of the served model (it mirrors the field name
   * of `StatusResponse.model.name`, not the engine's `ModelPair.model`), so the
   * desktop reads the same `.name` shape for the default model and the served
   * pair.
   */
  servedBy?: {
    provider: string
    name: string
    fallback: boolean
  }
}

export type HostActivitySeverity = 'info' | 'warn' | 'error'

export type HostActivityType =
  | 'task.queued'
  | 'task.started'
  | 'task.completed'
  | 'task.failed'
  | 'llm.requested'
  | 'llm.responded'
  | 'llm.failed'
  | 'tool.call.started'
  | 'tool.call.completed'
  | 'tool.call.failed'
  | 'approval.requested'
  | 'approval.approved'
  | 'approval.denied'
  | 'safety.input_blocked'
  | 'safety.output_sanitized'
  | 'queue.depth.changed'
  | 'agent.state.changed'
  // IronClaw invariant #1 (P.3): emitted whenever PressureContextManager.manage()
  // is bypassed by the loop because the conversation has a pending_approval.
  | 'compaction.skipped'
  // T1.4: emitted exactly once per task when consecutive compactions stop
  // yielding token savings and the manager switches to backoff.
  | 'compaction.thrashing'
  // T1.2: emitted whenever pre-prune (deterministic LLM-free compaction)
  // ran and reclaimed tokens. `meta` carries pre/post token counts and the
  // list of passes that actually mutated something.
  | 'compaction.pre_prune_executed'

export interface HostActivityEvent {
  version: '1.0'
  eventId: string
  hostRef: string
  ts: string
  taskId?: string
  type: HostActivityType
  title: string
  severity: HostActivitySeverity
  meta: Record<string, unknown>
  redactions: string[]
  authorityV2?: AuthorityBindingV2
}

export interface HostActivitySnapshotResponse {
  hostRef: string
  version: '1.0'
  items: HostActivityEvent[]
  nextCursor: string | null
}

export type ActivitySnapshotVisibility = Readonly<{
  userId: string
  accessPathId: string
}>

export type MessageHandler = (
  message: IncomingMessage,
  options?: { async?: boolean }
) => MessageResponse | Promise<MessageResponse>
export type StatusHandler = () => Promise<StatusResponse>
export type ActivitySnapshotHandler = (
  limit: number,
  sinceEventId?: string,
  visibility?: ActivitySnapshotVisibility
) => Promise<HostActivitySnapshotResponse>
export type ActivityStreamHandler = (onEvent: (event: HostActivityEvent) => void) => {
  hostRef: string
  unsubscribe: () => void
}
export type ActivityStreamCheckpointHandler = (
  binding: AuthorityBindingV2
) => Promise<'allowed' | 'denied' | 'unavailable'>
export type ApprovalHandler = (decision: ApprovalDecision) => Promise<{
  success: boolean
  error?: string
  code?: 'denial_not_saved' | 'approval_not_pending'
}>
export interface ProviderWorkflowApprovalDecision {
  approvalRequestId: string
  decision: 'approve' | 'deny'
  providerIdentity: ProviderDecisionIdentity
  note?: string | null
}
export interface ProviderWorkflowApprovalResolve {
  recipeName: string
  providerIdentity: ProviderIdentity
}
export interface ProviderWorkflowResultRequest {
  workflowName?: string
  workflowRunId?: string
  artifactName?: string
  providerIdentity: ProviderIdentity
  source: {
    channelType: 'telegram' | 'slack' | 'teams'
    channelId: string
    sender: string
    messageId: string
    timestamp: string
    threadId?: string
  }
}
/**
 * The start of a message, for the operator who looks at the messages a channel refused.
 * `id` has 1 to 256 UTF-16 units and `text` at most 300; `text` can be empty.
 */
export interface ProviderMessageCopy {
  id: string
  text: string
}
export interface ProviderMessageAuthorization {
  providerIdentity: ProviderIdentity
  /**
   * Absent for a button press, for a message without a usable id, and from an older
   * channel-reader. Passed on to control-api only: its text is never logged, traced
   * or stored here.
   */
  message?: ProviderMessageCopy
}
export type WorkflowApprovalNotificationMedium = 'telegram' | 'slack' | 'teams'
export interface WorkflowApprovalNotificationClaim {
  medium: WorkflowApprovalNotificationMedium
  providerChannelIds: string[]
  providerWorkspaceId?: string | null
  /** `<namespace>/<name>` of the polling CommunicationChannel; Slack and Teams claims. */
  communicationChannelRef?: string | null
  hostRef: string
  limit: number
}
export type WorkflowApprovalNotificationDelivery = {
  id: string
  medium: WorkflowApprovalNotificationMedium
  providerUserId: string
  providerWorkspaceId?: string | null
  providerChannelId: string
  attempts: number
  eventType: 'approval.requested' | 'approval.updated' | 'workflow.run.completed'
  payload: Record<string, unknown>
}
export interface WorkflowApprovalNotificationTerminal {
  medium: WorkflowApprovalNotificationMedium
  providerUserId: string
  providerChannelId: string
  providerWorkspaceId?: string | null
  hostRef: string
}
export interface TelegramWorkflowApprovalVerification {
  code: string
  providerUserId: string
  providerChannelId: string
  providerChannelType: string
  providerTarget: {
    hostRef: string
    communicationChannelNamespace: string
    communicationChannelName: string
    providerBotId?: string | null
    providerBotUsername?: string | null
  }
  providerTargets?: Array<{
    hostRef: string
    communicationChannelNamespace: string
    communicationChannelName: string
    providerBotId?: string | null
    providerBotUsername?: string | null
  }>
}
export interface WorkflowApprovalMediumEnrollment {
  nonce: string
  medium: 'telegram' | 'slack' | 'teams'
  providerUserId: string
  providerDirectoryUserId?: string | null
  providerWorkspaceId?: string | null
  providerChannelId: string
  providerChannelType?: string | null
  providerChannelTitle: string | null
  providerTeamId: string | null
  providerTeamsChannelId: string | null
  serviceUrl?: string | null
  communicationChannelRef?: string | null
}
export type WorkflowApprovalMediumEnrollmentHandler = (
  input: WorkflowApprovalMediumEnrollment
) => Promise<{ ok: boolean; error?: string; account?: unknown }>
export type ProviderWorkflowApprovalDecisionHandler = (
  decision: ProviderWorkflowApprovalDecision
) => Promise<{
  success: boolean
  duplicate?: boolean
  status?: string
  run?: Record<string, unknown> | null
  error?: string
}>
export type ProviderWorkflowApprovalResolveHandler = (
  input: ProviderWorkflowApprovalResolve
) => Promise<
  | { status: 'found'; approvalRequestId: string }
  | { status: 'not_found' }
  | { status: 'ambiguous' }
  | { status: 'error'; error: string }
>
export type ProviderWorkflowResultRequestHandler = (
  input: ProviderWorkflowResultRequest,
  caller?: RuntimeCallerContext
) => Promise<MessageResponse>
export interface ProviderMessageAuthorizationResult {
  authorized: boolean
  reason?: 'unresolved' | 'error'
  /**
   * Why an `unresolved` sender was refused, so channel-reader can word its notice:
   * the account is not linked (`no_match`), or control-api denied access to this channel
   * (`missing_channel_grant`): the person has no grant for it, an administrator excluded
   * them, or the Host or channel does not serve it. Absent for every other answer.
   */
  noticeReason?: 'no_match' | 'missing_channel_grant'
}
export type ProviderMessageAuthorizationHandler = (
  input: ProviderMessageAuthorization
) => Promise<ProviderMessageAuthorizationResult>
export interface ChannelAttachmentIngestResponse {
  status: number
  body: ChannelAttachmentReceiptV1
}
export type ChannelAttachmentIngestHandler = (input: {
  metadata: ChannelAttachmentIngestMetadataV1
  stream: NodeJS.ReadableStream
  contentLength?: number
  caller: RuntimeCallerContext
}) => Promise<ChannelAttachmentIngestResponse>
export type WorkflowApprovalNotificationClaimHandler = (
  input: WorkflowApprovalNotificationClaim
) => Promise<{ deliveries: WorkflowApprovalNotificationDelivery[] } | { error: string }>
export type WorkflowApprovalNotificationTerminalHandler = (
  id: string,
  action: 'ack' | 'fail',
  input: WorkflowApprovalNotificationTerminal
) => Promise<{ ok: boolean; error?: string }>
/** Body of the Slack context sender classification, forwarded to control-api unchanged. */
export interface SlackContextSendersRequest {
  providerTarget: Record<string, unknown>
  providerWorkspaceId: string
  senderIds: string[]
}
/** control-api's status and body, relayed to channel-reader. */
export interface SlackContextSendersResult {
  status: number
  body: unknown
}
export type SlackContextSendersHandler = (
  input: SlackContextSendersRequest
) => Promise<SlackContextSendersResult>
/** Body of the Teams context sender classification, forwarded to control-api unchanged. */
export interface TeamsContextSendersRequest {
  providerTarget: Record<string, unknown>
  providerWorkspaceId: string
  userIds: string[]
  applicationIds: string[]
}
/** control-api's status and body, relayed to channel-reader. */
export interface TeamsContextSendersResult {
  status: number
  body: unknown
}
export type TeamsContextSendersHandler = (
  input: TeamsContextSendersRequest
) => Promise<TeamsContextSendersResult>
export type TelegramWorkflowApprovalVerificationHandler = (
  input: TelegramWorkflowApprovalVerification
) => Promise<{ ok: true; accountId: string } | { ok: false; error: string }>
export type TaskResultHandler = (
  taskId: string,
  caller?: RuntimeCallerContext
) => Promise<MessageResponse | null>
export type CronResultsHandler = (caller?: RuntimeCallerContext) => Array<{
  id: string
  origin: { channelType: string; channelId: string; sender: string }
  response: string
  attachments?: Attachment[]
  cronJobId: string
  cronJobName: string
  timestamp: Date
  status?: 'completed' | 'waiting_approval'
  approval?: { taskId: string; requestId: string; userId: string }
}>
export type CronResultAckHandler = (taskId: string, caller?: RuntimeCallerContext) => boolean
export type ProgressStreamHandler = (
  taskId: string,
  onEvent: (event: import('../progress/types.js').ProgressEvent) => void,
  caller?: RuntimeCallerContext
) => { unsubscribe: () => void } | null | Promise<{ unsubscribe: () => void } | null>

/**
 * Result of a cancel attempt.
 *
 * - `cancelled`: task was pending/processing and has been cancelled
 * - `already_terminal`: task existed but was already completed/failed/cancelled (idempotent no-op)
 * - `not_found`: task not found in any state
 */
export type CancelResult = 'cancelled' | 'already_terminal' | 'not_found'

/**
 * Handler for POST /v1/runtime/tasks/:taskId/cancel.
 *
 * Receives the taskId, an optional requesterUserId (from request body,
 * mirrors approve/deny pattern), and returns whether the task was found
 * and cancelled, was already in a terminal state, or was not found at all.
 *
 * Ownership check: if the record carries a submittedBy identity AND
 * requesterUserId is provided AND they differ,
 * the handler returns 'not_found' (not 403 — don't leak task existence).
 * Fail-open when either side is absent for back-compat.
 */
export type CancelHandler = (
  taskId: string,
  requesterUserId?: string
) => CancelResult | Promise<CancelResult>

/**
 * T1.1 — POST /v1/runtime/compact. Operator-triggered compaction with an
 * optional focus topic. The handler is responsible for:
 *   - resolving the sessionKey to a Conversation,
 *   - rejecting when an approval is pending (IronClaw invariant #1),
 *   - constructing or reusing a PressureContextManager,
 *   - emitting `context:compacted` on success.
 *
 * The endpoint translates the discriminated result into HTTP status codes:
 *   `ok` → 200, `not_found` → 404, `pending_approval` → 409,
 *   `session_busy` → 409, `error` → 500.
 */
export type CompactionResult =
  | {
      kind: 'ok'
      before: number
      after: number
      focus: string | null
    }
  | { kind: 'not_found' }
  | { kind: 'pending_approval' }
  | { kind: 'session_busy' }
  | { kind: 'error'; message: string }

export type CompactionHandler = (request: {
  sessionKey: string
  focus?: string
  useMainLlm?: boolean
}) => Promise<CompactionResult>

/**
 * T3.1 — Handler for GET /v1/runtime/sessions/search.
 * `userSub` is the user of the verified rpc-proxy edge caller context
 * (`RuntimeCallerContext.userId`), never a query parameter. The handler reuses
 * the same `SessionSearchService` that drives the native tool, so the result
 * shape is identical across both surfaces.
 */
export interface SessionSearchRequest {
  userSub: string
  query: string
  scope: 'this_channel' | 'all_channels'
  channelType?: string
  since?: string
  limit: number
}

export interface SessionSearchResponse {
  results: Array<{
    snippet: string
    session_id: string
    timestamp: string
    channel: string
    role: string
  }>
  total: number
}

export type SessionSearchHandler = (
  request: SessionSearchRequest
) => SessionSearchResponse | Promise<SessionSearchResponse>

/**
 * D.1 — session liveness exposed to the desktop. `state` drives sidebar badges;
 * `activeTaskId` is the task to re-subscribe to (present when state ≠ idle);
 * `pendingApproval` lets the client render the approve button without waiting
 * for the SSE. NOTE: `tool_name` is intentionally NOT exposed (security patch
 * P1-1) — only the human-readable `displayName` derived server-side.
 */
/**
 * Lifetime token totals for a session, surfaced to the desktop. `cacheRead` /
 * `cacheWrite` are present ONLY when the model reports cache info (Anthropic);
 * absent for providers that don't (OpenAI / zai / bailian) so the UI shows the
 * 2-figure or 4-figure breakdown accordingly.
 */
export interface SessionTokensWire {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

export interface SessionStateWire {
  state: 'idle' | 'processing' | 'awaiting_approval'
  activeTaskId?: string
  pendingApproval?: {
    requestId: string
    displayName: string
    // U5 — connect_required discriminator, projected on the REST rejoin snapshot
    // so a reconnecting desktop rebuilds a "Connect <server>" suspension. Absent
    // reason ⇒ generic approval (back-compat). Set by `sessionRouteHandlers`.
    reason?: 'approval_required' | 'connect_required'
    mcpServerName?: string
    inputPreview?: ApprovalInputPreview
  }
  /** Lifetime token totals; omitted when the session has had no LLM call yet. */
  tokens?: SessionTokensWire
  /** Stored mode. A choice above the ceiling is still this value. */
  approvalMode: ApprovalMode
  /**
   * Live Host-spec ceiling for this session's channel. Outside dev mode an
   * env-only policy does not set it: a loaded Host with no `modeCeiling` reads
   * allow_all for a Telegram, Slack or Teams session and manual for every
   * other channel (an rpc session reads manual), and a Host not read yet
   * reads manual.
   */
  modeCeiling: ApprovalMode
  /**
   * Live cap from the stored channel type, not from the session key, and,
   * for a messaging session, the approver policy for its owner.
   */
  channelCap: ApprovalMode
  /** min(stored, ceiling, channel cap), computed on this read. */
  effectiveApprovalMode: ApprovalMode
  /**
   * Classifier table for the pair admission would judge shell with: the
   * dedicated classifier when the Host's model provider is OpenAI, else the
   * failover pair while a fallback serves, else the session's current model.
   * No model is called, but finding the dedicated classifier builds and caches
   * its provider.
   */
  shellClassifierAvailable: boolean
}

/**
 * Handler for GET /v1/runtime/sessions — list this user's desktop conversations.
 * Receives the authenticated user's sub (canonical user ID) and returns a list
 * suitable for the sidebar.
 */
export type SessionsListItem = {
  agent: string
  chatId: string
  turnCount: number
  messageCount?: number
  lastActivityAt: string
  /** Server-authoritative session title (spec 15); omitted when unset. */
  title?: string
} & SessionStateWire

export type SessionsListQuery = {
  agent?: string
  limit?: number
  cursor?: string
}

export type SessionsListResult = {
  items: SessionsListItem[]
  nextCursor?: string
}

export type SessionsListHandler = (
  userSub: string,
  query: SessionsListQuery
) => SessionsListResult | Promise<SessionsListResult>

/**
 * A single tool call within a turn, projected for the desktop progress stepper
 * (the "More details · N tools" view) so it survives a reload / cold-load. Mirrors
 * the minimal subset the live SSE `tool_complete` exposes — NEVER the raw
 * arguments or tool output (P1-1): `displayName` is derived server-side via
 * `getDisplayName`, and `errorSummary` is redacted at projection time (secret-scrub
 * + stack/path strip + truncate), matching the live SSE path.
 */
export type TurnToolStepWire = {
  toolName: string
  displayName: string
  state: 'completed' | 'error'
  durationMs?: number
  errorSummary?: string
}

/**
 * Handler for GET /v1/runtime/sessions/:agent/:chatId/messages — transcript for one session.
 * Returns null if the session does not exist for this user (which the route translates to 404).
 */

export type SessionMessagesResult = {
  agent: string
  chatId: string
  totalTurns: number
  oldestTurnNumber?: number
  latestTurnNumber?: number
  /** True only when older turns exist before the returned non-empty window. */
  hasMoreBefore: boolean
  /** True only when newer turns exist after the returned non-empty window. */
  hasMoreAfter: boolean
  turns: Array<{
    number: number
    user_input: string
    response?: string
    started_at: string
    completed_at?: string
    /** Per-turn token usage; omitted for a turn with no recorded LLM usage. */
    tokens?: SessionTokensWire
    /** Tools used in the turn; omitted when the turn made no tool calls. */
    tool_steps?: TurnToolStepWire[]
  }>
} & SessionStateWire

export type SessionMessagesQuery = {
  limit?: number
  beforeTurn?: number
  afterTurn?: number
}

export type SessionMessagesHandler = (
  userSub: string,
  agent: string,
  chatId: string,
  query: SessionMessagesQuery
) => SessionMessagesResult | null | Promise<SessionMessagesResult | null>

/**
 * Snapshot of the prompt composition sent in the last turn, surfaced to the
 * desktop on-demand. `cacheHitRate` is present ONLY when the model reported
 * cache info (`cacheTokensReported` — Anthropic); absent otherwise (#11).
 * See `.specs/mcp-session-persistence/context-window-breakdown-plan.md`.
 */
export interface ContextBreakdownWire {
  buckets: { messages: number; systemTools: number; metaContext: number; systemPrompt: number }
  totalInputTokens: number
  maxTokens: number
  /** totalInputTokens / maxTokens (0 when maxTokens is 0). */
  fillRatio: number
  /** cache_read / (cache_read + input); only when cacheTokensReported (#11). */
  cacheHitRate?: number
  /**
   * Turn-granular staleness marker: the 1-based conversation turn (including the
   * in-flight one) during which the snapshot was last captured. Not per-LLM-call
   * — it stays constant across the multiple captures within a turn. See
   * `ContextBreakdown.capturedAtTurn` in core/types.ts.
   */
  capturedAtTurn: number
}

/**
 * Handler for GET /v1/runtime/sessions/:agent/:chatId/context-breakdown.
 * Returns `{ breakdown: null }` when the session has no snapshot yet, and
 * (like the messages handler) `null` when the session does not exist for this
 * user — which the route translates to the SAME 404 (anti-enumeration).
 */
export type ContextBreakdownResult = { breakdown: ContextBreakdownWire | null }

export type ContextBreakdownHandler = (
  userSub: string,
  agent: string,
  chatId: string
) => ContextBreakdownResult | null | Promise<ContextBreakdownResult | null>

export type RuntimeModelEntry = ModelWireEntry

/**
 * Result of `GET /v1/runtime/models?chatId=…`. `sessionModel` is the session's
 * saved-and-still-allowed selection (null when unset or when it fell back);
 * `sessionModelBlocked` carries the stale saved model when it is no longer
 * allowed. `degraded` → allowlist unavailable, `models` collapses to the Host
 * default. `hostDefault` is the Host-configured default model.
 */
export interface ModelsListResult {
  provider: string
  hostDefault: string
  sessionModel: string | null
  modelSelectionRevision?: number
  sessionModelBlocked?: string
  degraded: boolean
  models: RuntimeModelEntry[]
}

export type ModelsListHandler = (
  userSub: string,
  hostRef: string,
  chatId: string | undefined
) => ModelsListResult | Promise<ModelsListResult>

/**
 * Result of `POST /v1/runtime/model`. `ok` → 200 `{ effective:'next-task', … }`;
 * `model_not_allowed` → 403. The route owns the 400 (missing chatId/model).
 */
export type SetModelResult =
  | { ok: true; provider: string; model: string; modelSelectionRevision?: number }
  | {
      ok: false
      reason: 'model_not_allowed' | 'model_selection_conflict'
      provider: string
      model: string
      modelSelectionRevision?: number
    }

export type SetModelHandler = (
  userSub: string,
  hostRef: string,
  chatId: string,
  model: string,
  expectedRevision?: number
) => SetModelResult | Promise<SetModelResult>

/**
 * Result of `PATCH /v1/runtime/sessions/:agent/:chatId/name` (spec 15 Fase B).
 * `ok` → 200 `{ ok:true, title }` (the server's sanitized canonical title, which
 * the client adopts). `invalid_title` → 400 (empty after sanitize, or over the
 * 120-code-point / 512-byte cap). `not_found` → **uniform 404** for a session
 * that does not exist, is owned by another user, OR is a channel session (not
 * renamable) — no cross-user existence oracle.
 */
export type SetTitleResult =
  | { ok: true; title: string }
  | { ok: false; reason: 'invalid_title' | 'not_found' }

export type SetTitleHandler = (
  userSub: string,
  agent: string,
  chatId: string,
  title: string
) => SetTitleResult | Promise<SetTitleResult>

/**
 * Result of `PATCH /v1/runtime/sessions/:agent/:chatId/approval-mode`.
 * `ok` stores `approvalMode` as requested, including a choice above the
 * ceiling. `invalid_mode` → 400. `not_found` → uniform 404 for a missing or
 * foreign session, and no row is created.
 */
export type SetApprovalModeResult =
  | {
      ok: true
      approvalMode: ApprovalMode
      modeCeiling: ApprovalMode
      channelCap: ApprovalMode
      effectiveApprovalMode: ApprovalMode
    }
  | { ok: false; reason: 'invalid_mode' | 'not_found' }

export type SetApprovalModeHandler = (
  userSub: string,
  agent: string,
  chatId: string,
  mode: string
) => SetApprovalModeResult | Promise<SetApprovalModeResult>
