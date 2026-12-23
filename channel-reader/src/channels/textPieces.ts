import { logCaughtError } from '../safeLog'
import type { ChannelAdapter } from '../types'

/** Posted after the pieces of a text that could be sent, when a later one could not. */
export const REST_NOT_SENT_NOTICE = '⚠️ The rest of this message could not be sent.'

/** Where to cut `text` at `maxLength` or one before it, so that no surrogate pair is split. */
export function hardCutAt(text: string, maxLength: number): number {
  const before = text.charCodeAt(maxLength - 1)
  const after = text.charCodeAt(maxLength)
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
  return splitsPair ? maxLength - 1 : maxLength
}

/**
 * The messages that carry `text` when one message takes at most `maxLength` (2 or
 * more) UTF-16 code units. A longer text is cut at the last line break that fits,
 * else at the last space, else at the limit; white space at a cut and at the start
 * is dropped. The list is never empty: a text of white space only is one piece, as
 * it came.
 */
export function splitMessage(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text]

  let remaining = text.trimStart()
  if (!remaining) return [text]
  const pieces: string[] = []

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf('\n', maxLength)
    if (splitAt <= 0) splitAt = remaining.lastIndexOf(' ', maxLength)
    if (splitAt <= 0) splitAt = hardCutAt(remaining, maxLength)

    pieces.push(remaining.substring(0, splitAt))
    remaining = remaining.substring(splitAt).trimStart()
  }
  if (remaining) pieces.push(remaining)

  return pieces
}

/**
 * Post the pieces of one text in order, each after the provider took the one
 * before it, and return the id of the first. A failure of the first piece rejects,
 * so the caller can try the text again; a provider that took that piece but answered
 * too late then shows it twice. A later failure does not reject: another try would
 * repeat the pieces already shown, so REST_NOT_SENT_NOTICE follows them.
 *
 * `post` gets the position of the piece, and `pieces.length` for the notice.
 * `alreadySent` counts what the provider took of the same text before this call,
 * such as the caption of a photo.
 */
export async function sendPieces(params: {
  channelType: ChannelAdapter['channelType']
  pieces: readonly string[]
  post: (text: string, index: number) => Promise<string | undefined>
  alreadySent?: number
}): Promise<string | undefined> {
  const { channelType, pieces, post, alreadySent = 0 } = params
  let firstId: string | undefined
  for (const [index, piece] of pieces.entries()) {
    try {
      const id = await post(piece, index)
      if (index === 0) firstId = id
    } catch (err) {
      const piecesSent = alreadySent + index
      if (piecesSent === 0) throw err
      logCaughtError('error', 'message_incomplete', err, {
        channelType,
        piecesSent,
        piecesTotal: alreadySent + pieces.length,
      })
      try {
        await post(REST_NOT_SENT_NOTICE, pieces.length)
      } catch (noticeErr) {
        logCaughtError('error', 'message_incomplete_notice_failed', noticeErr, { channelType })
      }
      return firstId
    }
  }
  return firstId
}
