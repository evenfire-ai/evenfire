/**
 * Session key — deterministic from the incoming message.
 * Each unique (userId, channelType, channelId, threadId) tuple maps to one
 * isolated session with its own conversation state. For Slack, Teams and
 * Telegram the `channelId` part is the session channel id of
 * `sessionChannelIdFor`, which carries the CommunicationChannel the message
 * arrived through, so one provider conversation served by two
 * CommunicationChannels holds two sessions.
 */
export interface SessionKey {
  userId: string
  channelType: string
  channelId: string
  threadId?: string
}

/**
 * Strip any `[;?&]messageid=[^;?&]+.*` suffix from Microsoft Teams channel IDs
 * ONLY when deriving session channel ids (through `sessionChannelIdFor`, which
 * strips first and then appends the CommunicationChannel suffix) or
 * per-conversation FIFO keys (the strip alone). Raw `msg.channelId`
 * (`providerConversationId`) remains untouched for
 * `channelRuntimeSourceMismatch` and Bot Framework reply delivery.
 */
export function normalizeSessionChannelId(
  channelType: string | undefined,
  channelId: string | undefined
): string {
  const raw = (channelId || '').trim()
  if (!raw) return 'default'
  if (channelType === 'teams') {
    const stripped = raw.replace(/[;?&]messageid=[^;?&]+.*/i, '').trim()
    return stripped || 'default'
  }
  return raw
}

/** The provider target fields the session channel id reads. */
export interface SessionProviderTarget {
  hostRef?: unknown
  communicationChannelNamespace?: unknown
  communicationChannelName?: unknown
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * `<namespace>/<name>` of the CommunicationChannel a provider target names,
 * or `null` unless its `hostRef`, namespace and name are all non-empty strings.
 * The session channel id and the CC-exact reconcile filter use this one test.
 */
export function communicationChannelRefOf(
  target: SessionProviderTarget | null | undefined
): string | null {
  if (!target || typeof target !== 'object') return null
  const { hostRef, communicationChannelNamespace, communicationChannelName } = target
  if (
    !isNonEmptyString(hostRef) ||
    !isNonEmptyString(communicationChannelNamespace) ||
    !isNonEmptyString(communicationChannelName)
  ) {
    return null
  }
  return `${communicationChannelNamespace}/${communicationChannelName}`
}

const CC_SCOPED_SESSION_CHANNEL_TYPES = new Set(['slack', 'teams', 'telegram'])

/**
 * The one derivation of a session channel id. Takes the raw provider channel
 * id (never a parsed or stored session channel id): the base normalisation of
 * `normalizeSessionChannelId` first, then `|cc=<namespace>/<name>` for Slack,
 * Teams and Telegram when the provider target names a CommunicationChannel.
 * Any other medium, or an incomplete target, keeps the base id. Every key
 * producer and every writer of the `sessions.channel_id` column calls it, so a
 * key's suffix always equals its columns.
 */
export function sessionChannelIdFor(
  channelType: string | undefined,
  channelId: string | undefined,
  providerTarget: SessionProviderTarget | null | undefined
): string {
  const base = normalizeSessionChannelId(channelType, channelId)
  if (!channelType || !CC_SCOPED_SESSION_CHANNEL_TYPES.has(channelType)) return base
  const ref = communicationChannelRefOf(providerTarget)
  return ref === null ? base : `${base}|cc=${ref}`
}

/**
 * Serialize a SessionKey to a string for use as a Map key.
 * channel-reader groups messages by mcp-host session in mcpHostSessionOf
 * (channel-reader/src/main.ts); the grouping includes the CommunicationChannel
 * ref, which the session channel id carries, so `mcpHostSessionOf` reads it too.
 * The two sides differ on Teams: the session channel id here comes from
 * `sessionChannelIdFor`, which strips a `;messageid=` suffix
 * (`normalizeSessionChannelId`), while `mcpHostSessionOf` groups on the raw
 * channel id and does not strip it. Two Teams messages whose channel ids differ
 * only in that suffix share one session here and are two groups there.
 */
export function serializeSessionKey(key: SessionKey): string {
  return `${key.userId}:${key.channelType}:${key.channelId || 'default'}:${key.threadId || 'default'}`
}

/**
 * Single canonical session-key derivation shared across execute, executeAsync,
 * resolveTaskSessionKey, createIncomingAdmission and /channel-attachments/ingest.
 * releaseSessionForTask and the subscribeLifecycle cancel cleanup use the
 * executor's own session key (`executor.sessionKey ?? resolveCanonicalSessionKey(...)`)
 * and fall back to this derivation only for an executor without a conversation.
 * Cron tasks derive theirs in `resolveCronTaskSessionKey`, and the writers of
 * the `sessions.channel_id` column call `sessionChannelIdFor` with the same
 * inputs; both share this function's session channel id.
 */
export function resolveCanonicalSessionKey(
  msg:
    | {
        sender?: string
        userId?: string
        channelType?: string
        channelId?: string
        threadId?: string
        providerIdentity?: { providerTarget?: SessionProviderTarget | null } | null
      }
    | undefined
): string {
  const channelType = msg?.channelType || 'internal'
  return serializeSessionKey({
    userId: msg?.sender || msg?.userId || 'anonymous',
    channelType,
    channelId: sessionChannelIdFor(
      channelType,
      msg?.channelId,
      msg?.providerIdentity?.providerTarget
    ),
    threadId: msg?.threadId,
  })
}

const KNOWN_SESSION_CHANNEL_TYPES = new Set([
  'telegram',
  'slack',
  'teams',
  'email',
  'rpc',
  'cli',
  'internal',
  'cron',
  'desktop',
])

/**
 * Inverse of serializeSessionKey. Returns the parsed components, or null if
 * the input does not match the expected `userId:channelType:channelId:threadId`
 * shape (which happens for legacy test fixtures that pass arbitrary strings).
 *
 * Handles colon-bearing Teams identifiers (`29:<aad>` user IDs and
 * `19:<room>@thread.tacv2` channel IDs) by locating the known `channelType`
 * delimiter across `parts[1 .. parts.length - 3]`, while preserving
 * colon-bearing non-Teams `threadId` values (e.g. `u1:slack:C1:t:1`).
 *
 * Used by the SQLite store to project the sessionKey into indexable columns
 * (`user_id`, `channel_type`, `channel_id`, `thread_id`).
 */
export function parseSessionKey(key: string): SessionKey | null {
  const parts = key.split(':')
  if (parts.length < 4) return null

  let channelIdx = -1
  for (let i = 1; i <= parts.length - 3; i++) {
    if (KNOWN_SESSION_CHANNEL_TYPES.has(parts[i])) {
      channelIdx = i
      break
    }
  }

  if (channelIdx >= 1 && parts[channelIdx] === 'teams') {
    const userId = parts.slice(0, channelIdx).join(':')
    const rest = parts.slice(channelIdx + 1)
    const rawThreadId = rest[rest.length - 1]
    const channelId = rest.slice(0, -1).join(':')
    if (!userId || !channelId) return null
    return {
      userId,
      channelType: 'teams',
      channelId,
      threadId: rawThreadId === 'default' ? undefined : rawThreadId,
    }
  }

  if (channelIdx > 1) {
    const userId = parts.slice(0, channelIdx).join(':')
    const channelType = parts[channelIdx]
    const channelId = parts[channelIdx + 1]
    const threadId = parts.slice(channelIdx + 2).join(':')
    if (!userId || !channelType || !channelId) return null
    return {
      userId,
      channelType,
      channelId,
      threadId: threadId === 'default' ? undefined : threadId,
    }
  }

  // Threads may legitimately contain `:` characters in some channel
  // implementations; rejoin the tail so we don't drop it.
  const [userId, channelType, channelId, ...threadParts] = parts
  if (!userId || !channelType || !channelId) return null
  const threadId = threadParts.join(':')
  return {
    userId,
    channelType,
    channelId,
    threadId: threadId === 'default' ? undefined : threadId,
  }
}

/**
 * Check if a message starts with /bg and extract the instruction.
 */
export function parseBackgroundPrefix(content: string): {
  isBackground: boolean
  content: string
} {
  const match = content.match(/^\/bg\s+(.+)/s)
  if (match && match[1].trim()) {
    return { isBackground: true, content: match[1].trim() }
  }
  return { isBackground: false, content }
}
