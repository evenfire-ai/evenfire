import type { FileClassification } from '@clerum/gfs-interaction-policy'
import type {
  ChatMessageAttachment,
  HostActivityEvent,
  MessageToolStep,
  SessionTokensLite,
  ShellCardDescriptor,
} from '../../src/types'
import type {
  AgentWorkspaceRoute as AgentWorkspaceRouteValue,
  DesktopRoute,
} from './constants/navigation'

export type NavItem = DesktopRoute
export type ActiveSandboxUiApp = {
  appRef: string
  label: string
  icon?: string
  defaultPath: string
  routePath?: string
}
export type Tone = 'info' | 'success' | 'error' | 'warn'
export type ThemeMode = 'dark' | 'light'
export type AgentWorkspaceRoute = AgentWorkspaceRouteValue
export type AgentChatRole = 'user' | 'assistant' | 'system'
export type ChatNotificationPreference =
  | 'always'
  | 'when_app_focused_away_from_chat'
  | 'when_app_unfocused'
export type DesktopNotificationPermission = NotificationPermission | 'unsupported'

export type NotificationSettings = {
  inApp: ChatNotificationPreference
  desktop: ChatNotificationPreference
  soundVolume: number
}

export type DesktopNotificationPayload = {
  title: string
  body: string
  tag?: string
  silent?: boolean
  actions?: Array<{
    action: string
    title: string
  }>
  onClick?: () => void | Promise<void>
  onAction?: (action: string) => void | Promise<void>
}

export type AgentConversationNotificationTarget = {
  agentName: string
  chatId?: string
  teamId?: string
}

export type AgentApprovalNotificationTarget = AgentConversationNotificationTarget & {
  taskId: string
  requestId: string
  decision: 'approve' | 'deny'
}

export type AgentChatMessage = {
  id: string
  role: AgentChatRole
  content: string
  timestamp: number
  /** Authoritative server turn ordinal used for delta reconciliation and paging. */
  serverTurnNumber?: number
  /** mcp-host task that produced/owns this message — used to rejoin after reload (D.3, v2). */
  task_id?: string
  attachments?: ChatMessageAttachment[]
  /** True when this message represents a structured error returned by mcp-host. */
  isError?: boolean
  /** Local-only durable message that must not be evicted by server window reconciliation. */
  preserveLocal?: boolean
  /** LLM error code, e.g. "LLM_AUTHENTICATION_FAILED". Present when isError is true. */
  errorCode?: string
  /** LLM provider name, e.g. "zai". Present when isError is true. */
  errorProvider?: string
  /** Per-turn token usage for this assistant message (from /messages). Absent on
   *  user messages and on turns with no recorded usage. */
  tokens?: SessionTokensLite
  /** Tools used in the turn — persisted so the progress stepper survives a reload
   *  (the live SSE steps are renderer-only). Absent on user messages / no-tool turns. */
  toolSteps?: MessageToolStep[]
}

export type AgentActivityStateTone =
  | 'waiting'
  | 'streaming'
  | 'reconnecting'
  | 'completed'
  | 'error'
  | 'no_activity'

export type AgentMessageActivity = {
  status: AgentActivityStateTone
  events: HostActivityEvent[]
  taskId?: string
  redactionCount: number
  errorMessage?: string
}

export type ToastMessage = {
  id: number
  tone: Tone
  text: string
  durationMs?: number
  /** Optional inline action (e.g. "Discard all" after a kept-payload event). */
  action?: ToastMessageAction
}

export type ToastMessageAction = {
  label: string
  ariaLabel?: string
  onAction: () => void
}

export type AppNotificationKind =
  | 'assistant_reply'
  | 'approval_required'
  | 'workflow_completed'
  | 'sdk_notification'

export type SdkNotificationTarget = {
  deliveryId: string
  notificationId: string
  recipeNamespace: string
  recipeName: string
  callerRef: string
  eventType: string
  title: string
  body: string
}

export type WorkflowCompletionNotificationTarget = {
  namespace: string
  name: string
  runId: string
  approvalRequestId: string
  phase: 'Succeeded' | 'Failed' | 'Canceled'
  completedAt: string
}

/**
 * How an approval notification was resolved. `already_decided` is the Host
 * refusing a request another surface or device decided first: it does not say
 * which way, so the notification only stops offering a decision.
 */
export type ApprovalNotificationState = 'approved' | 'denied' | 'already_decided'

export type AppNotification = {
  id: string
  kind: AppNotificationKind
  agentName: string
  chatId?: string
  teamId?: string
  teamName?: string
  text: string
  timestamp: number
  read: boolean
  approval?: {
    taskId: string
    requestId: string
    displayName?: string
  }
  approvalState?: ApprovalNotificationState
  workflow?: WorkflowCompletionNotificationTarget
  sdk?: SdkNotificationTarget
  dedupeKey?: string
}

export type AppErrorKind = 'network' | 'auth' | 'validation' | 'upstream' | 'waking' | 'unknown'

export type FailedAgentSend = {
  content: string
  attachments: ComposerImageAttachment[]
  files: ReadyComposerFileAttachment[]
  references: ComposerReferenceAttachment[]
  message: string
  kind: AppErrorKind
  timestamp: number
  /**
   * Send identity of the failed attempt (issue #654). Lets the recovery path tie
   * the retained snapshot to its owner/chat/message instead of guessing, and
   * never overwrite the composer of a different chat or a newer draft.
   */
  agentRef?: string
  chatId?: string | null
  /**
   * The composer the send was issued from, as the sender supplied it: the blank
   * (or still attachment-live promoted) composer's draft-owner id, otherwise the
   * workspace chat tab id of an ordinary saved-chat composer; null when neither
   * was supplied. Only the draft-owner case matches a saved binding, so a tab id
   * is inert for handoff handling. Held in memory with the failure; nothing is
   * persisted.
   */
  workspaceTabId?: string | null
  userMessageId?: string
  /** Model validated by the image guard when this attempt carried images. */
  model?: string
  /**
   * The Host answered the text but never received the documents (#678 D13).
   * Only the documents can be recovered; a retry would send the text again.
   */
  answeredWithoutFiles?: boolean
  /**
   * With `answeredWithoutFiles`: the documents the Host did not admit. The Host
   * already read the others, so recovery brings back only these.
   */
  undeliveredFileIds?: string[]
}

export type HostConnectionTone = 'healthy' | 'degraded' | 'offline'

export interface ApprovalInputPreview {
  text: string
  truncated: boolean
}

export interface SuspendedInfo {
  requestId: string
  displayName: string
  /** Raw tool name (e.g. `clerum__plot_pnl`) — lets the approval label surface
   *  the function when the display name is generic. */
  toolName?: string
  /** U5 (mcp-oauth reactive consent): `'connect_required'` makes the stepper
   *  render a "Connect <server>" prompt instead of Approve/Deny. `mcpServerName`
   *  is the server to connect. Absent on ordinary approval suspensions. */
  reason?: string
  mcpServerName?: string
  /** `false` when the host refuses to allowlist this call (hides "Always
   *  approve"). Absent means allowed. */
  alwaysApproveAllowed?: false
  question?: { question: string; options?: string[] }
  inputPreview?: ApprovalInputPreview
  /** Auto shell card. Absent means today's Approve / Always approve / Deny buttons. */
  shellCard?: ShellCardDescriptor
}

export interface TaskProgress {
  taskId?: string
  status: 'connecting' | 'active' | 'suspended' | 'completed' | 'error' | 'cancelled'
  steps: ProgressStep[]
  currentIteration: number
  llmElapsedMs?: number
  suspendedInfo?: SuspendedInfo
  cancelReason?: string
}

export interface ProgressStep {
  toolCallId: string
  toolName: string
  displayName: string
  intentSummary: string
  iteration: number
  stepIndex: number
  totalSteps: number
  state: 'running' | 'completed' | 'error'
  metadata?: Record<string, unknown>
  durationMs?: number
  /** Tokens of the LLM call that requested this tool. Only the first emitted
   *  step of each iteration carries it (the batch shares one call).
   *  cacheRead/cacheWrite are absent when the provider doesn't report cache.
   *  Live-only: the stepper is not rehydrated after a reload. */
  tokens?: SessionTokensLite
  errorSummary?: string
  inputPreview?: string
  outputPreview?: {
    headLines: string[]
    tailLines: string[]
    totalLines: number
    truncated: boolean
  }
  /** ms since tool_start, updated by tool_progress events. */
  elapsedMs?: number
  /** Most recent output snapshot during execution, updated by tool_progress events.
   *  Superseded by `outputPreview` once the step completes. */
  liveOutputPreview?: {
    headLines: string[]
    tailLines: string[]
    totalLines: number
    truncated: boolean
  }
}

export type ScopedMcpServer = {
  name: string
  url?: string
}

export type ContextMcpServerDetail = {
  name: string
  url?: string
  mappedAgentCount: number
  mappedAgents: string[]
  mappingSource: 'context-map' | 'agent-derived' | 'workspace-preview'
}

export type ComposerImageAttachment = {
  id: string
  addedOrder?: number
  name: string
  mimeType: 'image/jpeg' | 'image/png'
  dataBase64: string
  sizeBytes: number
  previewDataUrl: string
}

/** Captures one composer owner and clear lifetime for an asynchronous image read. */
export type ComposerImageReadOwner = {
  ownerKey: string
  clearGeneration: number
  acceptedAgentRef: string | null
}

type ComposerFileAttachmentBase = {
  id: string
  addedOrder?: number
  type: 'file'
  filename: string
  /** Size the picker reported; the bytes read must match it. */
  sizeBytes: number
  /** Media type the browser attached to the file; empty when it has none. */
  declaredMediaType: string
}

/**
 * A document picked for the current message (#678). It is read completely in
 * the renderer (`selected` → `reading`) before it can be sent; only a `ready`
 * file travels, as an inline `kind:'file'` attachment. A file that is refused
 * or cannot be read never stays in this list: it becomes a
 * `ComposerFileRefusal` instead.
 */
export type ComposerFileAttachment = ComposerFileAttachmentBase &
  (
    | { status: 'reading' }
    | {
        status: 'ready'
        classification: FileClassification
        dataBase64: string
        digestHex: string
      }
  )

/** A document that is fully read and hashed: the only state that can be sent. */
export type ReadyComposerFileAttachment = Extract<ComposerFileAttachment, { status: 'ready' }>

/** The outcome of reading a picked document: ready to send, or the reason it cannot be. */
export type ComposerFileReadResult =
  | ReadyComposerFileAttachment
  | (ComposerFileAttachmentBase & { status: 'failed'; error: string })

/**
 * Why a picked document was not attached (#678). Shown as a notice until the
 * next attach, a send or an agent change.
 */
export type ComposerFileRefusal = {
  id: string
  text: string
}

export type ComposerPluginReference = {
  id: string
  addedOrder?: number
  type: 'plugin'
  namespace: string
  name: string
  label: string
}

export type ComposerConnectorReference = {
  id: string
  addedOrder?: number
  type: 'connector'
  name: string
  label: string
}

export type ComposerAgentFileReference = {
  id: string
  addedOrder?: number
  type: 'agent_file'
  contextId: string
  filesystemName: string
  path: string
  kind: 'file' | 'directory'
  label: string
}

export type ComposerGlobalFileReference = {
  id: string
  addedOrder?: number
  type: 'global_file'
  resourceId: string
  drive: string
  gfsUri: string
  label: string
  /** Version and size the picker listed; they become the structured FileReference (#666). */
  version: number
  bytes: number
}

/**
 * A Global Files folder named as the place the message is about. It carries no
 * version or size: a folder changes whenever something is created inside it.
 */
export type ComposerGlobalFolderReference = {
  id: string
  addedOrder?: number
  type: 'global_folder'
  resourceId: string
  drive: string
  gfsUri: string
  label: string
}

export type ComposerReferenceAttachment =
  | ComposerPluginReference
  | ComposerConnectorReference
  | ComposerAgentFileReference
  | ComposerGlobalFileReference
  | ComposerGlobalFolderReference
