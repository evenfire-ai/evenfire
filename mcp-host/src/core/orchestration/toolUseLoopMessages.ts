import {
  GFS_TOOL_RESULT_IMAGE_TEXT,
  TOOL_RESULT_IMAGE_TEXT,
} from '../../visualInput/messageProjection'
import type { RequestImageUsage } from '../interfaces'
import {
  isInternalGeneratedArtifactAttachment,
  isInternalGeneratedArtifactSourceTool,
} from '../tools/generatedArtifactAttachments'
import type { Attachment, ChatMessage, MessageContentPart, ToolResult } from '../types'

/**
 * A `role: 'user'` message the loop injects itself (a recovery prompt or a
 * controller nudge). It does not start a user turn, so turn-scoped passes such
 * as the C17 attachment page collapse skip it when they look for the latest
 * user message. The flag is internal: the LLM drivers map message fields
 * explicitly, so it never reaches a provider, and it survives the JSON approval
 * context snapshot.
 */
export type LoopInjectedMessage = ChatMessage & { loopInjected: true }

export function loopInjectedUserMessage(content: string): LoopInjectedMessage {
  return { role: 'user', content, loopInjected: true }
}

export function markLoopInjected(message: ChatMessage): LoopInjectedMessage {
  return { ...message, loopInjected: true }
}

export function isLoopInjectedMessage(message: ChatMessage): boolean {
  return (message as Partial<LoopInjectedMessage>).loopInjected === true
}

/** The helper spawn tool. Its result may carry generator files made by helpers. */
export const SPAWN_AGENT_TOOL_NAME = 'clerum__spawn_agent'

function shouldCollectAttachment(result: ToolResult, attachment: Attachment): boolean {
  if (result.is_error || attachment.visualSource?.kind === 'gfs') return false
  if (result.name === SPAWN_AGENT_TOOL_NAME) {
    return isInternalGeneratedArtifactAttachment(attachment)
  }
  if (attachment.kind === 'image') return true
  if (attachment.kind !== 'file') return false
  if (attachment.sourceTool === 'workflow_result') return result.name === 'workflow_result'
  if (!isInternalGeneratedArtifactAttachment(attachment)) return false
  return result.name === attachment.sourceTool && isInternalGeneratedArtifactSourceTool(result.name)
}

function attachmentDedupKey(attachment: Attachment): string {
  return [
    attachment.kind,
    attachment.lane ?? '',
    attachment.sourceTool ?? '',
    attachment.filename ?? '',
    attachment.mimeType,
    attachment.artifactFormat ?? '',
    attachment.producer ?? '',
    attachment.encoding,
    attachment.dataBase64,
  ].join('\u0000')
}

function appendCollectedAttachment(
  collectedAttachments: Attachment[],
  attachment: Attachment
): boolean {
  const key = attachmentDedupKey(attachment)
  if (collectedAttachments.some(existing => attachmentDedupKey(existing) === key)) return false
  collectedAttachments.push(attachment)
  return true
}

/** Reuse the same provenance and deduplication rules for interrupted work. */
export function collectToolAttachments(
  results: ToolResult[],
  collected: Attachment[]
): Attachment[] {
  const added: Attachment[] = []
  for (const result of results) {
    for (const attachment of result.attachments ?? []) {
      if (
        shouldCollectAttachment(result, attachment) &&
        appendCollectedAttachment(collected, attachment)
      )
        added.push(attachment)
    }
  }
  return added
}

/**
 * Wire-eligible images of ONE tool result, with their provenance.
 *
 * Deduplication deliberately differs from the UI collection above: the
 * user-facing attachment list collapses identical bytes across iterations,
 * while the model must see every distinct tool call that produced a frame. Two
 * calls returning the same bytes can yield two parts with different sources.
 * The default loop keeps the historical collection view; source binding is
 * explicitly enabled by the transport capabilities of the configured chain.
 */
function collectVisualImageParts(
  result: ToolResult,
  seen: Set<string>,
  legacyRetained: Set<Attachment>,
  preserveSourceIdentity: boolean
): MessageContentPart[] {
  const parts: MessageContentPart[] = []
  for (const attachment of result.attachments ?? []) {
    if (!shouldCollectAttachment(result, attachment)) continue
    if (attachment.kind !== 'image') continue
    const mimeType = attachment.mimeType
    if (mimeType !== 'image/jpeg' && mimeType !== 'image/png') continue
    // Consume membership once: an array can repeat the same attachment object.
    const retained = legacyRetained.delete(attachment)
    if (!retained && !preserveSourceIdentity) continue
    const key = `${result.tool_call_id}\u0000${attachment.id}\u0000${mimeType}\u0000${attachment.dataBase64}`
    // Keep every frame the original collection retained (including distinct
    // filenames/lanes); source dedup must not narrow that legacy view.
    if (seen.has(key) && !retained) continue
    seen.add(key)
    parts.push({
      type: 'image',
      mimeType,
      data: attachment.dataBase64,
      source: { kind: 'tool', attachmentId: attachment.id, toolCallId: result.tool_call_id },
      ...(attachment.width === undefined ? {} : { width: attachment.width }),
      ...(attachment.height === undefined ? {} : { height: attachment.height }),
      ...(!retained ? { sourceIdentityOnly: true as const } : {}),
    })
  }
  return parts
}

export function mergeCollectedAttachments(
  collected: Attachment[],
  attachments: Attachment[]
): void {
  for (const attachment of attachments) appendCollectedAttachment(collected, attachment)
}

function sameImage(left: MessageContentPart, right: MessageContentPart): boolean {
  return (
    left.type === 'image' &&
    right.type === 'image' &&
    left.mimeType === right.mimeType &&
    left.data === right.data &&
    left.source?.kind === 'gfs' &&
    right.source?.kind === 'gfs' &&
    left.source.gfsUri === right.source.gfsUri &&
    left.source.version === right.source.version
  )
}

function imagePart(attachment: Attachment, toolCallId: string): MessageContentPart | null {
  if (
    attachment.kind !== 'image' ||
    (attachment.mimeType !== 'image/jpeg' && attachment.mimeType !== 'image/png')
  )
    return null
  return {
    type: 'image',
    mimeType: attachment.mimeType,
    data: attachment.dataBase64,
    ...(attachment.width === undefined ? {} : { width: attachment.width }),
    ...(attachment.height === undefined ? {} : { height: attachment.height }),
    ...(attachment.visualSource
      ? { source: { ...attachment.visualSource, attachmentId: attachment.id, toolCallId } }
      : {}),
  }
}

/**
 * The images the next model request will carry: every image part already in
 * `messages`, plus every PNG/JPEG image of the successful `toolResults` that
 * `appendToolResults` has not added yet. Counts each occurrence, so repeated
 * bytes and parts an adapter later withholds are included: it never reports
 * fewer images than the request holds.
 */
export function requestImageUsage(
  messages: ChatMessage[],
  toolResults: ToolResult[]
): RequestImageUsage {
  let images = 0
  let bytes = 0
  let maxSide = 0
  const add = (data: string, width: number | undefined, height: number | undefined): void => {
    images += 1
    bytes += Buffer.byteLength(data, 'base64')
    maxSide = Math.max(
      maxSide,
      width === undefined || height === undefined ? Infinity : Math.max(width, height)
    )
  }
  for (const message of messages) {
    for (const part of message.contentParts ?? []) {
      if (part.type === 'image') add(part.data, part.width, part.height)
    }
  }
  for (const result of toolResults) {
    if (result.is_error) continue
    for (const attachment of result.attachments ?? []) {
      if (!imagePart(attachment, result.tool_call_id)) continue
      add(attachment.dataBase64, attachment.width, attachment.height)
    }
  }
  return { images, bytes, maxSide }
}

export function appendToolResults(
  messages: ChatMessage[],
  toolResults: ToolResult[],
  collectedAttachments: Attachment[],
  preserveSourceIdentity = false
): void {
  const pendingImages: MessageContentPart[] = []
  const existingParts = messages.flatMap(message => message.contentParts ?? [])
  const seenVisuals = new Set<string>()
  if (preserveSourceIdentity) {
    for (const message of messages) {
      for (const part of message.contentParts ?? []) {
        if (part.type !== 'image' || part.source?.kind !== 'tool') continue
        seenVisuals.add(
          `${part.source.toolCallId}\u0000${part.source.attachmentId}\u0000${part.mimeType}\u0000${part.data}`
        )
      }
    }
  }
  const prospectiveCollected = [...collectedAttachments]
  const regularImagesByResult = toolResults.map(result => {
    const retained = new Set(collectToolAttachments([result], prospectiveCollected))
    return collectVisualImageParts(result, seenVisuals, retained, preserveSourceIdentity)
  })
  for (const [index, tr] of toolResults.entries()) {
    // The UI collection keeps its cross-iteration dedup contract; the visual
    // parts are collected independently so a repeated frame still carries the
    // tool call that produced THIS instance.
    collectToolAttachments([tr], collectedAttachments)
    pendingImages.push(...regularImagesByResult[index])
    if (!tr.is_error) {
      for (const attachment of tr.attachments ?? []) {
        if (attachment.visualSource?.kind !== 'gfs') continue
        const part = imagePart(attachment, tr.tool_call_id)
        if (
          !part ||
          [...existingParts, ...pendingImages].some(existing => sameImage(existing, part))
        )
          continue
        pendingImages.push(part)
      }
    }
    messages.push({
      role: 'tool',
      content: tr.content,
      tool_call_id: tr.tool_call_id,
      name: tr.name,
      // T1.5 — propagate the lateral field so the IronClaw snapshot taken at
      // suspend time naturally carries it (P0-002 Opción D).
      spillover_ref: tr.spillover_ref,
    })
  }

  if (pendingImages.length > 0) {
    const imageText = pendingImages.some(
      part => part.type === 'image' && part.source?.kind === 'gfs'
    )
      ? GFS_TOOL_RESULT_IMAGE_TEXT
      : TOOL_RESULT_IMAGE_TEXT
    messages.push({
      role: 'user',
      content: imageText,
      // #654 — the parts below came from tool results, not from the user. The
      // adapter withholds them (and says so in `content`) when the model has no
      // affirmative image-input evidence, instead of failing the whole turn.
      imageOrigin: 'tool_result',
      contentParts: [
        {
          type: 'text',
          text: imageText,
          ...(pendingImages.every(part => part.sourceIdentityOnly)
            ? { sourceIdentityOnly: true as const }
            : {}),
        },
        ...pendingImages,
      ],
    })
  }
}

/**
 * The batch results a resume appends after its frozen messages. A suspension
 * inside a resumed turn freezes messages that already hold the earlier batch;
 * when the turn has attachments, its `completed_results` keep that batch too,
 * to carry the attachments through a cold restart. Appending those again
 * would add tool results that answer no open call (independent review round
 * 2, P1). They carry `answeredInSnapshot`, since a tool-call id cannot tell
 * the batches apart: ids can repeat across responses, as in histories stored
 * before the Vertex driver minted random ids (round 3, A-1). Approvals saved
 * before that mark existed still go through the id filter, which separates
 * batches only when ids stay unique across responses.
 * A pre-mark row whose ids restart still appends the earlier batch (round 4,
 * A-4), the same as before the mark.
 */
export function unansweredBatchResults(
  snapshot: ChatMessage[],
  results: ToolResult[]
): ToolResult[] {
  const current = results.filter(result => result.answeredInSnapshot !== true)
  let callIndex = snapshot.length - 1
  while (callIndex >= 0) {
    const message = snapshot[callIndex]!
    if (message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0) break
    callIndex -= 1
  }
  if (callIndex < 0) return current
  const open = new Set(snapshot[callIndex]!.tool_calls!.map(call => call.id))
  for (const message of snapshot.slice(callIndex + 1)) {
    if (message.role === 'tool' && message.tool_call_id) open.delete(message.tool_call_id)
  }
  return current.filter(result => open.has(result.tool_call_id))
}
