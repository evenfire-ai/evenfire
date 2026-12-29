import { randomUUID } from 'node:crypto'
import * as path from 'node:path'
import { buildAttachmentFileReference, classifyBytes } from '@clerum/gfs-interaction-policy'
import type { StoreHandle } from '../core/conversation/persistence/__tests__/testHelpers'
import type { RetainedChannelAttachmentRow } from '../db/worker/protocol'
import {
  CHANNEL_ATTACHMENT_STORE_SUBDIR,
  type ChannelAttachmentPutResult,
  type ChannelAttachmentStore,
  normalizeChannelFilename,
  validateStrictChannelImageContainer,
} from '../internalTools/channelAttachmentStore'
import { resolveCanonicalSessionKey } from '../session'

/**
 * Test-only helper calling the real `ChannelAttachmentStore.putStream` API
 * (replaces removed production `putBuffer` method per BR-T5).
 */
export async function putTestBuffer(
  store: ChannelAttachmentStore,
  input: {
    bytes: Buffer | Uint8Array
    linkedUserId: string
    maxBytes?: number
    attachmentId?: string
  }
): Promise<ChannelAttachmentPutResult> {
  const buf = Buffer.isBuffer(input.bytes)
    ? input.bytes
    : Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength)
  async function* singleChunk() {
    if (buf.length > 0) yield buf
  }
  return store.putStream({
    stream: singleChunk(),
    linkedUserId: input.linkedUserId,
    declaredBytes: buf.length,
    maxBytes: input.maxBytes,
    attachmentId: input.attachmentId,
  })
}

/**
 * Derive the host-owned channel attachment storage directory from the exported
 * `CHANNEL_ATTACHMENT_STORE_SUBDIR` constant (replaces removed `getStoreDir()` per BR-T5).
 */
export function channelAttachmentStoreDir(hostWorkspaceRoot: string): string {
  return path.join(path.resolve(hostWorkspaceRoot), CHANNEL_ATTACHMENT_STORE_SUBDIR)
}

/**
 * Retain a channel attachment the way ingest does: bytes through the real
 * store, the file reference from the shared policy builder, and the row in the
 * SQLite conversation store.
 */
export async function seedAttachment(params: {
  store: ChannelAttachmentStore
  storeHandle: StoreHandle
  bytes: Buffer
  filename: string
  declaredMediaType: string
  sender?: string
  channelId?: string
  linkedUserId?: string
  expiresAtEpoch?: number
}): Promise<{ attachmentId: string; storageRelPath: string; sessionKey: string }> {
  const sender = params.sender ?? 'tg-user-1'
  const channelId = params.channelId ?? 'chat-gfs'
  const linkedUserId = params.linkedUserId ?? 'linked-user-a'
  // The session of a turn that arrives through the CommunicationChannel
  // channels/tg, the target the save tests' turn identity carries.
  const sessionKey = resolveCanonicalSessionKey({
    sender,
    channelType: 'telegram',
    channelId,
    providerIdentity: {
      providerTarget: {
        hostRef: 'ns/host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'tg',
      },
    },
  })
  const put = await putTestBuffer(params.store, { bytes: params.bytes, linkedUserId })
  const classification = classifyBytes({
    bytes: params.bytes,
    totalByteLength: params.bytes.length,
    declaredMediaType: params.declaredMediaType,
    filename: params.filename,
  })
  const name = normalizeChannelFilename(
    params.filename,
    classification.class,
    put.attachmentId.slice(0, 8)
  )
  const ref = buildAttachmentFileReference({
    attachmentId: put.attachmentId,
    messageId: `msg-${randomUUID().slice(0, 8)}`,
    name,
    declaredMediaType: params.declaredMediaType,
    byteLength: put.byteLength,
    digestHex: put.sha256,
    classification,
  })
  if (!ref.ok) throw new Error(ref.message)

  const isImg = classification.class === 'png' || classification.class === 'jpeg'
  const framing = isImg
    ? validateStrictChannelImageContainer(params.bytes, classification.class)
    : { width: null, height: null, visualValid: false }

  const now = Math.floor(Date.now() / 1000)
  const row: RetainedChannelAttachmentRow = {
    attachment_id: put.attachmentId,
    session_key: sessionKey,
    linked_user_id: linkedUserId,
    provider_event_id: `evt-${randomUUID().slice(0, 8)}`,
    provider_attachment_id: `patt-${randomUUID().slice(0, 8)}`,
    storage_rel_path: put.storageRelPath,
    sha256: put.sha256,
    byte_length: put.byteLength,
    file_reference_json: JSON.stringify(ref.value),
    width: framing.width,
    height: framing.height,
    visual_valid: framing.visualValid ? 1 : 0,
    created_at: now,
    expires_at: params.expiresAtEpoch ?? now + 86_400,
    status: 'ready',
  }
  await params.storeHandle.store.insertChannelAttachment!(row)
  return { attachmentId: put.attachmentId, storageRelPath: put.storageRelPath, sessionKey }
}
