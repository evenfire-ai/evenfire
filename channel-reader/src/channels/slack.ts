/**
 * Slack channel adapter using @slack/web-api.
 */
import { WebClient } from '@slack/web-api'
import { config } from '../config'
import { logCaughtError } from '../safeLog'
import {
  AdapterCredentials,
  Attachment,
  ChannelAdapter,
  FetchMessagesOptions,
  Message,
  SendMessageOptions,
} from '../types'
import { slackErrorCode } from './slackDelivery'

const SLACK_CONVERSATION_LIST_MAX_PAGES = 50
const SLACK_CHANNEL_NAME_CACHE_MAX = 1000
const SLACK_USER_CACHE_MAX = 5000
const WORKFLOW_DOCUMENT_MIME_BY_EXT = new Map([
  ['json', 'application/json'],
  ['txt', 'text/plain'],
  ['md', 'text/markdown'],
  ['csv', 'text/csv'],
  ['pdf', 'application/pdf'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
])
const INTERNAL_GENERATED_ARTIFACT_DOCUMENTS = [
  ['clerum__generate_markdown', 'md', 'text/markdown'],
  ['clerum__generate_pdf', 'pdf', 'application/pdf'],
  [
    'clerum__generate_docx',
    'docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
  [
    'clerum__generate_xlsx',
    'xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ],
  [
    'clerum__generate_pptx',
    'pptx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ],
  ['clerum__generate_chart', 'png', 'image/png'],
] as const
const INTERNAL_GENERATED_ARTIFACT_MIME_BY_EXT = new Map<string, string>(
  INTERNAL_GENERATED_ARTIFACT_DOCUMENTS.map(([, format, mimeType]) => [format, mimeType])
)
const INTERNAL_GENERATED_ARTIFACT_FORMAT_BY_TOOL = new Map<string, string>(
  INTERNAL_GENERATED_ARTIFACT_DOCUMENTS.map(([tool, format]) => [tool, format])
)
const INTERNAL_GENERATED_ARTIFACT_PRODUCER = 'mcp-host-internal-tool'

function approxDecodedBytes(base64: string): number {
  const len = base64.length
  if (len === 0) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor((len * 3) / 4) - padding
}

function attachmentExtension(filename: string | undefined): string {
  if (!filename) return ''
  const idx = filename.lastIndexOf('.')
  return idx >= 0 ? filename.slice(idx + 1).toLowerCase() : ''
}

function safeDocumentFilename(filename: string | undefined, fallback: string): string {
  const raw = (filename || fallback).replace(/\\/g, '/').split('/').pop() || fallback
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 160)
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback
}

function isAllowedWorkflowDocument(attachment: Attachment): boolean {
  if (attachment.kind !== 'file') return false
  if (attachment.sourceTool !== 'workflow_result') return false
  const expected = WORKFLOW_DOCUMENT_MIME_BY_EXT.get(attachmentExtension(attachment.filename))
  if (!expected) return false
  return attachment.mimeType.split(';', 1)[0]?.toLowerCase() === expected
}

function isAllowedInternalGeneratedDocument(attachment: Attachment): boolean {
  if (attachment.kind !== 'file') return false
  if (attachment.lane !== 'internal_generated_artifact') return false
  if (attachment.producer !== INTERNAL_GENERATED_ARTIFACT_PRODUCER) return false
  const expectedFormat = attachment.sourceTool
    ? INTERNAL_GENERATED_ARTIFACT_FORMAT_BY_TOOL.get(attachment.sourceTool)
    : undefined
  if (!expectedFormat) return false
  if (attachment.artifactFormat !== expectedFormat) return false
  if (attachmentExtension(attachment.filename) !== expectedFormat) return false
  const expectedMime = INTERNAL_GENERATED_ARTIFACT_MIME_BY_EXT.get(expectedFormat)
  if (!expectedMime) return false
  return attachment.mimeType.split(';', 1)[0]?.toLowerCase() === expectedMime
}

function slackDocumentAttachments(attachments?: Attachment[]): Attachment[] {
  return (attachments || [])
    .filter(
      attachment =>
        isAllowedWorkflowDocument(attachment) ||
        (config.enableResponseAttachments && isAllowedInternalGeneratedDocument(attachment))
    )
    .slice(0, config.attachmentMaxCount)
}

function unsupportedAttachmentNote(count: number): string {
  const label = count === 1 ? 'attachment was' : 'attachments were'
  return `${count} ${label} generated but could not be delivered to Slack.`
}

type SlackConversationMetadata = {
  providerChannelType?: string | null
  providerChannelTitle?: string | null
}

function recordBoolean(record: Record<string, unknown>, key: string): boolean {
  return record[key] === true
}

function slackConversationType(channel: Record<string, unknown>): string | null {
  if (recordBoolean(channel, 'is_im')) return 'im'
  if (recordBoolean(channel, 'is_mpim')) return 'mpim'
  if (recordBoolean(channel, 'is_private') || recordBoolean(channel, 'is_group')) {
    return 'private_channel'
  }
  if (recordBoolean(channel, 'is_channel')) return 'channel'
  return null
}

function slackConversationName(channel: Record<string, unknown>): string | null {
  const name = typeof channel.name === 'string' ? channel.name.trim() : ''
  return name || null
}

export class SlackAdapter implements ChannelAdapter {
  readonly channelType = 'slack' as const

  private client: WebClient | null = null
  private userCache: Map<string, string> = new Map()
  private channelIdByNameCache: Map<string, string> = new Map()

  private resetConnectionState(): void {
    this.client = null
    this.userCache.clear()
    this.channelIdByNameCache.clear()
  }

  private cacheChannelName(name: string | undefined, id: string | undefined): void {
    const normalized = name?.trim().replace(/^#/, '')
    if (!normalized || !id) return
    if (this.channelIdByNameCache.has(normalized)) {
      this.channelIdByNameCache.delete(normalized)
    } else if (this.channelIdByNameCache.size >= SLACK_CHANNEL_NAME_CACHE_MAX) {
      const firstKey = this.channelIdByNameCache.keys().next().value
      if (firstKey) this.channelIdByNameCache.delete(firstKey)
    }
    this.channelIdByNameCache.set(normalized, id)
  }

  private cacheUsername(userId: string, username: string): void {
    if (!userId || !username) return
    if (this.userCache.has(userId)) {
      this.userCache.delete(userId)
    } else if (this.userCache.size >= SLACK_USER_CACHE_MAX) {
      const firstKey = this.userCache.keys().next().value
      if (firstKey) this.userCache.delete(firstKey)
    }
    this.userCache.set(userId, username)
  }

  async connect(credentials?: AdapterCredentials): Promise<void> {
    this.resetConnectionState()
    const token = credentials?.slackBotToken?.trim()
    if (!token) {
      console.warn('[Slack] Bot token not configured, skipping')
      return
    }

    this.client = new WebClient(token)

    try {
      const response = await this.client.auth.test()
      console.log(`[Slack] Connected as @${response.user}`)
    } catch (error) {
      logCaughtError('error', 'slack_connect_failed', error)
      this.client = null
    }
  }

  async disconnect(): Promise<void> {
    this.resetConnectionState()
  }

  // Slack messages reach the reader through the webhook hand-off
  // (handleSlackHandoff); the adapter does not poll Slack.
  async fetchMessages(
    _channelId: string,
    _allowedSenders: Set<string>,
    _options?: FetchMessagesOptions
  ): Promise<Message[]> {
    return []
  }

  private async resolveChannelId(channelId: string): Promise<string | null> {
    // If it looks like an ID (starts with C, D, or G), return as-is
    if (channelId && /^[CDG]/.test(channelId)) {
      return channelId
    }

    const normalizedName = channelId.replace(/^#/, '')
    const cached = this.channelIdByNameCache.get(normalizedName)
    if (cached) return cached

    console.warn(
      `[Slack] Resolving channel "${channelId}" by name. Configure a stable Slack channel ID to avoid lookup delays and rate-limit pressure.`
    )

    // Otherwise, try to find by name.
    try {
      let cursor: string | undefined
      let pages = 0
      do {
        pages += 1
        const response = await this.client!.conversations.list({
          types: 'public_channel,private_channel,im,mpim',
          limit: 200,
          ...(cursor ? { cursor } : {}),
        })

        for (const channel of response.channels || []) {
          this.cacheChannelName(
            typeof channel.name === 'string' ? channel.name : undefined,
            channel.id
          )
          if (channel.name === normalizedName) {
            return channel.id || null
          }
        }

        cursor = response.response_metadata?.next_cursor || undefined
        if (cursor && pages >= SLACK_CONVERSATION_LIST_MAX_PAGES) {
          console.warn(
            `[Slack] Stopping channel name lookup after ${SLACK_CONVERSATION_LIST_MAX_PAGES} pages; Slack returned more pages than expected`
          )
          break
        }
      } while (cursor)
    } catch (error) {
      console.warn(
        `[Slack] Failed to resolve channel ${channelId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }

    return null
  }

  // A users.info failure propagates; the caller decides what a missing name means.
  private async getUsername(userId: string): Promise<string> {
    // Check cache
    const cached = this.userCache.get(userId)
    if (cached) {
      return cached
    }

    const response = await this.client!.users.info({ user: userId })
    const username = response.user?.name || userId
    this.cacheUsername(userId, username)
    return username
  }

  async getConversationMetadata(
    channelId: string,
    providerUserId?: string | null
  ): Promise<SlackConversationMetadata> {
    if (!this.client) return {}
    const resolvedChannelId = await this.resolveChannelId(channelId)
    if (!resolvedChannelId) return {}

    try {
      const response = await this.client.conversations.info({ channel: resolvedChannelId })
      const channel =
        response.channel && typeof response.channel === 'object'
          ? (response.channel as Record<string, unknown>)
          : {}
      const providerChannelType = slackConversationType(channel)
      let title: string | null = null

      if (providerChannelType === 'im') {
        const slackUserId =
          (typeof channel.user === 'string' ? channel.user.trim() : '') ||
          providerUserId?.trim() ||
          ''
        let username = ''
        if (slackUserId) {
          try {
            username = await this.getUsername(slackUserId)
          } catch (err) {
            // The conversation type is known; only the title is lost.
            logCaughtError('warn', 'slack_username_lookup_failed', err)
          }
        }
        title = username ? `@${username.replace(/^@/, '')}` : null
      } else {
        const name = slackConversationName(channel)
        title = name && providerChannelType !== 'mpim' ? `#${name.replace(/^#/, '')}` : name
      }

      return {
        ...(providerChannelType ? { providerChannelType } : {}),
        ...(title ? { providerChannelTitle: title } : {}),
      }
    } catch (err) {
      console.warn(
        `[Slack] Could not read conversation metadata for ${channelId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
      return {}
    }
  }

  async sendMessage(
    channelId: string,
    content: string,
    replyToMessageId?: string,
    attachments?: Attachment[],
    options?: SendMessageOptions
  ): Promise<string | undefined> {
    if (!this.client) {
      console.warn('[Slack] Not connected, cannot send message')
      if (options?.runId) throw new Error('slack_not_connected')
      return undefined
    }

    try {
      const resolvedChannelId = await this.resolveChannelId(channelId)
      if (!resolvedChannelId) {
        console.error(`[Slack] Could not resolve channel ${channelId}`)
        if (options?.runId) throw new Error('slack_channel_unresolved')
        return undefined
      }

      const documentAttachments = slackDocumentAttachments(attachments)
      const unsupportedAttachmentCount = Math.max(
        0,
        (attachments?.length || 0) - documentAttachments.length
      )
      const contentWithUnsupportedAttachmentNote =
        unsupportedAttachmentCount > 0
          ? `${content.trim()}\n\n[Note: ${unsupportedAttachmentNote(unsupportedAttachmentCount)}]`
          : content
      const hasText = !!content.trim()
      const hasBlocks = !!options?.slackBlocks?.length
      const slackBlocks =
        hasBlocks && unsupportedAttachmentCount > 0
          ? [
              ...(options!.slackBlocks || []),
              {
                type: 'section' as const,
                text: {
                  type: 'mrkdwn' as const,
                  text: `_Note: ${unsupportedAttachmentNote(unsupportedAttachmentCount)}_`,
                },
              },
            ]
          : options?.slackBlocks
      const fallbackText =
        unsupportedAttachmentCount > 0
          ? unsupportedAttachmentNote(unsupportedAttachmentCount)
          : 'Generated document attachments could not be delivered.'
      let messageTs: string | undefined

      if (!hasText && !hasBlocks && (!attachments || attachments.length === 0)) {
        return undefined
      }

      if (
        hasText ||
        hasBlocks ||
        documentAttachments.length === 0 ||
        unsupportedAttachmentCount > 0
      ) {
        const result = await this.callSlack(
          'chat.postMessage',
          options?.runId,
          replyToMessageId,
          () =>
            this.client!.chat.postMessage({
              channel: resolvedChannelId,
              text: hasText ? contentWithUnsupportedAttachmentNote : fallbackText,
              thread_ts: replyToMessageId,
              ...(hasBlocks ? { blocks: slackBlocks as never } : {}),
            })
        )
        messageTs = result.ts
        if (options?.runId && !messageTs) throw new Error('slack_post_failed')
      }

      if (documentAttachments.length > 0) {
        const fileUploads: Array<{ file: Buffer; filename: string; title: string }> = []
        for (const attachment of documentAttachments) {
          const estimatedBytes = approxDecodedBytes(attachment.dataBase64)
          if (estimatedBytes > config.attachmentMaxBytes) {
            console.warn(
              `[Slack] Skipping oversized document attachment ${attachment.id} (${estimatedBytes} bytes)`
            )
            continue
          }

          try {
            const filename = safeDocumentFilename(attachment.filename, `${attachment.id}.dat`)
            fileUploads.push({
              file: Buffer.from(attachment.dataBase64, 'base64'),
              filename,
              title: filename,
            })
          } catch (err) {
            logCaughtError('warn', 'slack_attachment_decode_failed', err, {
              attachmentId: attachment.id,
            })
          }
        }

        if (fileUploads.length > 0) {
          try {
            await this.client.files.uploadV2({
              channel_id: resolvedChannelId,
              ...(replyToMessageId ? { thread_ts: replyToMessageId } : {}),
              file_uploads: fileUploads,
            })
            console.log(
              `[Slack] Sent reply to channel ${channelId} (${fileUploads.length} document attachment(s))`
            )
            return messageTs
          } catch (err) {
            logCaughtError('warn', 'slack_attachment_upload_failed', err)
          }
        }

        if (messageTs) {
          await this.callSlack('chat.postMessage', options?.runId, replyToMessageId, () =>
            this.client!.chat.postMessage({
              channel: resolvedChannelId,
              text: 'Generated document attachments could not be delivered.',
              thread_ts: replyToMessageId,
            })
          )
          return messageTs
        }
        const fallback = await this.callSlack(
          'chat.postMessage',
          options?.runId,
          replyToMessageId,
          () =>
            this.client!.chat.postMessage({
              channel: resolvedChannelId,
              text: 'Generated document attachments could not be delivered.',
              thread_ts: replyToMessageId,
            })
        )
        if (options?.runId && !fallback.ts) throw new Error('slack_post_failed')
        return fallback.ts
      }

      console.log(`[Slack] Sent reply to channel ${channelId}`)
      return messageTs
    } catch (err) {
      throw err
    }
  }

  /**
   * Upload a reply piece that must stay intact, such as a fenced code block
   * longer than `chat.update` allows.
   */
  async uploadTextSnippet(
    channelId: string,
    content: string,
    filename: string,
    threadTs?: string,
    runId?: string
  ): Promise<void> {
    if (!this.client) throw new Error('slack_not_connected')
    const resolvedChannelId = await this.resolveChannelId(channelId)
    if (!resolvedChannelId) throw new Error('slack_channel_unresolved')
    await this.callSlack('files.upload', runId, threadTs, () =>
      this.client!.files.uploadV2({
        channel_id: resolvedChannelId,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        file_uploads: [
          {
            file: Buffer.from(content, 'utf8'),
            filename,
            title: filename,
          },
        ],
      })
    )
  }

  async editMessage(
    channelId: string,
    messageId: string,
    content: string,
    options?: SendMessageOptions
  ): Promise<void> {
    if (!this.client) throw new Error('slack_not_connected')

    const resolvedChannelId = await this.resolveChannelId(channelId)
    if (!resolvedChannelId) throw new Error('slack_channel_unresolved')

    await this.callSlack('chat.update', options?.runId, messageId, () =>
      this.client!.chat.update({
        channel: resolvedChannelId,
        ts: messageId,
        text: content,
        blocks: (options?.slackBlocks ?? []) as never,
      })
    )
  }

  private async callSlack<T>(
    op: 'chat.update' | 'chat.postMessage' | 'files.upload',
    runId: string | undefined,
    messageTs: string | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    let attempt = 0
    for (;;) {
      try {
        return await fn()
      } catch (err) {
        const code = slackErrorCode(err)
        const delayMs = rateLimitDelayMs(err)
        if ((code === 'ratelimited' || delayMs !== null) && attempt < 3) {
          attempt += 1
          await new Promise(resolve => setTimeout(resolve, delayMs ?? slackRetryAfterMs(err)))
          continue
        }
        console.error(
          JSON.stringify({
            level: 'error',
            msg: 'slack_api_error',
            taskId: runId ?? null,
            op,
            messageTs: messageTs ?? null,
            code,
          })
        )
        throw err
      }
    }
  }

  async sendEphemeral(channelId: string, userId: string, content: string): Promise<void> {
    if (!this.client) {
      console.warn('[Slack] Not connected, cannot send ephemeral message')
      return
    }
    try {
      await this.client.chat.postEphemeral({ channel: channelId, user: userId, text: content })
    } catch (error) {
      // Never let a failed notice break message processing.
      console.warn(
        `[Slack] Could not send ephemeral notice to ${userId} in ${channelId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
}

function rateLimitDelayMs(err: unknown): number | null {
  const candidates = [err]
  if (err && typeof err === 'object' && 'originalError' in err) {
    candidates.push((err as { originalError?: unknown }).originalError)
  }
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    const retryAfter = (candidate as { retryAfter?: unknown }).retryAfter
    if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
      return Math.min(5_000, Math.max(0, retryAfter * 1_000))
    }
    if (slackErrorCode(candidate) === 'ratelimited') return slackRetryAfterMs(candidate)
  }
  return null
}

function slackRetryAfterMs(err: unknown): number {
  if (
    err &&
    typeof err === 'object' &&
    typeof (err as { retryAfter?: unknown }).retryAfter === 'number'
  ) {
    return Math.min(5_000, Math.max(0, (err as { retryAfter: number }).retryAfter) * 1_000)
  }
  return 1_000
}
