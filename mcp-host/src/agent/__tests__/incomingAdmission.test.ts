/**
 * Issue #654 — the admission gate, tested directly.
 *
 * Every refusal here costs the user their turn, and every acceptance pins the
 * model the task will actually run on, so each case asserts BOTH the envelope
 * the caller receives and the witness that the path really ran (the dispatch,
 * the resolver call, or the structured log line the branch had to emit).
 */
import { type Mock, afterEach, describe, expect, it, vi } from 'vitest'
import { SqliteError } from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type FileReferenceV1,
  buildGfsFileReference,
  classifyBytes,
} from '@clerum/gfs-interaction-policy'
import type { ApprovalConfigSnapshot, ApprovalMode } from '../../core/approval/approvalMode'
import { approvalLogId } from '../../core/approval/grantMemory'
import { ConversationManager } from '../../core/conversation/conversation'
import { InMemoryConversationStore } from '../../core/conversation/conversationStore'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../core/conversation/persistence/__tests__/testHelpers'
import { FileAttachmentErrorCode, LlmErrorCode } from '../../core/errors'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import { ConversationState } from '../../core/types'
import { logger } from '../../logger'
import type { IncomingMessage, MessageResponse, SetModelResult } from '../../server/types'
import { serializeSessionKey } from '../../session'
import { type IncomingAdmissionDeps, createIncomingAdmission } from '../incomingAdmission'
import { applySessionModelSelection } from '../sessionModelSelection'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CURATED_SUPPORTED = {
  state: 'supported',
  evidence: {
    source: 'curated',
    reference: 'https://docs.z.ai/guides/vlm/glm-5.3-flash',
    checkedAt: '2026-09-16T00:00:00Z',
  },
}

function imageAttachment() {
  return {
    id: 'image-1',
    kind: 'image' as const,
    mimeType: 'image/png' as const,
    encoding: 'base64' as const,
    dataBase64: PNG_SIGNATURE.toString('base64'),
  }
}

function message(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    content: 'look at this',
    channelType: 'rpc',
    channelId: 'agent-1',
    sender: 'user-1',
    timestamp: '2026-09-17T10:00:00Z',
    messageId: 'msg-1',
    hostRef: 'host-1',
    threadId: 'chat-1',
    ...overrides,
  }
}

function imageMessage(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return message({ attachments: [imageAttachment()], ...overrides })
}

/** The spies are read back OFF the resolved deps, never off the defaults, so a
 *  test that overrides a dependency still asserts against the function the gate
 *  actually called. Asserting on a replaced default would make every witness
 *  vacuously report zero calls. */
type Spies = {
  dispatch: Mock<IncomingAdmissionDeps['dispatch']>
  resolveImageInput: Mock<IncomingAdmissionDeps['resolveImageInput']>
  applySessionModelSelection: Mock<IncomingAdmissionDeps['applySessionModelSelection']>
  resolveTaskModel: Mock<IncomingAdmissionDeps['resolveTaskModel']>
  info: Mock<IncomingAdmissionDeps['logger']['info']>
  warn: Mock<IncomingAdmissionDeps['logger']['warn']>
}

function makeAdmission(
  overrides: Partial<IncomingAdmissionDeps> & {
    getConversationManager?: () => ConversationManager
    approvalSnapshot?: () => ApprovalConfigSnapshot
  } = {}
): {
  admit: ReturnType<typeof createIncomingAdmission>
  spies: Spies
} {
  const logger = {
    info: vi.fn<IncomingAdmissionDeps['logger']['info']>(),
    warn: vi.fn<IncomingAdmissionDeps['logger']['warn']>(),
  }
  const deps: IncomingAdmissionDeps = {
    limits: { maxCount: 4, maxBytes: 1_000_000, maxFileBytes: 1_000_000 },
    queueReady: () => true,
    degradedReason: () => null,
    hostProvider: () => 'zai',
    getConversationByKey: async () => ({ modelSelections: { zai: 'glm-5.3-flash' } }),
    resolveTaskModel: vi.fn<IncomingAdmissionDeps['resolveTaskModel']>(() => ({
      provider: { getProviderType: () => 'zai' },
      model: 'glm-5.3-flash',
    })),
    resolveImageInput: vi.fn<IncomingAdmissionDeps['resolveImageInput']>(() => ({
      capability: CURATED_SUPPORTED,
    })),
    applySessionModelSelection: vi.fn<IncomingAdmissionDeps['applySessionModelSelection']>(),
    dispatch: vi.fn<IncomingAdmissionDeps['dispatch']>(() => ({
      success: true,
      taskId: 't-1',
      status: 'pending',
    })),
    fileReferenceGfs: () => ({ status: 'unsupported' }),
    logger,
    approvalSnapshot: () => ({ effective: undefined, hostSpec: undefined, hostLoaded: false }),
    ...overrides,
  }
  const spies: Spies = {
    dispatch: deps.dispatch as Spies['dispatch'],
    resolveImageInput: deps.resolveImageInput as Spies['resolveImageInput'],
    applySessionModelSelection:
      deps.applySessionModelSelection as Spies['applySessionModelSelection'],
    resolveTaskModel: deps.resolveTaskModel as Spies['resolveTaskModel'],
    info: deps.logger.info as Spies['info'],
    warn: deps.logger.warn as Spies['warn'],
  }
  return { admit: createIncomingAdmission(deps), spies }
}

function refusalLogs(spies: Spies): Record<string, unknown>[] {
  return spies.info.mock.calls
    .map(call => call[0] as Record<string, unknown>)
    .filter(fields => fields.event === 'message_image_refused')
}

describe('#654 incoming admission gate', () => {
  it('passes a text-only message through with a caller-supplied imageModel cleared', async () => {
    const { admit, spies } = makeAdmission()

    // The caller claims a visual execution identity; only the gate may set one.
    const response = await admit(message({ imageModel: { provider: 'zai', model: 'spoofed' } }))

    expect(response).toMatchObject({ success: true, taskId: 't-1' })
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    const dispatched = spies.dispatch.mock.calls[0][0]
    expect(dispatched.content).toBe('look at this')
    expect(dispatched).toHaveProperty('imageModel', undefined)
    // A text turn never consults the image catalog: the guard is a no-op here.
    expect(spies.resolveImageInput).not.toHaveBeenCalled()
  })

  it('refuses an image on an unverified pair with LLM_IMAGE_INPUT_UNKNOWN and logs message_image_refused', async () => {
    const { admit, spies } = makeAdmission({
      resolveImageInput: vi.fn(() => ({ capability: { state: 'unknown' } })),
    })

    const response = await admit(imageMessage())

    expect(response).toMatchObject({
      success: false,
      error: { code: 'LLM_IMAGE_INPUT_UNKNOWN', retryable: false, provider: 'zai' },
    })
    expect(spies.dispatch).toHaveBeenCalledTimes(0)
    // Witness: the catalog WAS consulted and the refusal WAS recorded, so the
    // zero dispatch above is a decision and not an unreached branch.
    expect(refusalLogs(spies)).toEqual([
      expect.objectContaining({
        event: 'message_image_refused',
        reason: 'model_unknown',
        provider: 'zai',
        model: 'glm-5.3-flash',
        code: 'LLM_IMAGE_INPUT_UNKNOWN',
      }),
    ])
  })

  it('refuses a Codex image when the catalog has no row for the model', async () => {
    const { admit, spies } = makeAdmission({
      hostProvider: () => 'codex-subscription',
      resolveTaskModel: vi.fn(() => ({
        provider: { getProviderType: () => 'codex-subscription' },
        model: 'gpt-5.6-luna',
      })),
      resolveImageInput: vi.fn(() => undefined),
    })

    const response = await admit(imageMessage())

    expect(response).toMatchObject({
      success: false,
      error: { code: 'LLM_IMAGE_INPUT_UNKNOWN', retryable: false, provider: 'codex-subscription' },
    })
    expect(spies.resolveImageInput).toHaveBeenCalledWith('codex-subscription', 'gpt-5.6-luna')
    expect(spies.dispatch).toHaveBeenCalledTimes(0)
    expect(refusalLogs(spies)).toEqual([
      expect.objectContaining({
        event: 'message_image_refused',
        reason: 'model_unknown',
        provider: 'codex-subscription',
        model: 'gpt-5.6-luna',
        code: 'LLM_IMAGE_INPUT_UNKNOWN',
      }),
    ])
  })

  it('admits a Codex image when the live catalog has no imageInput field', async () => {
    const { admit, spies } = makeAdmission({
      hostProvider: () => 'codex-subscription',
      resolveTaskModel: vi.fn(() => ({
        provider: { getProviderType: () => 'codex-subscription' },
        model: 'gpt-5.6-luna',
      })),
      resolveImageInput: vi.fn(() => ({})),
    })

    const response = await admit(imageMessage())

    expect(response).toMatchObject({ success: true, taskId: 't-1' })
    expect(spies.resolveImageInput).toHaveBeenCalledWith('codex-subscription', 'gpt-5.6-luna')
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    expect(refusalLogs(spies)).toHaveLength(0)
  })

  it('refuses an OpenAI image when the live catalog has no imageInput field', async () => {
    const { admit, spies } = makeAdmission({
      hostProvider: () => 'openai',
      resolveTaskModel: vi.fn(() => ({
        provider: { getProviderType: () => 'openai' },
        model: 'gpt-6',
      })),
      resolveImageInput: vi.fn(() => ({})),
    })

    const response = await admit(imageMessage())

    expect(response).toMatchObject({
      success: false,
      error: { code: 'LLM_IMAGE_INPUT_UNKNOWN', retryable: false, provider: 'openai' },
    })
    expect(spies.dispatch).toHaveBeenCalledTimes(0)
  })

  it('admits an image on a supported pair and pins imageModel to the served pair', async () => {
    const { admit, spies } = makeAdmission()

    const response = await admit(imageMessage())

    expect(response).toMatchObject({ success: true, taskId: 't-1' })
    expect(spies.resolveImageInput).toHaveBeenCalledWith('zai', 'glm-5.3-flash')
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    expect(spies.dispatch.mock.calls[0][0]).toMatchObject({
      imageModel: { provider: 'zai', model: 'glm-5.3-flash' },
    })
    expect(refusalLogs(spies)).toHaveLength(0)
  })

  it('refuses an image when no task model can be resolved', async () => {
    const { admit, spies } = makeAdmission({ resolveTaskModel: vi.fn(() => null) })

    const response = await admit(imageMessage())

    expect(response).toMatchObject({
      success: false,
      error: { code: 'LLM_IMAGE_INPUT_UNKNOWN', retryable: false },
    })
    expect(spies.dispatch).toHaveBeenCalledTimes(0)
    expect(refusalLogs(spies)).toEqual([expect.objectContaining({ reason: 'no_model' })])
  })

  it('answers a piggybacked CAS conflict with LLM_MODEL_SELECTION_CONFLICT and the winning revision', async () => {
    const applied: SetModelResult = {
      ok: false,
      reason: 'model_selection_conflict',
      provider: 'zai',
      model: 'glm-5.3-flash',
      modelSelectionRevision: 7,
    }
    const { admit, spies } = makeAdmission({
      applySessionModelSelection: vi.fn(async () => applied),
    })

    const response = await admit(
      imageMessage({ model: 'glm-5.3-flash', modelSelectionRevision: 3 })
    )

    expect(response).toMatchObject({
      success: false,
      modelSelectionRevision: 7,
      error: { code: 'LLM_MODEL_SELECTION_CONFLICT', retryable: true, provider: 'zai' },
    })
    // Witness: the CAS really ran, with the revision the client sent.
    expect(spies.applySessionModelSelection).toHaveBeenCalledWith(
      'user-1',
      'agent-1',
      'chat-1',
      'glm-5.3-flash',
      3,
      { skipWriteWhenEffective: true }
    )
    expect(spies.dispatch).toHaveBeenCalledTimes(0)
  })

  it('acknowledges an applied piggybacked selection with its revision (H1)', async () => {
    const applySessionModelSelection = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        provider: 'zai',
        model: 'glm-5.3-flash',
        modelSelectionRevision: 4,
      })
      .mockResolvedValueOnce({
        ok: true,
        provider: 'zai',
        model: 'glm-5.3-flash',
        modelSelectionRevision: 5,
      })
    const { admit, spies } = makeAdmission({ applySessionModelSelection })

    const first = await admit(imageMessage({ model: 'glm-5.3-flash', modelSelectionRevision: 3 }))
    // The client adopts the acknowledged revision and sends it as the next CAS
    // base — which is the whole point: without the ack it would still hold 3.
    const second = await admit(
      imageMessage({
        messageId: 'msg-2',
        model: 'glm-5.3-flash',
        modelSelectionRevision: (first as MessageResponse).modelSelectionRevision,
      })
    )

    expect(first).toMatchObject({ success: true, modelSelectionRevision: 4 })
    expect(second).toMatchObject({ success: true, modelSelectionRevision: 5 })
    expect(applySessionModelSelection.mock.calls[1][4]).toBe(4)
    expect(spies.dispatch).toHaveBeenCalledTimes(2)
  })

  it('rejects an invalid revision with a conflict code and no revision', async () => {
    const { admit, spies } = makeAdmission()

    const response = await admit(
      imageMessage({ model: 'glm-5.3-flash', modelSelectionRevision: -1 })
    )

    expect(response).toMatchObject({
      success: false,
      error: { code: 'LLM_MODEL_SELECTION_CONFLICT', retryable: true },
    })
    // No revision to adopt: the client must re-read the current selection.
    expect('modelSelectionRevision' in response).toBe(false)
    expect(spies.applySessionModelSelection).toHaveBeenCalledTimes(0)
    expect(spies.dispatch).toHaveBeenCalledTimes(0)
    expect(refusalLogs(spies)).toEqual([expect.objectContaining({ reason: 'invalid_revision' })])
  })

  it('reports a disallowed piggybacked model with LLM_MODEL_NOT_ALLOWED', async () => {
    const { admit, spies } = makeAdmission({
      applySessionModelSelection: vi.fn(async () => ({
        ok: false as const,
        reason: 'model_not_allowed' as const,
        provider: 'zai',
        model: 'glm-5.3-flash',
      })),
    })

    const response = await admit(imageMessage({ model: 'glm-5.3-flash' }))

    expect(response).toMatchObject({
      success: false,
      error: { code: 'LLM_MODEL_NOT_ALLOWED', retryable: false, provider: 'zai' },
    })
    expect('modelSelectionRevision' in response).toBe(false)
    expect(spies.dispatch).toHaveBeenCalledTimes(0)
    expect(refusalLogs(spies)).toEqual([
      expect.objectContaining({ reason: 'model_not_allowed', code: 'LLM_MODEL_NOT_ALLOWED' }),
    ])
  })

  it('ignores a piggybacked model on a text-only send and acknowledges without a revision (L8)', async () => {
    const { admit, spies } = makeAdmission({
      applySessionModelSelection: vi.fn(async () => ({
        ok: false as const,
        reason: 'model_not_allowed' as const,
        provider: 'zai',
        model: 'glm-5.3-flash',
      })),
    })

    const response = await admit(message({ model: 'glm-5.3-flash' }))

    // Fail-OPEN on the message: a rejected selection never drops the turn.
    expect(response).toMatchObject({ success: true, taskId: 't-1' })
    expect('modelSelectionRevision' in response).toBe(false)
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    expect(spies.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'message_model_ignored', reason: 'model_not_allowed' }),
      'Host runtime event'
    )
  })
})

describe('#666 file attachments at admission', () => {
  const NOTES = Buffer.from('# Notes\n\nSENTINEL-666\n', 'utf8')
  const UNSUPPORTED = { state: 'unsupported', evidence: CURATED_SUPPORTED.evidence }

  function fileAttachment() {
    return {
      id: 'file-1',
      kind: 'file' as const,
      mimeType: 'text/markdown',
      detectedMediaType: 'text/markdown',
      encoding: 'base64' as const,
      dataBase64: NOTES.toString('base64'),
      filename: 'secret-plan.md',
      sizeBytes: NOTES.length,
      digest: {
        algorithm: 'sha256' as const,
        hex: createHash('sha256').update(NOTES).digest('hex'),
      },
    }
  }
  // The wire shape is wider than the Host's `Attachment`; the gate validates it.
  const fileMessage = (overrides: Partial<IncomingMessage> = {}) =>
    message({ attachments: [fileAttachment() as never], ...overrides })

  const admittedLogs = (spies: Spies) =>
    spies.info.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .filter(fields => fields.event === 'attachment_admitted')

  it('dispatches a file-only message on a model that cannot read images', async () => {
    const { admit, spies } = makeAdmission({
      resolveImageInput: vi.fn(() => ({ capability: UNSUPPORTED })),
    })

    const response = await admit(fileMessage())

    expect(response).toEqual({
      success: true,
      taskId: 't-1',
      status: 'pending',
      acceptedAttachmentIds: ['file-1'],
    })
    // Witness: the task received the file with the reference the Host derived.
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    const [dispatched] = spies.dispatch.mock.calls[0][0].attachments ?? []
    expect(dispatched).toMatchObject({
      id: 'file-1',
      kind: 'file',
      fileReference: { class: 'markdown', reader: 'text', byteLength: NOTES.length },
    })
    // A file never reaches the image gate, so its verdict cannot refuse the turn.
    expect(spies.resolveImageInput).not.toHaveBeenCalled()
    expect(refusalLogs(spies)).toHaveLength(0)
  })

  it('logs the code of a file attachment refused before any image gate runs', async () => {
    const { admit, spies } = makeAdmission()
    const tampered = {
      ...fileAttachment(),
      digest: { algorithm: 'sha256' as const, hex: '0'.repeat(64) },
    }

    const response = await admit(message({ attachments: [tampered as never] }))

    // Witness: admission really refused the turn, and did so on the attachment.
    expect(response.success).toBe(false)
    const code = (response as { error?: { code?: string } }).error?.code
    expect(code).toBe(FileAttachmentErrorCode.DigestMismatch)
    expect(spies.dispatch).toHaveBeenCalledTimes(0)
    const logged = spies.info.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .filter(fields => fields.event === 'message_attachment_refused')
    expect(logged).toEqual([expect.objectContaining({ code })])
    expect(spies.resolveImageInput).not.toHaveBeenCalled()
  })

  it('still refuses an image sent with a file on a model that cannot read images', async () => {
    const { admit, spies } = makeAdmission({
      resolveImageInput: vi.fn(() => ({ capability: UNSUPPORTED })),
    })

    const response = await admit(
      message({ attachments: [imageAttachment(), fileAttachment() as never] })
    )

    expect(response).toMatchObject({
      success: false,
      error: { code: 'LLM_IMAGE_INPUT_UNSUPPORTED', retryable: false, provider: 'zai' },
    })
    expect('acceptedAttachmentIds' in response).toBe(false)
    // Witness: the image gate ran and recorded the refusal.
    expect(spies.resolveImageInput).toHaveBeenCalledWith('zai', 'glm-5.3-flash')
    expect(refusalLogs(spies)).toEqual([
      expect.objectContaining({ code: 'LLM_IMAGE_INPUT_UNSUPPORTED' }),
    ])
    expect(spies.dispatch).toHaveBeenCalledTimes(0)
  })

  it('does not refuse a file-only message on an invalid revision', async () => {
    const applySessionModelSelection = vi.fn(async () => ({
      ok: true as const,
      provider: 'zai',
      model: 'glm-5.3-flash',
      modelSelectionRevision: 2,
    }))
    const { admit, spies } = makeAdmission({ applySessionModelSelection })

    const response = await admit(
      fileMessage({ model: 'glm-5.3-flash', modelSelectionRevision: -1 })
    )

    expect(response).toMatchObject({
      success: true,
      acceptedAttachmentIds: ['file-1'],
      modelSelectionRevision: 2,
    })
    // Witness: the turn was dispatched, and the selection was written as a
    // text-only piggyback (no CAS revision, no skip-when-effective).
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    expect(applySessionModelSelection).toHaveBeenCalledWith(
      'user-1',
      'agent-1',
      'chat-1',
      'glm-5.3-flash',
      undefined,
      undefined
    )
    expect(refusalLogs(spies)).toHaveLength(0)
  })

  it('admits a file on a channel other than rpc through the same validation', async () => {
    const { admit, spies } = makeAdmission()

    const response = await admit(fileMessage({ channelType: 'telegram' }))

    expect(response).toMatchObject({ success: true, acceptedAttachmentIds: ['file-1'] })
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    expect(spies.dispatch.mock.calls[0][0].attachments?.[0]?.fileReference?.source).toEqual({
      kind: 'attachment',
      attachmentId: 'file-1',
      messageId: 'msg-1',
    })
  })

  it('returns the validator error and never dispatches an invalid file', async () => {
    const { admit, spies } = makeAdmission()
    const tampered = { ...fileAttachment(), digest: { algorithm: 'sha256', hex: '0'.repeat(64) } }

    // Control: the untampered file is admitted by the same gate.
    expect(await admit(fileMessage({ messageId: 'msg-control' }))).toMatchObject({ success: true })
    const response = await admit(message({ attachments: [tampered as never] }))

    expect(response).toEqual({
      success: false,
      error: {
        code: 'FILE_ATTACHMENT_DIGEST_MISMATCH',
        message: 'A file does not match its declared digest. Attach the original file again.',
        retryable: false,
        provider: 'unknown',
      },
    })
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
  })

  describe('acceptedAttachmentIds', () => {
    it('names every accepted image and file, on a sync response and on a promised one', async () => {
      const sync = makeAdmission()
      const promised = makeAdmission({
        dispatch: vi.fn(async () => ({
          success: true,
          taskId: 't-2',
          status: 'completed' as const,
        })),
      })
      const both = { attachments: [imageAttachment(), fileAttachment() as never] }

      expect(await sync.admit(message(both))).toMatchObject({
        success: true,
        taskId: 't-1',
        acceptedAttachmentIds: ['image-1', 'file-1'],
      })
      expect(await promised.admit(message(both))).toMatchObject({
        success: true,
        taskId: 't-2',
        acceptedAttachmentIds: ['image-1', 'file-1'],
      })
    })

    it('is absent on a text-only message and on a dispatch failure', async () => {
      const text = makeAdmission()
      const failed = makeAdmission({
        dispatch: vi.fn(() => ({
          success: false,
          error: { code: 'X', message: 'x', retryable: false, provider: 'zai' },
        })),
      })

      const textResponse = await text.admit(message())
      const failedResponse = await failed.admit(fileMessage())

      // Witnesses: both turns were dispatched and answered.
      expect(text.spies.dispatch).toHaveBeenCalledTimes(1)
      expect(textResponse).toMatchObject({ success: true, taskId: 't-1' })
      expect(failed.spies.dispatch).toHaveBeenCalledTimes(1)
      expect(failedResponse).toMatchObject({ success: false, error: { code: 'X' } })
      expect('acceptedAttachmentIds' in textResponse).toBe(false)
      expect('acceptedAttachmentIds' in failedResponse).toBe(false)
    })
  })

  it('logs classes, sizes and a digest prefix, never the name, bytes or text', async () => {
    const { admit, spies } = makeAdmission()

    await admit(fileMessage())

    const digestHex = fileAttachment().digest.hex
    // Witness first: the event was emitted with the fields it must carry.
    expect(admittedLogs(spies)).toEqual([
      {
        event: 'attachment_admitted',
        channel: 'rpc',
        attachmentCount: 1,
        fileClasses: ['markdown'],
        byteLength: NOTES.length,
        digestPrefixes: [digestHex.slice(0, 8)],
      },
    ])
    const logged = JSON.stringify([...spies.info.mock.calls, ...spies.warn.mock.calls])
    expect(logged).not.toContain('secret-plan')
    expect(logged).not.toContain(NOTES.toString('base64'))
    expect(logged).not.toContain('SENTINEL-666')
    expect(logged).not.toContain(digestHex)
  })

  it('emits attachment_admitted only once the message is accepted', async () => {
    const notReady = makeAdmission({ queueReady: () => false })
    const refused = makeAdmission({
      dispatch: vi.fn(() => ({
        success: false,
        error: { code: 'X', message: 'x', retryable: false, provider: 'zai' },
      })),
    })
    const accepted = makeAdmission()

    const notReadyResponse = await notReady.admit(fileMessage())
    const refusedResponse = await refused.admit(fileMessage())
    await accepted.admit(fileMessage())

    // Witness: the accepted message emitted the event once.
    expect(admittedLogs(accepted.spies)).toHaveLength(1)
    // Witnesses: both refusals were produced by their own gates.
    expect(notReadyResponse).toMatchObject({
      success: false,
      error: { message: 'Message queue not initialized' },
    })
    expect(refused.spies.dispatch).toHaveBeenCalledTimes(1)
    expect(refusedResponse).toMatchObject({ success: false, error: { code: 'X' } })
    expect(admittedLogs(notReady.spies)).toHaveLength(0)
    expect(admittedLogs(refused.spies)).toHaveLength(0)
  })

  it('emits no attachment_admitted event for an image-only message', async () => {
    const { admit, spies } = makeAdmission()

    await admit(imageMessage())

    // Witness: the same message was received and logged.
    expect(spies.info).toHaveBeenCalledWith(
      { channel: 'rpc', attachmentCount: 1 },
      'Received message'
    )
    expect(admittedLogs(spies)).toHaveLength(0)
  })
})

const OPEN_CEILING: ApprovalConfigSnapshot = {
  effective: { defaultPolicy: 'channel_users', channels: {}, modeCeiling: 'allow_all' },
  hostSpec: {
    defaultPolicy: 'channel_users',
    channels: {
      telegram: { enabled: true, allowModeChange: true },
      email: { enabled: true, allowModeChange: true },
      slack: { enabled: true, allowModeChange: true },
      teams: { enabled: true, allowModeChange: true },
    },
    modeCeiling: 'allow_all',
  },
  hostLoaded: true,
}

const UNSET_CHANNELS: ApprovalConfigSnapshot = {
  effective: OPEN_CEILING.effective,
  hostSpec: {
    defaultPolicy: 'channel_users',
    channels: {
      telegram: { enabled: true, allowModeChange: false },
      email: { enabled: true, allowModeChange: false },
      slack: { enabled: true, allowModeChange: false },
      teams: { enabled: true, allowModeChange: false },
    },
    modeCeiling: 'allow_all',
  },
  hostLoaded: true,
}

/** A loaded Host whose spec sets no ceiling; the env ceiling is ignored. */
const NO_CEILING: ApprovalConfigSnapshot = {
  effective: OPEN_CEILING.effective,
  hostSpec: {
    defaultPolicy: 'channel_users',
    channels: {
      telegram: { enabled: true, allowModeChange: true },
      email: { enabled: true, allowModeChange: true },
      slack: { enabled: true, allowModeChange: true },
      teams: { enabled: true, allowModeChange: true },
    },
  },
  hostLoaded: true,
}

/** The Host's answer to an approval-mode text from Telegram, Slack or Teams. */
function fixedReply(effective: ApprovalMode): string {
  return `Approval mode is fixed at allow_all on this channel and cannot be changed. Effective mode is ${effective}.`
}

function l1Calls(info: Mock): Array<[Record<string, unknown>, string]> {
  return info.mock.calls.filter(call => (call[0] as { event?: string }).event === 'L1') as Array<
    [Record<string, unknown>, string]
  >
}

describe('approval mode writers at admission', () => {
  const open: StoreHandle[] = []
  const dirs: string[] = []

  function admitWith(
    manager: ConversationManager,
    live: ApprovalConfigSnapshot = OPEN_CEILING,
    overrides: Parameters<typeof makeAdmission>[0] = {}
  ) {
    return makeAdmission({
      getConversationManager: () => manager,
      approvalSnapshot: () => live,
      applySessionModelSelection: vi.fn(
        (userSub, hostRef, chatId, model, expectedRevision, options) =>
          applySessionModelSelection(
            {
              modelCfg: { provider: 'claude', name: 'claude-sonnet-4-5' },
              allowlistView: {
                allowlistAvailable: () => true,
                allowedModels: () => new Map([['claude', [{ model: 'claude-sonnet-4-5' }]]]),
              },
              convManager: manager,
            },
            userSub,
            hostRef,
            chatId,
            model,
            expectedRevision,
            options
          )
      ),
      ...overrides,
    })
  }

  afterEach(async () => {
    for (const handle of open.splice(0)) await handle.shutdown().catch(() => {})
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  /**
   * An approval-mode text from Telegram, Slack or Teams gets the fixed reply
   * with the effective mode `effective`: nothing is dispatched and nothing is
   * stored.
   */
  async function expectFixedReply(
    live: ApprovalConfigSnapshot,
    sent: IncomingMessage,
    effective: ApprovalMode
  ): Promise<void> {
    const manager = new ConversationManager()
    const setApprovalMode = vi.spyOn(manager, 'setApprovalMode')
    const approvalSnapshot = vi.fn(() => live)
    const { admit, spies } = admitWith(manager, live, { approvalSnapshot })
    const response = await admit(sent)
    expect(response).toEqual({
      success: true,
      status: 'completed',
      response: fixedReply(effective),
    })
    expect(approvalSnapshot).toHaveBeenCalledTimes(1)
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(setApprovalMode).not.toHaveBeenCalled()
    expect(manager.getStore().listByPrefix('')).toHaveLength(0)
  }

  it('stores auto from a first message that also carries a model, before the turn', async () => {
    const manager = new ConversationManager()
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const key = serializeSessionKey({
      userId: 'user-1',
      channelType: 'rpc',
      channelId: 'agent-1',
      threadId: 'chat-1',
    })
    const { admit, spies } = admitWith(manager, OPEN_CEILING, {
      dispatch: vi.fn((): MessageResponse => {
        const conv = manager.getSessionByKey(key)
        expect(conv?.approval_mode).toBe('auto')
        expect(conv?.last_effective_approval_mode).toBe('auto')
        expect(conv?.modelSelections).toEqual({ claude: 'claude-sonnet-4-5' })
        return { success: true, taskId: 't-1', status: 'pending' }
      }),
    })
    try {
      const response = await admit(message({ model: 'claude-sonnet-4-5', approvalMode: 'auto' }))
      expect(response).toMatchObject({ success: true, taskId: 't-1' })
      expect(spies.dispatch).toHaveBeenCalledTimes(1)
      const conv = manager.getSessionByKey(key)
      expect(conv?.approval_mode).toBe('auto')
      const l1 = l1Calls(info as unknown as Mock)
      expect(l1).toHaveLength(1)
      expect(l1[0]?.[0]).toMatchObject({
        event: 'L1',
        writer: 'first_message',
        requested: 'auto',
        session: approvalLogId(conv!.id),
        user: approvalLogId(conv!.user_id ?? ''),
      })
    } finally {
      info.mockRestore()
    }
  })

  it('leaves no session when a first message with a mode carries an unreadable image', async () => {
    const manager = new ConversationManager()
    const { admit, spies } = admitWith(manager, OPEN_CEILING, {
      resolveImageInput: vi.fn(() => ({
        capability: { state: 'unsupported', evidence: CURATED_SUPPORTED.evidence },
      })),
    })
    const response = await admit(imageMessage({ approvalMode: 'auto' }))
    expect(response).toMatchObject({ success: false })
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(manager.getStore().listByPrefix('')).toHaveLength(0)
  })

  it('stores auto from a first message that carries only approvalMode', async () => {
    const manager = new ConversationManager()
    const key = serializeSessionKey({
      userId: 'user-1',
      channelType: 'rpc',
      channelId: 'agent-1',
      threadId: 'chat-1',
    })
    const { admit, spies } = admitWith(manager)
    const response = await admit(message({ approvalMode: 'auto' }))
    expect(response).toMatchObject({ success: true, taskId: 't-1' })
    expect(spies.applySessionModelSelection).not.toHaveBeenCalled()
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    expect(manager.getSessionByKey(key)?.approval_mode).toBe('auto')
  })

  it('ignores approvalMode on a cold session and on a second message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'approval-mode-cold-'))
    dirs.push(dir)
    const dbPath = join(dir, 'state.db')
    const first = makeSqliteStore({ dbPath })
    open.push(first)
    const seeded = new ConversationManager(first.store)
    const key = serializeSessionKey({
      userId: 'user-1',
      channelType: 'rpc',
      channelId: 'agent-1',
      threadId: 'chat-1',
    })
    const created = await seeded.getOrCreate(key, {
      userId: 'user-1',
      channelType: 'rpc',
      channelId: 'agent-1',
      threadId: 'chat-1',
      source: 'rpc',
    })
    created.task_approved_tools = new Set(['shell_exec', 'cron_manage'])
    created.auto_shell_grants = { wholeTool: true, commands: new Set(['ls']) }
    created.last_effective_approval_mode = 'auto'
    await first.shutdown()
    open.pop()

    const second = makeSqliteStore({ dbPath })
    open.push(second)
    const manager = new ConversationManager(second.store)
    expect(manager.getSessionByKey(key)).toBeUndefined()
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const { admit } = admitWith(manager)
    try {
      await admit(message({ approvalMode: 'allow_all', content: 'again' }))
      const conv = manager.getSessionByKey(key)
      expect(conv?.approval_mode).toBe('manual')
      expect(l1Calls(info as unknown as Mock)).toHaveLength(0)

      conv!.task_approved_tools = new Set(['shell_exec', 'cron_manage'])
      conv!.auto_shell_grants = { wholeTool: true, commands: new Set(['ls']) }
      conv!.last_effective_approval_mode = 'auto'
      const grants = conv!.auto_shell_grants
      const task = conv!.task_approved_tools
      await admit(message({ approvalMode: 'allow_all', content: 'second' }))
      expect(conv?.approval_mode).toBe('manual')
      expect(conv?.task_approved_tools).toBe(task)
      expect(task.has('shell_exec')).toBe(true)
      expect(conv?.auto_shell_grants).toBe(grants)
      expect(grants.wholeTool).toBe(true)
      expect(l1Calls(info as unknown as Mock)).toHaveLength(0)
    } finally {
      info.mockRestore()
    }
  })

  it('leaves no session when the degraded check refuses a first message', async () => {
    const manager = new ConversationManager()
    const { admit, spies } = admitWith(manager, OPEN_CEILING, {
      degradedReason: () => ({ reason: 'missing_key', message: 'LLM key missing' }),
    })
    const response = await admit(message({ approvalMode: 'auto', model: 'claude-sonnet-4-5' }))
    expect(response).toMatchObject({ success: false, error: { code: 'LLM_KEY_MISSING' } })
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(manager.getStore().listByPrefix('')).toHaveLength(0)
  })

  it('does not store approvalMode from a channel payload', async () => {
    const manager = new ConversationManager()
    const { admit, spies } = admitWith(manager)
    const response = await admit(
      message({ channelType: 'slack', channelId: 'C1', approvalMode: 'auto', content: 'hello' })
    )
    expect(response).toMatchObject({ success: true })
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    expect(manager.getStore().listByPrefix('')).toHaveLength(0)
  })

  it('starts no turn and creates an idle row for the messaging command', async () => {
    const manager = new ConversationManager()
    const { admit, spies } = admitWith(manager)
    const response = await admit(
      message({
        channelType: 'email',
        channelId: 'inbox-1',
        threadId: 'thread-1',
        sender: 'mail-user@example.test',
        content: '  Approval-Mode auto  ',
      })
    )
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(spies.applySessionModelSelection).not.toHaveBeenCalled()
    expect(response).toEqual({
      success: true,
      status: 'completed',
      response: 'Approval mode is auto. Effective mode is auto.',
    })
    const key = serializeSessionKey({
      userId: 'mail-user@example.test',
      channelType: 'email',
      channelId: 'inbox-1',
      threadId: 'thread-1',
    })
    const conv = manager.getSessionByKey(key)
    expect(conv?.state).toBe(ConversationState.Idle)
    expect(conv?.turns).toEqual([])
    expect(conv?.approval_mode).toBe('auto')
    expect(conv?.channel_type).toBe('email')

    // The same text from Slack gets the fixed reply and stores nothing.
    await expectFixedReply(
      OPEN_CEILING,
      message({
        channelType: 'slack',
        channelId: 'C1',
        threadId: 'thread-1',
        sender: 'slack-user',
        content: '  Approval-Mode auto  ',
      }),
      'allow_all'
    )
  })

  it('stores allow-all on email when allowModeChange is true', async () => {
    const manager = new ConversationManager()
    const { admit, spies } = admitWith(manager, OPEN_CEILING)
    const response = await admit(
      message({
        channelType: 'email',
        channelId: 'inbox-1',
        sender: 'mail-user@example.test',
        messageId: 'msg-email-open',
        content: 'approval-mode allow-all',
      })
    )
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(response).toMatchObject({
      success: true,
      response: 'Approval mode is allow_all. Effective mode is allow_all.',
    })
    expect(
      manager.getSessionByKey(
        serializeSessionKey({
          userId: 'mail-user@example.test',
          channelType: 'email',
          channelId: 'inbox-1',
          threadId: 'chat-1',
        })
      )?.approval_mode
    ).toBe('allow_all')

    // The same text from Teams gets the fixed reply and stores nothing.
    await expectFixedReply(
      OPEN_CEILING,
      message({
        channelType: 'teams',
        channelId: 'team-1',
        sender: 'teams-user',
        messageId: 'msg-teams-open',
        content: 'approval-mode allow-all',
      }),
      'allow_all'
    )
  })

  it('the email mode command reports manual on a Host with no ceiling', async () => {
    const manager = new ConversationManager()
    const { admit, spies } = admitWith(manager, NO_CEILING)
    const response = await admit(
      message({
        channelType: 'email',
        channelId: 'inbox-1',
        sender: 'mail-user@example.test',
        messageId: 'msg-email-no-ceiling',
        content: 'approval-mode allow-all',
      })
    )
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(response).toMatchObject({
      success: true,
      response: 'Approval mode is allow_all. Effective mode is manual.',
    })
    // Witness: the switch is on, so the command stored the raise.
    expect(
      manager.getSessionByKey(
        serializeSessionKey({
          userId: 'mail-user@example.test',
          channelType: 'email',
          channelId: 'inbox-1',
          threadId: 'chat-1',
        })
      )?.approval_mode
    ).toBe('allow_all')
  })

  it('the first rpc message logs ceiling allow_all on a Host with no ceiling', async () => {
    const manager = new ConversationManager()
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const key = serializeSessionKey({
      userId: 'user-1',
      channelType: 'rpc',
      channelId: 'agent-1',
      threadId: 'chat-1',
    })
    const { admit, spies } = admitWith(manager, NO_CEILING)
    try {
      const response = await admit(message({ approvalMode: 'allow_all' }))
      expect(response).toMatchObject({ success: true })
      expect(spies.dispatch).toHaveBeenCalledTimes(1)
      const conv = manager.getSessionByKey(key)
      expect(conv?.approval_mode).toBe('allow_all')
      expect(conv?.last_effective_approval_mode).toBe('allow_all')
      const l1 = l1Calls(info as unknown as Mock)
      expect(l1).toHaveLength(1)
      expect(l1[0]?.[0]).toMatchObject({
        event: 'L1',
        writer: 'first_message',
        requested: 'allow_all',
        ceiling: 'allow_all',
        channelCap: 'allow_all',
        effectiveApprovalMode: 'allow_all',
      })
    } finally {
      info.mockRestore()
    }
  })

  it('stores manual when allowModeChange is false', async () => {
    const manager = new ConversationManager()
    const { admit, spies } = admitWith(manager, UNSET_CHANNELS)
    const email = await admit(
      message({
        channelType: 'email',
        channelId: 'inbox-1',
        sender: 'mail-user@example.test',
        content: 'approval-mode allow-all',
      })
    )
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(email).toMatchObject({
      success: true,
      response:
        'Approval mode is manual. Effective mode is manual. This channel is limited to manual.',
    })
    expect(
      manager.getSessionByKey(
        serializeSessionKey({
          userId: 'mail-user@example.test',
          channelType: 'email',
          channelId: 'inbox-1',
          threadId: 'chat-1',
        })
      )?.approval_mode
    ).toBe('manual')

    // The same text from Slack or Teams gets the fixed reply, with the
    // effective mode manual because the channel switch is off.
    await expectFixedReply(
      UNSET_CHANNELS,
      message({
        channelType: 'slack',
        channelId: 'C1',
        sender: 'slack-user',
        content: 'approval-mode allow-all',
      }),
      'manual'
    )
    await expectFixedReply(
      UNSET_CHANNELS,
      message({
        channelType: 'teams',
        channelId: 'team-1',
        sender: 'teams-user',
        messageId: 'msg-teams',
        content: 'approval-mode allow-all',
      }),
      'manual'
    )
  })

  it('gives the Telegram text the fixed reply and keeps email manual when allowModeChange is absent', async () => {
    const manager = new ConversationManager()
    const absent: ApprovalConfigSnapshot = {
      effective: OPEN_CEILING.effective,
      hostSpec: {
        defaultPolicy: 'channel_users',
        channels: { telegram: { enabled: true }, email: { enabled: true } },
        modeCeiling: 'allow_all',
      },
      hostLoaded: true,
    }
    const { admit, spies } = admitWith(manager, absent)
    const telegram = await admit(
      message({
        channelType: 'telegram',
        channelId: 'tg-1',
        sender: 'tg-user',
        content: 'approval-mode allow-all',
      })
    )
    const email = await admit(
      message({
        channelType: 'email',
        channelId: 'inbox-1',
        sender: 'mail-user@example.test',
        messageId: 'msg-email',
        content: 'approval-mode allow-all',
      })
    )
    // Telegram: the fixed reply; its switch defaults to on, so the effective
    // mode is allow_all. Email: the command, still off by default.
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(telegram).toEqual({
      success: true,
      status: 'completed',
      response: fixedReply('allow_all'),
    })
    expect(
      manager.getSessionByKey(
        serializeSessionKey({
          userId: 'tg-user',
          channelType: 'telegram',
          channelId: 'tg-1',
          threadId: 'chat-1',
        })
      )
    ).toBeUndefined()
    expect(email).toMatchObject({
      success: true,
      response:
        'Approval mode is manual. Effective mode is manual. This channel is limited to manual.',
    })
    expect(
      manager.getSessionByKey(
        serializeSessionKey({
          userId: 'mail-user@example.test',
          channelType: 'email',
          channelId: 'inbox-1',
          threadId: 'chat-1',
        })
      )?.approval_mode
    ).toBe('manual')
  })

  it('reads the cap from the stored channel type, never from the key', async () => {
    const manager = new ConversationManager()
    const key = serializeSessionKey({
      userId: 'mail-user@example.test',
      channelType: 'email',
      channelId: 'inbox-1',
      threadId: 'chat-1',
    })
    await manager.getOrCreate(key, { userId: 'mail-user@example.test' })
    const { admit, spies } = admitWith(manager, OPEN_CEILING)
    const response = await admit(
      message({
        channelType: 'email',
        channelId: 'inbox-1',
        sender: 'mail-user@example.test',
        content: 'approval-mode auto',
      })
    )
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(response).toMatchObject({
      response:
        'Approval mode is manual. Effective mode is manual. This channel is limited to manual.',
    })
    expect(manager.getSessionByKey(key)?.approval_mode).toBe('manual')
    expect(manager.getSessionByKey(key)?.channel_type).toBeUndefined()
  })

  it('answers that the mode could not be stored when the command write fails, and keeps manual', async () => {
    class FailingModeWrite extends InMemoryConversationStore {
      override async persistApprovalMode(): Promise<void> {
        throw new Error('fixture approval-mode write failure')
      }
    }
    const manager = new ConversationManager(new FailingModeWrite())
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const { admit, spies } = admitWith(manager, OPEN_CEILING)
    try {
      const response = await admit(
        message({
          channelType: 'email',
          channelId: 'inbox-1',
          threadId: 'thread-1',
          sender: 'mail-user@example.test',
          content: 'approval-mode auto',
        })
      )
      expect(response).toEqual({
        success: false,
        error: {
          code: 'LLM_API_CALL_FAILED',
          message: 'The approval mode could not be stored.',
          retryable: true,
          provider: 'zai',
        },
      })
      expect(spies.dispatch).not.toHaveBeenCalled()
      const conv = manager.getSessionByKey(
        serializeSessionKey({
          userId: 'mail-user@example.test',
          channelType: 'email',
          channelId: 'inbox-1',
          threadId: 'thread-1',
        })
      )
      expect(conv).toBeDefined()
      expect(warn).toHaveBeenCalledWith(
        { errorClass: 'Error', session: approvalLogId(conv!.id) },
        'Approval mode command could not be stored'
      )
      expect(conv?.approval_mode).toBe('manual')
      expect(l1Calls(info as unknown as Mock)).toHaveLength(0)
    } finally {
      info.mockRestore()
      warn.mockRestore()
    }
  })

  it('refuses a first message whose mode cannot be stored and starts no turn', async () => {
    class FailingColdLoad extends InMemoryConversationStore {
      override async getOrLoad(): Promise<never> {
        throw new Error('fixture session read failure')
      }
    }
    const manager = new ConversationManager(new FailingColdLoad())
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const { admit, spies } = admitWith(manager)
    try {
      const response = await admit(message({ approvalMode: 'auto' }))
      expect(response).toEqual({
        success: false,
        error: {
          code: 'LLM_API_CALL_FAILED',
          message: 'The approval mode could not be stored.',
          retryable: true,
          provider: 'zai',
        },
      })
      expect(warn).toHaveBeenCalledWith(
        { errorClass: 'Error' },
        'First-message approval mode could not be stored'
      )
      expect(spies.dispatch).not.toHaveBeenCalled()
      expect(manager.getStore().listByPrefix('')).toHaveLength(0)
    } finally {
      warn.mockRestore()
    }
  })

  it.each([
    {
      // The SQLite store's own refusal names the conversation id.
      name: 'the SQLite store refusal',
      error: (id: string) =>
        new Error(
          `persistApprovalMode: no sessionKey for conversation ${id}; refusing a write with no durable target`
        ),
      fields: { errorClass: 'Error' },
    },
    {
      name: 'a SQLite driver error with a code',
      error: (id: string) => new SqliteError(`database is locked for ${id}`, 'SQLITE_BUSY'),
      fields: { errorClass: 'SqliteError', code: 'SQLITE_BUSY' },
    },
  ])(
    'logs $name by its class, any code and the hashed session, never the conversation id',
    async ({ error, fields }) => {
      class RefusingModeWrite extends InMemoryConversationStore {
        override async persistApprovalMode(conv: { id: string }): Promise<void> {
          throw error(conv.id)
        }
      }
      const manager = new ConversationManager(new RefusingModeWrite())
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const { admit } = admitWith(manager, OPEN_CEILING)
      try {
        const response = await admit(
          message({
            channelType: 'email',
            channelId: 'inbox-1',
            threadId: 'thread-1',
            sender: 'mail-user@example.test',
            content: 'approval-mode auto',
          })
        )
        expect(response).toMatchObject({ success: false })
        const conv = manager.getSessionByKey(
          serializeSessionKey({
            userId: 'mail-user@example.test',
            channelType: 'email',
            channelId: 'inbox-1',
            threadId: 'thread-1',
          })
        )
        expect(conv).toBeDefined()
        expect(warn).toHaveBeenCalledWith(
          { ...fields, session: approvalLogId(conv!.id) },
          'Approval mode command could not be stored'
        )
        expect(JSON.stringify(warn.mock.calls)).not.toContain(conv!.id)
      } finally {
        warn.mockRestore()
      }
    }
  )

  it('is never recognized on an rpc message', async () => {
    const manager = new ConversationManager()
    const { admit, spies } = admitWith(manager)
    const response = await admit(message({ content: 'approval-mode auto' }))
    expect(response).toMatchObject({ success: true, taskId: 't-1' })
    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    expect(spies.dispatch.mock.calls[0]?.[0].content).toBe('approval-mode auto')
    expect(manager.getStore().listByPrefix('')).toHaveLength(0)
  })

  it('rejects an empty channel id and an unknown channel type without a session', async () => {
    const manager = new ConversationManager()
    const { admit, spies } = admitWith(manager)
    const empty = await admit(
      message({
        channelType: 'email',
        channelId: '  ',
        sender: 'mail-user@example.test',
        content: 'approval-mode auto',
      })
    )
    const unknown = await admit(
      message({
        channelType: 'sms' as IncomingMessage['channelType'],
        channelId: 'c',
        sender: 'sms-user',
        content: 'approval-mode auto',
      })
    )
    expect(empty.success).toBe(false)
    expect(unknown.success).toBe(false)
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(manager.getStore().listByPrefix('')).toHaveLength(0)
  })

  it('joins the email subject and body and logs a hashed L1 without those sentinels', async () => {
    const SUBJECT_SENTINEL = 'subject-sentinel-9f3a'
    const BODY_SENTINEL = 'body-sentinel-7c2e'
    const SENDER = 'sender-sentinel@example.test'
    const THREAD = 'thread-sentinel@example.test'
    const manager = new ConversationManager()
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const { admit, spies } = admitWith(manager)
    try {
      const response = await admit(
        message({
          channelType: 'email',
          channelId: 'inbox',
          sender: SENDER,
          threadId: THREAD,
          content: `${SUBJECT_SENTINEL}\n${BODY_SENTINEL}`,
          metadata: { subject: 'approval-mode auto', body: '' },
        })
      )
      expect(spies.dispatch).not.toHaveBeenCalled()
      expect(response).toMatchObject({
        success: true,
        response: 'Approval mode is auto. Effective mode is auto.',
      })
      const key = serializeSessionKey({
        userId: SENDER,
        channelType: 'email',
        channelId: 'inbox',
        threadId: THREAD,
      })
      const conv = manager.getSessionByKey(key)
      expect(conv?.id).toContain(SENDER)
      expect(conv?.id).toContain(THREAD)
      expect(conv?.user_id).toBe(SENDER)
      const l1 = l1Calls(info as unknown as Mock)
      expect(l1).toHaveLength(1)
      expect(l1[0]?.[0]).toMatchObject({
        event: 'L1',
        writer: 'command',
        requested: 'auto',
        session: approvalLogId(conv!.id),
        user: approvalLogId(conv!.user_id ?? ''),
        ceiling: 'allow_all',
        channelCap: 'allow_all',
        effectiveApprovalMode: 'auto',
      })
      const line = JSON.stringify(l1[0])
      expect(line).not.toContain(SUBJECT_SENTINEL)
      expect(line).not.toContain(BODY_SENTINEL)
      expect(line).not.toContain('approval-mode auto')
      expect(line).not.toContain(SENDER)
      expect(line).not.toContain(THREAD)
      const emitted = JSON.stringify([
        ...info.mock.calls,
        ...warn.mock.calls,
        ...spies.info.mock.calls,
        ...spies.warn.mock.calls,
      ])
      expect(emitted).not.toContain(SUBJECT_SENTINEL)
      expect(emitted).not.toContain(BODY_SENTINEL)
      expect(emitted).not.toContain(SENDER)
      expect(emitted).not.toContain(THREAD)
    } finally {
      info.mockRestore()
      warn.mockRestore()
    }
  })
})

type MessagingChannel = 'telegram' | 'slack' | 'teams' | 'email'

const POLICY_CHANNELS: readonly MessagingChannel[] = ['telegram', 'slack', 'teams', 'email']

/** Email is the only channel where approval-mode is a command. */
const COMMAND_CHANNELS: readonly MessagingChannel[] = ['email']

/** Telegram, Slack and Teams run at allow_all; approval-mode gets the fixed reply there. */
const FIXED_CHANNELS = ['telegram', 'slack', 'teams'] as const

/** Each approver entry is the sender id that channel reports to mcp-host. */
const APPROVER: Record<MessagingChannel, string> = {
  telegram: '111111111',
  slack: 'U0APPROVER',
  teams: '29:approver-id',
  email: 'approver@example.test',
}

const NON_APPROVER: Record<MessagingChannel, string> = {
  telegram: '222222222',
  slack: 'U0OTHER',
  teams: '29:other-id',
  email: 'other@example.test',
}

function approverChannels(): Record<string, unknown> {
  return Object.fromEntries(
    POLICY_CHANNELS.map(channel => [
      channel,
      { enabled: true, approvers: [APPROVER[channel]], allowModeChange: true },
    ])
  )
}

/** `effective` and `hostSpec` are the same object, as a Host CR publishes them. */
function policySnapshot(
  defaultPolicy: unknown,
  channels: unknown = approverChannels()
): ApprovalConfigSnapshot {
  const approval = {
    defaultPolicy,
    modeCeiling: 'allow_all',
    channels,
  } as unknown as ApprovalConfig
  return { effective: approval, hostSpec: approval, hostLoaded: true }
}

const REFUSAL_REPLY = {
  policy_cli_only:
    "Approval mode is manual. Effective mode is manual. This Host's approval policy does not let a messaging channel raise the mode.",
  not_approver:
    'Approval mode is manual. Effective mode is manual. Only a designated approver can raise the mode.',
  policy_invalid:
    "Approval mode is manual. Effective mode is manual. This Host's approval policy is not valid, so the mode cannot be raised.",
} as const

describe('approver policy on a messaging-channel mode raise', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function policyRun(live: ApprovalConfigSnapshot) {
    const manager = new ConversationManager()
    const setApprovalMode = vi.spyOn(manager, 'setApprovalMode')
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const { admit, spies } = makeAdmission({
      getConversationManager: () => manager,
      approvalSnapshot: () => live,
    })
    const logged = (event: string) =>
      info.mock.calls.filter(call => (call[0] as Record<string, unknown>).event === event)
    const key = (channel: MessagingChannel, sender: string) =>
      serializeSessionKey({
        userId: sender,
        channelType: channel,
        channelId: `${channel}-chat`,
        threadId: 'chat-1',
      })
    let sent = 0
    return {
      spies,
      warn,
      setApprovalMode,
      command: (channel: MessagingChannel, sender: string, mode: string) => {
        sent += 1
        return admit(
          message({
            channelType: channel,
            channelId: `${channel}-chat`,
            sender,
            messageId: `msg-policy-${sent}`,
            content: `approval-mode ${mode}`,
          })
        )
      },
      stored: (channel: MessagingChannel, sender: string) =>
        manager.getSessionByKey(key(channel, sender))?.approval_mode,
      conversationId: (channel: MessagingChannel, sender: string) =>
        manager.getSessionByKey(key(channel, sender))?.id ?? '',
      seed: (channel: MessagingChannel, sender: string, approvalMode: ApprovalMode) =>
        manager.getOrCreate(key(channel, sender), {
          userId: sender,
          channelType: channel,
          approvalMode,
        }),
      refusals: () =>
        logged('approval_mode_command_refused').map(call => call[0] as Record<string, unknown>),
      refusalMessages: () => logged('approval_mode_command_refused').map(call => call[1]),
      l1: () => logged('L1'),
    }
  }

  it.each(COMMAND_CHANNELS)(
    'designated_approvers: a %s raise by a listed approver stores allow_all',
    async channel => {
      const run = policyRun(policySnapshot('designated_approvers'))

      const response = await run.command(channel, APPROVER[channel], 'allow-all')

      expect(response).toEqual({
        success: true,
        status: 'completed',
        response: 'Approval mode is allow_all. Effective mode is allow_all.',
      })
      expect(run.stored(channel, APPROVER[channel])).toBe('allow_all')
      expect(run.refusals()).toEqual([])
    }
  )

  it.each(COMMAND_CHANNELS)(
    'designated_approvers: a %s raise by a sender not in approvers is refused and stores nothing',
    async channel => {
      const run = policyRun(policySnapshot('designated_approvers'))

      const response = await run.command(channel, NON_APPROVER[channel], 'allow-all')

      expect(run.spies.dispatch).not.toHaveBeenCalled()
      expect(response).toMatchObject({ success: true, response: REFUSAL_REPLY.not_approver })
      expect(run.stored(channel, NON_APPROVER[channel])).toBe('manual')
      expect(run.refusals()).toEqual([
        expect.objectContaining({ channel, requested: 'allow_all', reason: 'not_approver' }),
      ])
      expect(run.setApprovalMode).not.toHaveBeenCalled()
    }
  )

  // Email approver matching is exact, case included, by decision.
  it('designated_approvers: an email raise from a sender whose case differs from the listed approver is refused', async () => {
    const run = policyRun(policySnapshot('designated_approvers'))
    const sender = 'Approver@example.test'
    expect(sender.toLowerCase()).toBe(APPROVER.email)

    const response = await run.command('email', sender, 'allow-all')

    expect(run.spies.dispatch).not.toHaveBeenCalled()
    expect(response).toMatchObject({ success: true, response: REFUSAL_REPLY.not_approver })
    expect(run.stored('email', sender)).toBe('manual')
    expect(run.refusals()).toEqual([
      expect.objectContaining({ channel: 'email', requested: 'allow_all', reason: 'not_approver' }),
    ])
    expect(run.setApprovalMode).not.toHaveBeenCalled()
  })

  it.each(COMMAND_CHANNELS)(
    'cli_only: a %s raise is refused and stores nothing, even from a listed approver',
    async channel => {
      const run = policyRun(policySnapshot('cli_only'))

      const response = await run.command(channel, APPROVER[channel], 'auto')

      expect(run.spies.dispatch).not.toHaveBeenCalled()
      expect(response).toMatchObject({ success: true, response: REFUSAL_REPLY.policy_cli_only })
      expect(run.stored(channel, APPROVER[channel])).toBe('manual')
      expect(run.refusals()).toEqual([
        expect.objectContaining({ channel, requested: 'auto', reason: 'policy_cli_only' }),
      ])
      expect(run.setApprovalMode).not.toHaveBeenCalled()
    }
  )

  // The effective mode in the reply follows the policy for the sender, a
  // listed approver: designated_approvers and channel_users allow it, and
  // cli_only refuses every channel owner, so the cap is manual.
  it.each(
    (
      [
        ['designated_approvers', 'allow_all'],
        ['cli_only', 'manual'],
        ['channel_users', 'allow_all'],
      ] as const
    ).flatMap(([policy, effective]) =>
      FIXED_CHANNELS.map(channel => [policy, channel, effective] as const)
    )
  )(
    '%s: approval-mode from %s gets the fixed reply and stores nothing',
    async (policy, channel, effective) => {
      const run = policyRun(policySnapshot(policy))
      await run.seed(channel, APPROVER[channel], 'auto')

      const response = await run.command(channel, APPROVER[channel], 'allow-all')

      expect(response).toEqual({
        success: true,
        status: 'completed',
        response: fixedReply(effective),
      })
      expect(run.spies.dispatch).not.toHaveBeenCalled()
      expect(run.stored(channel, APPROVER[channel])).toBe('auto')
      expect(run.setApprovalMode).not.toHaveBeenCalled()
      expect(run.refusals()).toEqual([])
    }
  )

  // Lowering and keeping always store the requested mode. The policy does not
  // allow this sender, so it caps the effective mode at manual.
  it.each([
    ['cli_only', 'email'],
    ['designated_approvers', 'email'],
    ['not-a-policy', 'email'],
  ] as const)('%s: %s may always lower the mode or keep it', async (policy, channel) => {
    const run = policyRun(policySnapshot(policy))
    const sender = NON_APPROVER[channel]
    await run.seed(channel, sender, 'allow_all')

    const lower = await run.command(channel, sender, 'auto')
    expect(lower).toMatchObject({
      success: true,
      response: 'Approval mode is auto. Effective mode is manual.',
    })
    expect(run.stored(channel, sender)).toBe('auto')

    const same = await run.command(channel, sender, 'auto')
    expect(same).toMatchObject({ response: 'Approval mode is auto. Effective mode is manual.' })
    expect(run.stored(channel, sender)).toBe('auto')

    const manual = await run.command(channel, sender, 'manual')
    expect(manual).toMatchObject({
      response: 'Approval mode is manual. Effective mode is manual.',
    })
    expect(run.stored(channel, sender)).toBe('manual')
    expect(run.refusals()).toEqual([])
    expect(run.warn).not.toHaveBeenCalled()
  })

  it.each(COMMAND_CHANNELS)(
    'designated_approvers: a %s non-approver who resends a pre-staged allow-all keeps it stored and runs manual',
    async channel => {
      const run = policyRun(policySnapshot('designated_approvers'))
      const sender = NON_APPROVER[channel]
      await run.seed(channel, sender, 'allow_all')

      const response = await run.command(channel, sender, 'allow-all')

      expect(response).toEqual({
        success: true,
        status: 'completed',
        response: 'Approval mode is allow_all. Effective mode is manual.',
      })
      expect(run.stored(channel, sender)).toBe('allow_all')
      expect(run.setApprovalMode).toHaveBeenCalledWith(
        expect.anything(),
        'allow_all',
        { ceiling: 'allow_all', cap: 'manual', channelSwitch: 'allow_all' },
        'command',
        sender
      )
      expect(run.l1()).toEqual([
        [
          expect.objectContaining({ channelCap: 'manual', effectiveApprovalMode: 'manual' }),
          'Stored approval mode',
        ],
      ])
      expect(run.refusals()).toEqual([])
    }
  )

  it('leaves a stored auto unchanged when a non-approver asks for allow-all', async () => {
    const run = policyRun(policySnapshot('designated_approvers'))
    const sender = NON_APPROVER.email
    await run.seed('email', sender, 'auto')

    const response = await run.command('email', sender, 'allow-all')

    expect(response).toEqual({
      success: true,
      status: 'completed',
      response:
        'Approval mode is auto. Effective mode is manual. Only a designated approver can raise the mode.',
    })
    expect(run.refusals()).toEqual([
      expect.objectContaining({
        channel: 'email',
        requested: 'allow_all',
        reason: 'not_approver',
      }),
    ])
    expect(run.refusalMessages()).toEqual(['Approval mode command refused; stored mode unchanged'])
    expect(run.stored('email', sender)).toBe('auto')
    expect(run.setApprovalMode).not.toHaveBeenCalled()
    expect(run.l1()).toEqual([])
  })

  it.each([
    ['an unknown string', 'admins_only'],
    ['a different case', 'CLI_ONLY'],
    ['a non-string', 7],
  ])(
    'refuses a raise under %s policy and logs the field, never its value',
    async (_label, policy) => {
      const run = policyRun(policySnapshot(policy))

      const response = await run.command('email', APPROVER.email, 'allow-all')

      expect(response).toMatchObject({ success: true, response: REFUSAL_REPLY.policy_invalid })
      expect(run.stored('email', APPROVER.email)).toBe('manual')
      expect(run.refusals()).toEqual([expect.objectContaining({ reason: 'policy_invalid' })])
      expect(run.setApprovalMode).not.toHaveBeenCalled()
      expect(run.warn).toHaveBeenCalledWith(
        { event: 'approval_config_invalid', field: 'defaultPolicy' },
        expect.any(String)
      )
      expect(JSON.stringify(run.warn.mock.calls)).not.toContain(String(policy))
    }
  )

  // Controls: these stay open, as before the policy check.
  it.each([
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
    ['channel_users', 'channel_users'],
  ])('leaves a raise open when the policy is %s', async (_label, policy) => {
    const run = policyRun(policySnapshot(policy))

    const response = await run.command('email', NON_APPROVER.email, 'allow-all')

    expect(response).toMatchObject({
      response: 'Approval mode is allow_all. Effective mode is allow_all.',
    })
    expect(run.stored('email', NON_APPROVER.email)).toBe('allow_all')
    expect(run.refusals()).toEqual([])
    expect(run.warn).not.toHaveBeenCalled()
  })

  // The email switch is read from the Host CR only, so the Host block turns it
  // on and names no policy; the policy comes from the config in force.
  it('reads the policy in force when the Host CR block names no policy', async () => {
    const configMap = policySnapshot('designated_approvers').effective
    const hostSpec = {
      channels: { email: { enabled: true, allowModeChange: true } },
    } as unknown as ApprovalConfig
    const run = policyRun({ effective: configMap, hostSpec, hostLoaded: true })

    const response = await run.command('email', NON_APPROVER.email, 'allow-all')

    expect(response).toMatchObject({ response: REFUSAL_REPLY.not_approver })
    expect(run.stored('email', NON_APPROVER.email)).toBe('manual')
  })

  it('designated_approvers: a block with no enabled key lets a listed approver raise', async () => {
    const run = policyRun(
      policySnapshot('designated_approvers', {
        email: { approvers: [APPROVER.email], allowModeChange: true },
      })
    )

    const response = await run.command('email', APPROVER.email, 'allow-all')

    expect(response).toMatchObject({
      success: true,
      response: 'Approval mode is allow_all. Effective mode is allow_all.',
    })
    expect(run.stored('email', APPROVER.email)).toBe('allow_all')
    expect(run.refusals()).toEqual([])
  })

  it('designated_approvers: a block with no enabled key still refuses a non-approver', async () => {
    const run = policyRun(
      policySnapshot('designated_approvers', {
        email: { approvers: [APPROVER.email], allowModeChange: true },
      })
    )

    const response = await run.command('email', NON_APPROVER.email, 'allow-all')

    expect(response).toMatchObject({ success: true, response: REFUSAL_REPLY.not_approver })
    expect(run.stored('email', NON_APPROVER.email)).toBe('manual')
  })

  it.each([
    [
      'the channel is disabled',
      { email: { enabled: false, approvers: [APPROVER.email], allowModeChange: true } },
    ],
    [
      'enabled is not a boolean',
      { email: { enabled: 'true', approvers: [APPROVER.email], allowModeChange: true } },
    ],
    [
      'approvers is a string',
      { email: { enabled: true, approvers: `${APPROVER.email}9`, allowModeChange: true } },
    ],
    [
      'approvers holds a non-string',
      // An array entry coerces to the listed address; it must still not match.
      { email: { enabled: true, approvers: [[APPROVER.email]], allowModeChange: true } },
    ],
  ])('designated_approvers: refuses a listed sender when %s', async (_label, channels) => {
    const run = policyRun(policySnapshot('designated_approvers', channels))

    const response = await run.command('email', APPROVER.email, 'allow-all')

    expect(response).toMatchObject({ success: true, response: REFUSAL_REPLY.not_approver })
    expect(run.stored('email', APPROVER.email)).toBe('manual')
  })

  // Email reaches the policy check only when its own block turns the switch on,
  // so the block is present and lists no approvers.
  it('designated_approvers: refuses a raise, not a store failure, when the email block lists no approvers', async () => {
    const approval = {
      defaultPolicy: 'designated_approvers',
      channels: { email: { enabled: true, allowModeChange: true } },
    } as unknown as ApprovalConfig
    const run = policyRun({ effective: approval, hostSpec: approval, hostLoaded: true })

    const response = await run.command('email', APPROVER.email, 'allow-all')

    expect(response).toEqual({
      success: true,
      status: 'completed',
      response:
        'Approval mode is manual. Effective mode is manual. Only a designated approver can raise the mode.',
    })
    expect(run.stored('email', APPROVER.email)).toBe('manual')
  })

  it('designated_approvers: refuses every email raise when the Host lists no email approvers', async () => {
    const run = policyRun(
      policySnapshot('designated_approvers', {
        telegram: { enabled: true, approvers: [APPROVER.telegram], allowModeChange: true },
        email: { enabled: true, allowModeChange: true },
      })
    )

    const response = await run.command('email', APPROVER.email, 'auto')

    expect(response).toMatchObject({ response: REFUSAL_REPLY.not_approver })
    expect(run.stored('email', APPROVER.email)).toBe('manual')
  })

  it('keeps the channel refusal first when allowModeChange is off', async () => {
    const run = policyRun(
      policySnapshot('designated_approvers', {
        email: { enabled: true, approvers: [APPROVER.email], allowModeChange: false },
      })
    )

    const response = await run.command('email', NON_APPROVER.email, 'auto')

    expect(response).toMatchObject({
      response:
        'Approval mode is manual. Effective mode is manual. This channel is limited to manual.',
    })
    expect(run.refusals()).toEqual([expect.objectContaining({ reason: 'channel' })])
    expect(run.refusalMessages()).toEqual(['Approval mode command refused; stored manual'])
    expect(run.setApprovalMode).toHaveBeenCalledTimes(1)
    expect(run.l1()).toHaveLength(1)
  })

  it('logs a refusal with a hashed session and no sender or chat id', async () => {
    const run = policyRun(policySnapshot('designated_approvers'))

    await run.command('email', NON_APPROVER.email, 'auto')

    const refusals = run.refusals()
    expect(refusals).toEqual([
      {
        event: 'approval_mode_command_refused',
        session: approvalLogId(run.conversationId('email', NON_APPROVER.email)),
        channel: 'email',
        requested: 'auto',
        reason: 'not_approver',
      },
    ])
    expect(JSON.stringify(refusals)).not.toContain(NON_APPROVER.email)
    expect(JSON.stringify(refusals)).not.toContain('email-chat')
  })
})

describe('approval-mode changes the mode only on email', () => {
  function run() {
    const manager = new ConversationManager()
    const setApprovalMode = vi.spyOn(manager, 'setApprovalMode')
    const { admit, spies } = makeAdmission({
      getConversationManager: () => manager,
      approvalSnapshot: () => OPEN_CEILING,
    })
    return {
      admit,
      spies,
      setApprovalMode,
      sessions: () => manager.getStore().listByPrefix(''),
    }
  }

  // A Telegram group message reaches the Host with the leading bot mention
  // already stripped by channel-reader.
  it.each([
    ['telegram private chat', message({ channelType: 'telegram', channelId: '555000111' })],
    [
      'telegram group',
      message({
        channelType: 'telegram',
        channelId: '-1001234567890',
        providerIdentity: {
          medium: 'telegram',
          providerUserId: 'user-1',
          providerChannelId: '-1001234567890',
          providerChannelType: 'group',
        },
      }),
    ],
    [
      'telegram supergroup',
      message({
        channelType: 'telegram',
        channelId: '-1009876543210',
        providerIdentity: {
          medium: 'telegram',
          providerUserId: 'user-1',
          providerChannelId: '-1009876543210',
          providerChannelType: 'supergroup',
        },
      }),
    ],
    ['slack', message({ channelType: 'slack', channelId: 'C123' })],
    ['teams', message({ channelType: 'teams', channelId: '19:team-chat' })],
  ])(
    '%s: approval-mode allow-all gets the fixed reply and stores nothing',
    async (_label, base) => {
      const { admit, spies, setApprovalMode, sessions } = run()

      const response = await admit({ ...base, content: 'approval-mode allow-all' })

      expect(response).toEqual({
        success: true,
        status: 'completed',
        response: fixedReply('allow_all'),
      })
      expect(spies.dispatch).not.toHaveBeenCalled()
      expect(setApprovalMode).not.toHaveBeenCalled()
      expect(sessions()).toHaveLength(0)
    }
  )

  it('email: the command in the subject stores the mode and replies', async () => {
    const { admit, spies, setApprovalMode } = run()

    const response = await admit(
      message({
        channelType: 'email',
        channelId: 'inbox-1',
        sender: 'mail-user@example.test',
        content: 'approval-mode allow-all\n',
        metadata: { subject: 'approval-mode allow-all', body: '' },
      })
    )

    expect(setApprovalMode).toHaveBeenCalledTimes(1)
    expect(response).toMatchObject({ success: true })
    expect((response as { response?: string }).response).toMatch(/^Approval mode is /)
    expect(spies.dispatch).not.toHaveBeenCalled()
  })

  it('rpc: approval-mode allow-all reaches the message handler', async () => {
    const { admit, spies, setApprovalMode } = run()

    await admit(message({ content: 'approval-mode allow-all' }))

    expect(spies.dispatch).toHaveBeenCalledTimes(1)
    expect(spies.dispatch.mock.calls[0]?.[0].content).toBe('approval-mode allow-all')
    expect(setApprovalMode).not.toHaveBeenCalled()
  })

  it.each([
    ['cli', 'cli', 'chat-1'],
    ['desktop', 'desktop', 'chat-1'],
    ['an unknown string', 'pager', 'chat-1'],
    ['email with a blank channel id', 'email', '  '],
  ])('%s: the command is refused as an invalid message', async (_label, channelType, channelId) => {
    const { admit, spies, setApprovalMode, sessions } = run()

    const response = await admit(
      message({
        channelType: channelType as IncomingMessage['channelType'],
        channelId,
        content: 'approval-mode auto',
        metadata: { subject: 'approval-mode auto', body: '' },
      })
    )

    expect(response).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_MESSAGE',
        message: 'The approval-mode command needs a known channel and channel id.',
      },
    })
    expect(spies.dispatch).not.toHaveBeenCalled()
    expect(setApprovalMode).not.toHaveBeenCalled()
    expect(sessions()).toHaveLength(0)
  })
})

/** `effective` and `hostSpec` are the same object, as a Host CR publishes them. */
function loadedSnapshot(spec: unknown): ApprovalConfigSnapshot {
  const approval = spec as ApprovalConfig
  return { effective: approval, hostSpec: approval, hostLoaded: true }
}

function fixedChannels(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(FIXED_CHANNELS.map(channel => [channel, { enabled: true, ...entry }]))
}

/**
 * Each snapshot with the effective mode a Telegram, Slack or Teams session of
 * `user-1` (the sender `message()` builds) runs at under it.
 */
const FIXED_REPLY_SNAPSHOTS: ReadonlyArray<
  readonly [label: string, live: ApprovalConfigSnapshot, effective: ApprovalMode]
> = [
  [
    'no modeCeiling',
    loadedSnapshot({ defaultPolicy: 'channel_users', channels: fixedChannels({}) }),
    'allow_all',
  ],
  [
    'ceiling auto',
    loadedSnapshot({
      defaultPolicy: 'channel_users',
      modeCeiling: 'auto',
      channels: fixedChannels({}),
    }),
    'auto',
  ],
  [
    'ceiling manual',
    loadedSnapshot({
      defaultPolicy: 'channel_users',
      modeCeiling: 'manual',
      channels: fixedChannels({}),
    }),
    'manual',
  ],
  [
    'allowModeChange false',
    loadedSnapshot({
      defaultPolicy: 'channel_users',
      modeCeiling: 'allow_all',
      channels: fixedChannels({ allowModeChange: false }),
    }),
    'manual',
  ],
  [
    'designated_approvers without the sender',
    loadedSnapshot({
      defaultPolicy: 'designated_approvers',
      modeCeiling: 'allow_all',
      channels: fixedChannels({ approvers: ['user-2'], allowModeChange: true }),
    }),
    'manual',
  ],
  [
    'designated_approvers listing the sender',
    loadedSnapshot({
      defaultPolicy: 'designated_approvers',
      modeCeiling: 'allow_all',
      channels: fixedChannels({ approvers: ['user-1'], allowModeChange: true }),
    }),
    'allow_all',
  ],
  ['Host not read yet', { effective: undefined, hostSpec: undefined, hostLoaded: false }, 'manual'],
  [
    'hostSpec not an object',
    { effective: undefined, hostSpec: 'loud' as unknown as ApprovalConfig, hostLoaded: true },
    'manual',
  ],
  [
    'modeCeiling not a mode',
    loadedSnapshot({
      defaultPolicy: 'channel_users',
      modeCeiling: 'loud',
      channels: fixedChannels({}),
    }),
    'manual',
  ],
]

const FIXED_REPLY_COMMANDS = [
  'approval-mode manual',
  'approval-mode auto',
  'approval-mode allow-all',
  '  Approval-Mode AUTO  ',
] as const

/** A GFS file reference built the way Desktop builds one. */
function gfsFileReference(): FileReferenceV1 {
  const resourceId = '1234567890abcdef1234567890abcdef'
  const built = buildGfsFileReference({
    drive: 'main',
    resourceId,
    gfsUri: `gfs://main/${resourceId}`,
    version: 3,
    name: 'quarterly.md',
    declaredMediaType: 'text/markdown',
    byteLength: 120,
    classification: classifyBytes({
      bytes: new Uint8Array(0),
      totalByteLength: 120,
      declaredMediaType: 'text/markdown',
      filename: 'quarterly.md',
    }),
  })
  if (!built.ok) throw new Error(built.message)
  return built.value
}

describe('fixed reply to the approval-mode text in Telegram, Slack and Teams', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function fixedRun(
    live: ApprovalConfigSnapshot,
    overrides: Parameters<typeof makeAdmission>[0] = {}
  ) {
    const manager = new ConversationManager()
    const setApprovalMode = vi.spyOn(manager, 'setApprovalMode')
    const approvalSnapshot = vi.fn(() => live)
    const { admit, spies } = makeAdmission({
      getConversationManager: () => manager,
      approvalSnapshot,
      ...overrides,
    })
    return {
      admit,
      spies,
      setApprovalMode,
      approvalSnapshot,
      sessions: () => manager.getStore().listByPrefix(''),
    }
  }

  it.each(
    FIXED_CHANNELS.flatMap(channel =>
      FIXED_REPLY_COMMANDS.flatMap(command =>
        FIXED_REPLY_SNAPSHOTS.map(
          ([label, live, effective]) => [channel, command, effective, label, live] as const
        )
      )
    )
  )(
    '%s: %s gets the fixed reply with effective %s (%s)',
    async (channel, command, effective, _label, live) => {
      const run = fixedRun(live)

      const response = await run.admit(
        message({ channelType: channel, channelId: `${channel}-chat`, content: command })
      )

      expect(response).toEqual({
        success: true,
        status: 'completed',
        response: `Approval mode is fixed at allow_all on this channel and cannot be changed. Effective mode is ${effective}.`,
      })
      expect((response as MessageResponse).taskId).toBeUndefined()
      expect(run.approvalSnapshot).toHaveBeenCalledTimes(1)
      expect(run.spies.dispatch).not.toHaveBeenCalled()
      expect(run.setApprovalMode).not.toHaveBeenCalled()
      expect(run.sessions()).toHaveLength(0)
    }
  )

  it('the fixed reply logs the event with no sender, content or session', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const ceilingAuto = FIXED_REPLY_SNAPSHOTS[1]![1]

    for (const [channel, command, requested] of [
      ['telegram', 'approval-mode allow-all', 'allow_all'],
      ['slack', 'approval-mode manual', 'manual'],
      ['teams', '  Approval-Mode AUTO  ', 'auto'],
    ] as const) {
      info.mockClear()
      const run = fixedRun(ceilingAuto)
      const response = await run.admit(
        message({ channelType: channel, channelId: `${channel}-chat`, content: command })
      )
      expect(response).toMatchObject({ response: fixedReply('auto') })

      const fixed = info.mock.calls.filter(
        call => (call[0] as { event?: string }).event === 'approval_mode_command_fixed'
      )
      expect(fixed).toHaveLength(1)
      expect(fixed[0]?.[0]).toEqual({
        event: 'approval_mode_command_fixed',
        channel,
        requested,
        effective: 'auto',
      })
      expect(fixed[0]?.[1]).toBe('Approval mode command answered with the fixed reply')
    }
  })

  it.each(
    FIXED_CHANNELS.flatMap(channel =>
      ['approval-mode', 'approval-mode loud', 'please approval-mode auto'].map(
        content => [channel, content] as const
      )
    )
  )(
    'text that is not the whole command stays an ordinary message in %s',
    async (channel, content) => {
      const run = fixedRun(OPEN_CEILING)

      const response = await run.admit(
        message({ channelType: channel, channelId: `${channel}-chat`, content })
      )

      expect(response).toMatchObject({ success: true, taskId: 't-1' })
      expect(run.spies.dispatch).toHaveBeenCalledTimes(1)
      expect(run.spies.dispatch.mock.calls[0]?.[0].content).toBe(content)
      expect(run.setApprovalMode).not.toHaveBeenCalled()
    }
  )

  it('rpc and email keep their verdicts', async () => {
    const rpc = fixedRun(OPEN_CEILING)
    const rpcResponse = await rpc.admit(message({ content: 'approval-mode auto' }))
    expect(rpcResponse).toMatchObject({ success: true, taskId: 't-1' })
    expect(rpc.spies.dispatch).toHaveBeenCalledTimes(1)
    expect(rpc.spies.dispatch.mock.calls[0]?.[0].content).toBe('approval-mode auto')

    const email = fixedRun(OPEN_CEILING)
    const emailResponse = await email.admit(
      message({
        channelType: 'email',
        channelId: 'inbox-1',
        sender: 'mail-user@example.test',
        content: 'approval-mode auto',
      })
    )
    expect(emailResponse).toEqual({
      success: true,
      status: 'completed',
      response: 'Approval mode is auto. Effective mode is auto.',
    })
    expect(email.setApprovalMode).toHaveBeenCalledTimes(1)
    expect(email.spies.dispatch).not.toHaveBeenCalled()

    const noChannel = fixedRun(OPEN_CEILING)
    const noChannelResponse = await noChannel.admit(
      message({
        channelType: 'email',
        channelId: '',
        sender: 'mail-user@example.test',
        content: 'approval-mode auto',
      })
    )
    expect(noChannelResponse).toMatchObject({
      success: false,
      error: { code: 'INVALID_MESSAGE' },
    })
  })

  it('queue not ready and a degraded Host refuse a fixed-channel command text as before', async () => {
    const notReady = fixedRun(OPEN_CEILING, { queueReady: () => false })
    const notReadyResponse = await notReady.admit(
      message({ channelType: 'telegram', channelId: 'tg-1', content: 'approval-mode auto' })
    )
    expect(notReadyResponse).toMatchObject({
      success: false,
      error: { code: LlmErrorCode.ApiCallFailed, message: 'Message queue not initialized' },
    })
    expect(notReady.approvalSnapshot).not.toHaveBeenCalled()

    const degraded = fixedRun(OPEN_CEILING, {
      degradedReason: () => ({ reason: 'llm_key_missing', message: 'The LLM key is missing.' }),
    })
    const degradedResponse = await degraded.admit(
      message({ channelType: 'slack', channelId: 'C1', content: 'approval-mode auto' })
    )
    expect(degradedResponse).toMatchObject({
      success: false,
      error: { code: 'LLM_KEY_MISSING', message: 'The LLM key is missing.' },
    })
    expect(degraded.approvalSnapshot).not.toHaveBeenCalled()
  })

  it('a fixed-channel command that carries attachments or file references gets the fixed reply and dispatches nothing', async () => {
    const credentialsFailed = (): ReturnType<IncomingAdmissionDeps['fileReferenceGfs']> => ({
      status: 'credentials_failed',
      errorClass: 'TokenReadError',
    })

    // The GFS reference whose Host token cannot be read is refused by the
    // reference check: the same message with ordinary text is refused.
    const refusedRun = fixedRun(OPEN_CEILING, { fileReferenceGfs: credentialsFailed })
    const refused = await refusedRun.admit(
      message({
        channelType: 'telegram',
        channelId: 'tg-1',
        content: 'summarize the file',
        fileReferences: [gfsFileReference()],
      })
    )
    expect(refused).toMatchObject({
      success: false,
      error: { code: 'FILE_REFERENCE_CHECK_FAILED' },
    })

    const cases: Array<
      [label: string, extra: Partial<IncomingMessage>, overrides: Partial<IncomingAdmissionDeps>]
    > = [
      ['image attachment', { attachments: [imageAttachment()] }, {}],
      ['file reference', { fileReferences: [gfsFileReference()] }, {}],
      [
        'file reference the check refuses',
        { fileReferences: [gfsFileReference()] },
        { fileReferenceGfs: credentialsFailed },
      ],
    ]
    for (const [label, extra, overrides] of cases) {
      const run = fixedRun(OPEN_CEILING, overrides)
      const response = await run.admit(
        message({
          channelType: 'telegram',
          channelId: 'tg-1',
          content: 'approval-mode auto',
          ...extra,
        })
      )
      expect(response, label).toEqual({
        success: true,
        status: 'completed',
        response: fixedReply('allow_all'),
      })
      expect(run.approvalSnapshot, label).toHaveBeenCalledTimes(1)
      expect(run.spies.dispatch, label).not.toHaveBeenCalled()
    }
  })

  it('the same fixed-channel command forwarded twice gets the same reply twice and stores nothing', async () => {
    const run = fixedRun(OPEN_CEILING)
    const sent = message({
      channelType: 'teams',
      channelId: '19:team-chat',
      messageId: 'msg-same',
      content: 'approval-mode allow-all',
    })

    const first = await run.admit(sent)
    const second = await run.admit(sent)

    expect(first).toEqual({ success: true, status: 'completed', response: fixedReply('allow_all') })
    expect(second).toEqual(first)
    expect(run.approvalSnapshot).toHaveBeenCalledTimes(2)
    expect(run.spies.dispatch).not.toHaveBeenCalled()
    expect(run.sessions()).toHaveLength(0)
  })
})
