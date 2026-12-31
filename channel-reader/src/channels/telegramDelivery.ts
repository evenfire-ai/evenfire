import { Bot, InputFile } from 'grammy'
import { config } from '../config'
import { logCaughtError } from '../safeLog'
import { Attachment, SendMessageOptions, TelegramInlineKeyboardButton } from '../types'
import { hardCutAt, sendPieces, splitMessage } from './textPieces'

/** The longest text Telegram takes in one message. */
export const TELEGRAM_MAX_LENGTH = 4096
const TELEGRAM_MAX_CAPTION_LENGTH = 1024

function approxDecodedBytes(base64: string): number {
  const len = base64.length
  if (len === 0) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor((len * 3) / 4) - padding
}

function splitCaptionAndRemainder(text: string): { caption: string; remainder: string } {
  if (text.length <= TELEGRAM_MAX_CAPTION_LENGTH) return { caption: text, remainder: '' }
  const cutAt = hardCutAt(text, TELEGRAM_MAX_CAPTION_LENGTH)
  return { caption: text.substring(0, cutAt), remainder: text.substring(cutAt).trimStart() }
}

function telegramInlineKeyboard(
  keyboard: TelegramInlineKeyboardButton[][] | undefined
): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined {
  if (!keyboard || keyboard.length === 0) return undefined
  const inline_keyboard = keyboard
    .map(row =>
      row
        .filter(button => button.text.trim() && button.callbackData.trim())
        .map(button => ({ text: button.text, callback_data: button.callbackData }))
    )
    .filter(row => row.length > 0)
  return inline_keyboard.length > 0 ? { inline_keyboard } : undefined
}

interface ReplyOptions {
  reply_parameters?: { message_id: number; allow_sending_without_reply: true }
}

/**
 * Answers `replyId`. When that message no longer exists, Telegram posts without the
 * quote instead of refusing: a deleted question must not lose its answer.
 */
function replyOptions(replyId: number | undefined): ReplyOptions {
  return replyId
    ? { reply_parameters: { message_id: replyId, allow_sending_without_reply: true } }
    : {}
}

function sendMessageOptions(
  replyId: number | undefined,
  options?: SendMessageOptions,
  includeInlineKeyboard = false
): ReplyOptions & {
  parse_mode?: 'HTML'
  reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
} {
  const replyMarkup = includeInlineKeyboard
    ? telegramInlineKeyboard(options?.telegramInlineKeyboard)
    : undefined
  return {
    ...replyOptions(replyId),
    ...(options?.parseMode === 'telegram-html' ? { parse_mode: 'HTML' as const } : {}),
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  }
}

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

export async function sendTelegramMessage(
  bot: Bot,
  channelId: string,
  content: string,
  replyToMessageId?: string,
  attachments?: Attachment[],
  options?: SendMessageOptions
): Promise<string | undefined> {
  const replyId = replyToMessageId ? parseInt(replyToMessageId, 10) : undefined
  // Every piece answers `replyId`; the first one carries the buttons.
  const postText = async (text: string, index: number): Promise<string> => {
    const sent = await bot.api.sendMessage(
      channelId,
      text,
      sendMessageOptions(replyId, options, index === 0)
    )
    return String(sent.message_id)
  }

  const validAttachments = config.enableResponseAttachments
    ? (attachments || [])
        .filter(a => a.kind === 'image' && a.mimeType === 'image/jpeg' && a.encoding === 'base64')
        .slice(0, config.attachmentMaxCount)
    : []

  if (validAttachments.length > 0) {
    const inputFiles: InputFile[] = []
    const captions: string[] = []
    for (const attachment of validAttachments) {
      const estimatedBytes = approxDecodedBytes(attachment.dataBase64)
      if (estimatedBytes > config.attachmentMaxBytes) {
        console.warn(
          `[Telegram] Skipping oversized attachment ${attachment.id} (${estimatedBytes} bytes)`
        )
        continue
      }

      try {
        const buffer = Buffer.from(attachment.dataBase64, 'base64')
        inputFiles.push(new InputFile(buffer, attachment.filename || `${attachment.id}.jpg`))
        captions.push(attachment.caption || '')
      } catch (err) {
        logCaughtError('warn', 'telegram_attachment_decode_failed', err, {
          attachmentId: attachment.id,
        })
      }
    }

    if (inputFiles.length > 0) {
      const baseCaption = content.trim() ? content.trim() : captions[0]
      const { caption, remainder } = splitCaptionAndRemainder(baseCaption || '')
      const firstPhoto = await bot.api.sendPhoto(channelId, inputFiles[0], {
        caption: caption || undefined,
        ...replyOptions(replyId),
      })
      const remainingPhotos = inputFiles.slice(1)
      if (remainingPhotos.length > 0) {
        await Promise.all(remainingPhotos.map(file => bot.api.sendPhoto(channelId, file)))
      }

      const trailingText = remainder.trim()
      if (trailingText) {
        // The caption already shows the start of the text.
        await sendPieces({
          channelType: 'telegram',
          pieces: splitMessage(trailingText, TELEGRAM_MAX_LENGTH),
          alreadySent: 1,
          post: async text => {
            const sent = await bot.api.sendMessage(
              channelId,
              text,
              sendMessageOptions(undefined, options)
            )
            return String(sent.message_id)
          },
        })
      }

      console.log(
        `[Telegram] Sent reply to channel ${channelId} (${inputFiles.length} image attachment(s))`
      )
      return String(firstPhoto.message_id)
    }
  }

  const documentAttachments = (attachments || [])
    .filter(
      attachment =>
        isAllowedWorkflowDocument(attachment) ||
        (config.enableResponseAttachments && isAllowedInternalGeneratedDocument(attachment))
    )
    .slice(0, config.attachmentMaxCount)

  if (documentAttachments.length > 0) {
    const textId =
      content && content.trim()
        ? await sendPieces({
            channelType: 'telegram',
            pieces: splitMessage(content, TELEGRAM_MAX_LENGTH),
            post: postText,
          })
        : undefined
    let firstDocumentId: string | undefined
    for (const attachment of documentAttachments) {
      const estimatedBytes = approxDecodedBytes(attachment.dataBase64)
      if (estimatedBytes > config.attachmentMaxBytes) {
        console.warn(
          `[Telegram] Skipping oversized document attachment ${attachment.id} (${estimatedBytes} bytes)`
        )
        continue
      }
      try {
        const filename = safeDocumentFilename(attachment.filename, `${attachment.id}.dat`)
        const buffer = Buffer.from(attachment.dataBase64, 'base64')
        const caption = attachment.caption || `${filename} (${buffer.byteLength} bytes)`
        const sent = await bot.api.sendDocument(channelId, new InputFile(buffer, filename), {
          caption: caption.slice(0, TELEGRAM_MAX_CAPTION_LENGTH),
          ...replyOptions(replyId),
        })
        firstDocumentId ??= String(sent.message_id)
      } catch (err) {
        logCaughtError('warn', 'telegram_attachment_upload_failed', err, {
          attachmentId: attachment.id,
        })
      }
    }
    if (firstDocumentId) {
      console.log(
        `[Telegram] Sent reply to channel ${channelId} (${documentAttachments.length} document attachment(s))`
      )
      return textId ?? firstDocumentId
    }
    if (textId) {
      await bot.api.sendMessage(channelId, 'Generated document attachments could not be delivered.')
      return textId
    }
  }

  const contentToSend =
    content && content.trim()
      ? content
      : validAttachments.length > 0
        ? 'Generated image attachments could not be delivered.'
        : documentAttachments.length > 0
          ? 'Generated document attachments could not be delivered.'
          : content
  if (!contentToSend) return

  const pieces = splitMessage(contentToSend, TELEGRAM_MAX_LENGTH)
  const firstId = await sendPieces({ channelType: 'telegram', pieces, post: postText })
  if (pieces.length > 1) {
    console.log(`[Telegram] Sent reply to channel ${channelId} (${pieces.length} parts)`)
  } else {
    console.log(`[Telegram] Sent reply to channel ${channelId}`)
  }
  return firstId
}
