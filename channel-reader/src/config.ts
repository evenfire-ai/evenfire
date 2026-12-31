/**
 * Configuration settings loaded from environment variables.
 */
import { logCaughtError } from './safeLog'
import { MAX_SLACK_CONTEXT_MAX_MESSAGES } from './slackContextRead'
import {
  DEFAULT_TEAMS_CONTEXT_MAX_MESSAGES,
  MAX_TEAMS_CONTEXT_MAX_MESSAGES,
} from './teamsContextTypes'
import { CommunicationChannelSpec } from './types'

export interface Config {
  // Dev mode - if true, reads channel config from CLERUM_CHANNEL env var instead of K8s
  devMode: boolean

  // Channel config for dev mode (parsed from CLERUM_CHANNEL)
  devChannelConfig?: CommunicationChannelSpec

  // Host reference - filter CommunicationChannels by this hostRef
  hostRef: string

  // Kubernetes namespace to watch (empty = all namespaces)
  namespace: string

  // MCP Host URL for RPC communication
  mcpHostUrl: string

  // Workflow approval delivery queue polling is mediated by mcp-host.
  // channel-reader must not carry control-api service credentials.
  notificationDeliveryPollLimit: number

  /** Optional. When set, the unresolved-sender notice links here. */
  profileUiUrl?: string

  // Telegram Bot API root. Defaults to Telegram's public API; E2E may point
  // this at a provider-boundary mock without adding an HTTP ingress to
  // channel-reader.
  telegramApiRoot?: string
  telegramStartupStabilityMs: number
  telegramShutdownGraceMs: number

  // Email (IMAP host/port retained — those are infrastructure, not credentials)
  emailImapHost?: string
  emailImapPort: number

  // Email (SMTP for sending)
  emailSmtpHost?: string
  emailSmtpPort: number

  // Polling
  pollIntervalSeconds: number

  // Attachment delivery
  enableResponseAttachments: boolean
  attachmentMaxCount: number
  attachmentMaxBytes: number

  // Inbound channel attachment ingest limits (issue #1640)
  channelAttachmentMaxBytes: number
  channelAttachmentMaxCount: number
  // Per-conversation FIFO queue bound and the total bound across conversations
  // (required keys CLERUM_CONVERSATION_QUEUE_MAX_DEPTH and CLERUM_CONVERSATION_QUEUE_MAX_TOTAL)
  perConversationQueueMaxDepth: number
  conversationQueueMaxTotal: number

  // Internal handoff endpoint used by workflow-approval-request-reader after
  // provider signature verification. Empty token disables the listener.
  channelReaderHandoffPort: number
  channelReaderHandoffToken: string

  /**
   * N, the number of newest messages one Slack context read keeps, every sender
   * counted (CLERUM_SLACK_CONTEXT_MAX_MESSAGES; default and maximum 1000).
   */
  slackContextMaxMessages: number

  /**
   * N, the number of newest entries one Teams context read holds, every author
   * counted (CLERUM_TEAMS_CONTEXT_MAX_MESSAGES; default 200, maximum 500).
   */
  teamsContextMaxMessages: number
}

function getEnv(key: string, defaultValue?: string): string | undefined {
  return process.env[key] ?? defaultValue
}

const RFC1123_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

function resolveDefaultMcpHostUrl(hostRef: string, devMode: boolean): string {
  if (devMode) return 'http://localhost:8080'
  const safeHostRef = hostRef.trim() || 'mcp-host'
  if (!RFC1123_LABEL_RE.test(safeHostRef)) {
    throw new Error(
      `[Config] Invalid CLERUM_HOST_REF: "${safeHostRef}" is not a valid RFC1123 DNS label`
    )
  }
  return `http://${safeHostRef}.mcp-host.svc.cluster.local:8080`
}

function getEnvBool(key: string, defaultValue: boolean): boolean {
  const value = process.env[key]
  if (!value) return defaultValue
  return value.toLowerCase() === 'true' || value === '1'
}

function getEnvInt(key: string, defaultValue: number): number {
  const value = process.env[key]
  if (!value) return defaultValue
  const parsed = parseInt(value, 10)
  return isNaN(parsed) ? defaultValue : parsed
}

/**
 * Read a required positive integer. Only plain decimal digits without a leading
 * zero or sign are accepted (no prefix parse, no exponent, no surrounding
 * spaces), and the value must be a safe integer; anything else, or a missing
 * key, throws at module load naming the key.
 */
function getRequiredPositiveInt(key: string): number {
  const value = process.env[key]
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) {
    throw new Error(
      `[Config] ${key} must be set to a positive integer (got ${value === undefined ? 'nothing' : JSON.stringify(value)})`
    )
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`[Config] ${key} must be a safe integer (got ${JSON.stringify(value)})`)
  }
  return parsed
}

/**
 * Read an optional positive integer: unset gives `defaultValue`. A set value is
 * held to the rule of getRequiredPositiveInt (the empty string included) and
 * must not exceed `maxValue`; anything else throws at module load naming the
 * key. Unlike getEnvInt, an invalid value never turns into the default.
 */
function getPositiveIntWithDefault(key: string, defaultValue: number, maxValue: number): number {
  const value = process.env[key]
  if (value === undefined) return defaultValue
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new Error(
      `[Config] ${key} must be a positive integer when set (got ${JSON.stringify(value)})`
    )
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`[Config] ${key} must be a safe integer (got ${JSON.stringify(value)})`)
  }
  if (parsed > maxValue) {
    throw new Error(`[Config] ${key} must be at most ${maxValue} (got ${JSON.stringify(value)})`)
  }
  return parsed
}

/** Default N of a Slack context read (D2). */
export const DEFAULT_SLACK_CONTEXT_MAX_MESSAGES = 1000

const perConversationQueueMaxDepth = getRequiredPositiveInt('CLERUM_CONVERSATION_QUEUE_MAX_DEPTH')
const conversationQueueMaxTotal = getRequiredPositiveInt('CLERUM_CONVERSATION_QUEUE_MAX_TOTAL')
if (conversationQueueMaxTotal < perConversationQueueMaxDepth) {
  throw new Error(
    `[Config] CLERUM_CONVERSATION_QUEUE_MAX_TOTAL (${conversationQueueMaxTotal}) must be at least ` +
      `CLERUM_CONVERSATION_QUEUE_MAX_DEPTH (${perConversationQueueMaxDepth})`
  )
}

/**
 * Parse CLERUM_CHANNEL JSON for dev mode.
 */
function parseDevChannelConfig(): CommunicationChannelSpec | undefined {
  const channelJson = process.env.CLERUM_CHANNEL
  if (!channelJson) {
    return undefined
  }

  try {
    const parsed = JSON.parse(channelJson) as CommunicationChannelSpec
    console.log('[Config] Parsed dev channel config:')
    console.log('[Config]   hostRef:', parsed.hostRef)
    console.log('[Config]   telegram:', parsed.telegram ? 'configured' : 'not set')
    console.log('[Config]   email:', parsed.email ? 'configured' : 'not set')
    console.log('[Config]   slack:', parsed.slack ? 'configured' : 'not set')
    return parsed
  } catch (error) {
    logCaughtError('error', 'channel_config_parse_failed', error)
    console.error('[Config] Raw value (first 50 chars):', channelJson.substring(0, 50))
    return undefined
  }
}

export const DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES = 11_534_336
export const MAX_CHANNEL_ATTACHMENT_MAX_BYTES = 20_971_520
export const DEFAULT_CHANNEL_ATTACHMENT_MAX_COUNT = 10
export const MAX_CHANNEL_ATTACHMENT_MAX_COUNT = 10

export function clampChannelAttachmentMaxBytes(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES
  }
  const truncated = Math.trunc(value)
  if (truncated < 1) return 1
  if (truncated > MAX_CHANNEL_ATTACHMENT_MAX_BYTES) return MAX_CHANNEL_ATTACHMENT_MAX_BYTES
  return truncated
}

export function clampChannelAttachmentMaxCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_CHANNEL_ATTACHMENT_MAX_COUNT
  }
  const truncated = Math.trunc(value)
  if (truncated < 1) return 1
  if (truncated > MAX_CHANNEL_ATTACHMENT_MAX_COUNT) return MAX_CHANNEL_ATTACHMENT_MAX_COUNT
  return truncated
}

const devMode = getEnvBool('CLERUM_DEV_MODE', false)

export const config: Config = {
  // Dev mode
  devMode,
  devChannelConfig: devMode ? parseDevChannelConfig() : undefined,

  // Host reference (required in production, optional in dev mode)
  hostRef:
    process.env.CLERUM_HOST_REF ||
    (devMode
      ? 'dev'
      : (() => {
          throw new Error('Missing required environment variable: CLERUM_HOST_REF')
        })()),

  // Kubernetes namespace (empty = all namespaces)
  namespace: getEnv('CLERUM_NAMESPACE', '')!,

  // MCP Host URL (defaults to hostRef-specific service in production)
  mcpHostUrl: getEnv(
    'CLERUM_MCP_HOST_URL',
    resolveDefaultMcpHostUrl(process.env.CLERUM_HOST_REF || (devMode ? 'dev' : 'mcp-host'), devMode)
  )!,

  notificationDeliveryPollLimit: getEnvInt('CLERUM_NOTIFICATION_DELIVERY_POLL_LIMIT', 10),

  /** Optional. When set, the unresolved-sender notice links here. */
  profileUiUrl: getEnv('CLERUM_PROFILE_UI_URL'),

  telegramApiRoot: getEnv('CLERUM_TELEGRAM_API_ROOT'),
  telegramStartupStabilityMs: getEnvInt('CLERUM_TELEGRAM_STARTUP_STABILITY_MS', 1000),
  telegramShutdownGraceMs: getEnvInt('CLERUM_TELEGRAM_SHUTDOWN_GRACE_MS', 750),

  // Email (IMAP for receiving)
  emailImapHost: getEnv('CLERUM_EMAIL_IMAP_HOST'),
  emailImapPort: getEnvInt('CLERUM_EMAIL_IMAP_PORT', 993),

  // Email (SMTP for sending - defaults to IMAP host if not set)
  emailSmtpHost: getEnv('CLERUM_EMAIL_SMTP_HOST') || getEnv('CLERUM_EMAIL_IMAP_HOST'),
  emailSmtpPort: getEnvInt('CLERUM_EMAIL_SMTP_PORT', 587),

  // Polling
  // 2s default: grammY/Slack push messages into an in-memory queue near-instantly
  // via their long-polling/websocket transports, so pollCycle's job for those
  // channels is just to drain a local queue. The legacy 30s default added up to
  // 30s of pure dead time between user send and mcp-host dispatch. Email still
  // makes a real IMAP SEARCH per cycle; 2s is well within typical IMAP server
  // tolerance for `SEARCH UNSEEN`.
  pollIntervalSeconds: getEnvInt('CLERUM_POLL_INTERVAL_SECONDS', 2),

  // Attachment delivery
  enableResponseAttachments: getEnvBool('CLERUM_ENABLE_RESPONSE_ATTACHMENTS', true),
  attachmentMaxCount: getEnvInt('CLERUM_ATTACHMENT_MAX_COUNT', 3),
  attachmentMaxBytes: getEnvInt('CLERUM_ATTACHMENT_MAX_BYTES', 52_428_800),
  channelAttachmentMaxBytes: clampChannelAttachmentMaxBytes(
    getEnvInt('CLERUM_CHANNEL_ATTACHMENT_MAX_BYTES', DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES)
  ),
  channelAttachmentMaxCount: clampChannelAttachmentMaxCount(
    getEnvInt('CLERUM_CHANNEL_ATTACHMENT_MAX_COUNT', DEFAULT_CHANNEL_ATTACHMENT_MAX_COUNT)
  ),
  perConversationQueueMaxDepth,
  conversationQueueMaxTotal,
  channelReaderHandoffPort: getEnvInt('CLERUM_CHANNEL_READER_HANDOFF_PORT', 8099),
  channelReaderHandoffToken: getEnv('CLERUM_CHANNEL_READER_HANDOFF_TOKEN', '')!,
  slackContextMaxMessages: getPositiveIntWithDefault(
    'CLERUM_SLACK_CONTEXT_MAX_MESSAGES',
    DEFAULT_SLACK_CONTEXT_MAX_MESSAGES,
    MAX_SLACK_CONTEXT_MAX_MESSAGES
  ),
  teamsContextMaxMessages: getPositiveIntWithDefault(
    'CLERUM_TEAMS_CONTEXT_MAX_MESSAGES',
    DEFAULT_TEAMS_CONTEXT_MAX_MESSAGES,
    MAX_TEAMS_CONTEXT_MAX_MESSAGES
  ),
}
