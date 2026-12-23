import { config } from '../config'
import type { Attachment, ResumeFileAttachment, ResumeSourceMessage } from '../core/types'
import type { IncomingMessage } from '../server'
import { allowlistProviderIdentity, isExternalChannelType } from '../workflow/channelIdentity'

/**
 * #666 R4-M2 / #1640 X11 — what a cold restart needs from the suspended turn's
 * message, and nothing else. Each field is read after a restart:
 *
 * - `sender`, `channelType`, `channelId`, `threadId`: the approval binding, the
 *   workspace root, `session_search`, `cron_manage` ownership and the rpc scope.
 * - `replyThreadId` (`null` included): the workflow caller context's reply
 *   thread, rebuilt on a cold resume (#1640 R1-M3).
 * - `metadata.teamId`: rpc team scope and budget attribution.
 * - `content`: the provider-workflow access gate, the tool registry and the
 *   workflow intent checks.
 * - `senderName`, `readableContent`: the sender shown to the model, and the names
 *   the workflow intent checks take out of the saved text.
 * - `mentions`: what the mentions of that text are, shown to the model again.
 * - `channelConversation`: where the message was sent, shown to the model again.
 * - `hostRef`, `messageId`, `timestamp`: Host attribution and the pins' identity.
 * - `imageModel`: the visual model the turn was pinned to.
 * - `authorityV2`: the non-bearer binding needed to revalidate a resumed v2 action.
 * - `linkedUserId`, allowlisted `providerIdentity`, `channelAttachmentIds`:
 *   the identity scope a channel reconcile matches on a rehydrated approval,
 *   and retained channel attachment lookup (`X11`).
 * - file attachments (metadata) and `fileReferenceResolutions`: the version pins
 *   and attachment lines. Image attachments are dropped (their content lives in
 *   the frozen snapshot) and inline bytes (dataBase64) never persist.
 * - `locationReferenceResolutions`: the `referenced_folder` line, when a resume
 *   has no saved context and rebuilds the turn-context block.
 *
 * Everything else the channel delivered (the raw Slack, email or Telegram
 * payload in `metadata`, `traceContext`, the model piggyback) is not persisted:
 * an allowlist keeps a field added to the message later out of the durable row
 * until a restart actually needs it.
 */
export function sourceMessageForResume(
  message: IncomingMessage | undefined,
  opts?: { linkedUserId?: string }
): ResumeSourceMessage | undefined {
  if (!message) return undefined
  const files = message.attachments?.filter(attachment => attachment.kind === 'file') ?? []
  const teamId = message.metadata?.teamId
  const isExternalChannel = isExternalChannelType(message.channelType)
  const linkedUserId = isExternalChannel
    ? opts?.linkedUserId?.trim() || message.admittedLinkedUserId?.trim() || undefined
    : undefined
  const rawAllowlistedIdentity = isExternalChannel
    ? allowlistProviderIdentity(message.providerIdentity)
    : undefined
  const providerIdentity =
    rawAllowlistedIdentity && rawAllowlistedIdentity.medium === message.channelType
      ? rawAllowlistedIdentity
      : undefined
  const channelAttachmentIds =
    Array.isArray(message.channelAttachmentIds) && message.channelAttachmentIds.length > 0
      ? [...message.channelAttachmentIds]
      : undefined
  const attachmentIngestErrors =
    Array.isArray(message.attachmentIngestErrors) && message.attachmentIngestErrors.length > 0
      ? message.attachmentIngestErrors.slice(0, config.fileReferenceMaxCount).map(entry => ({
          filename: entry.filename,
          code: entry.code,
          message: entry.message,
        }))
      : undefined
  return {
    content: message.content,
    channelType: message.channelType,
    channelId: message.channelId,
    sender: message.sender,
    ...(message.senderName !== undefined ? { senderName: message.senderName } : {}),
    ...(message.readableContent !== undefined ? { readableContent: message.readableContent } : {}),
    ...(message.mentions !== undefined ? { mentions: message.mentions } : {}),
    ...(message.channelConversation !== undefined
      ? { channelConversation: message.channelConversation }
      : {}),
    timestamp: message.timestamp,
    messageId: message.messageId,
    hostRef: message.hostRef,
    ...(message.threadId !== undefined ? { threadId: message.threadId } : {}),
    ...(message.replyThreadId !== undefined ? { replyThreadId: message.replyThreadId } : {}),
    ...(typeof teamId === 'string' ? { metadata: { teamId } } : {}),
    ...(message.imageModel ? { imageModel: message.imageModel } : {}),
    ...(files.length ? { attachments: files.map(fileWithoutBytes) } : {}),
    ...(message.fileReferenceResolutions
      ? { fileReferenceResolutions: message.fileReferenceResolutions }
      : {}),
    ...(message.locationReferenceResolutions
      ? { locationReferenceResolutions: message.locationReferenceResolutions }
      : {}),
    ...(message.authorityV2 ? { authorityV2: message.authorityV2 } : {}),
    ...(linkedUserId ? { linkedUserId } : {}),
    ...(providerIdentity ? { providerIdentity } : {}),
    ...(channelAttachmentIds ? { channelAttachmentIds } : {}),
    ...(attachmentIngestErrors ? { attachmentIngestErrors } : {}),
  }
}

function fileWithoutBytes(attachment: Attachment): ResumeFileAttachment {
  const metadata: Partial<Attachment> = { ...attachment }
  delete metadata.dataBase64
  return metadata as ResumeFileAttachment
}
