// @vitest-environment jsdom
// Renderer integration: real controller/selection/recovery, fake IPC boundary.
// This is deliberately not evidence for the separately executed Electron E2E.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { CODEX_COMPOSER_MAX_IMAGE_BYTES } from '@constants/attachments'
import {
  getComposerDraft,
  resetComposerDraftStore,
  setComposerDraft,
} from '@lib/composerDraftStore'
import {
  loadHostModels,
  readHostModelSelection,
  resetHostModelSelectionStore,
  selectHostModel,
} from '@lib/hostModelSelectionStore'
import type { HostModelsResult } from '../../../../../src/types'
import type { ComposerImageAttachment } from '../../../uiTypes'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

let bridge: MockClerum
const image: ComposerImageAttachment = {
  id: 'input-image',
  name: 'input.png',
  mimeType: 'image/png',
  dataBase64: 'YWJj',
  sizeBytes: 3,
  previewDataUrl: 'data:image/png;base64,YWJj',
}
// Byte identity is tested here; PNG decoding belongs to the real E2E fixture.
const catalog: HostModelsResult = {
  provider: 'zai',
  hostDefault: 'glm-5.3-flash',
  sessionModel: null,
  degraded: false,
  modelSelectionRevision: 0,
  models: [
    { name: 'glm-5.3-flash', imageInput: { state: 'supported', reason: 'supported' } },
    { name: 'glm-5.3', imageInput: { state: 'unsupported', reason: 'model_unsupported' } },
    { name: 'glm-5.3-vision', imageInput: { state: 'supported', reason: 'supported' } },
  ],
}
const modelTransport = {
  getHostModels: vi.fn(async () => catalog),
  setHostModel: vi.fn(async (_host: string, _chat: string, model: string) => ({
    effective: 'next-task' as const,
    provider: 'zai',
    model,
    modelSelectionRevision: 1,
  })),
}

beforeEach(() => {
  bridge = installMockClerum()
  Object.assign(bridge.rpc, modelTransport)
})
afterEach(() => {
  cleanup()
  resetHostModelSelectionStore()
  resetComposerDraftStore()
  uninstallMockClerum()
  vi.clearAllMocks()
})

async function mountedVisualController() {
  const rendered = renderController()
  await waitFor(() => expect(bridge.chat.getIndex).toHaveBeenCalled())
  await act(async () => {
    await loadHostModels(modelTransport, 'agent-x', null)
  })
  act(() => rendered.result.current.handleAddComposerImageAttachments([image]))
  return rendered
}

// The terminal handler releases the chat's task only after the reply is written
// to the store, and the real ChatStore writes it to disk. A second send issued
// before that write lands is refused while the first task still holds the chat.
async function waitForPersistedReply(chatId: string) {
  await waitFor(async () =>
    expect(
      (await bridge.persistedMessages('agent-x', chatId)).map(message => message.role)
    ).toEqual(['user', 'assistant'])
  )
}

describe('#654 visual send and recovery', () => {
  it('blocks a same-turn feature send until its admitted document is ready, then sends its exact bytes', async () => {
    const { result, draftOwnerId, rerender } = renderController()
    await waitFor(() => expect(bridge.chat.getIndex).toHaveBeenCalled())
    const ownerAgentById = new Map([[draftOwnerId, 'agent-x']])
    rerender({
      composerOwnerId: draftOwnerId,
      getComposerOwnerAgent: ownerId => ownerAgentById.get(ownerId) ?? null,
      isComposerOwnerLive: ownerId => ownerId === draftOwnerId,
      liveComposerOwnerIds: [draftOwnerId],
    })
    const bytes = new TextEncoder().encode('same-turn exact document bytes')
    let resolveRead!: (value: ArrayBuffer) => void
    const file = new File([bytes], 'same-turn.txt', { type: 'text/plain' })
    vi.spyOn(file, 'arrayBuffer').mockImplementation(
      () =>
        new Promise<ArrayBuffer>(resolve => {
          resolveRead = resolve
        })
    )

    let blockedSend!: Promise<void>
    act(() => {
      result.current.handleAddComposerFiles([file], '')
      blockedSend = result.current.handleSendAgentMessage('include this document', draftOwnerId)
    })
    await act(async () => blockedSend)
    expect(bridge.chat.create).not.toHaveBeenCalled()
    expect(bridge.rpc.invokeHostMessage).not.toHaveBeenCalled()
    expect(result.current.composerFileAttachments.map(item => item.status)).toEqual(['reading'])

    await act(async () => resolveRead(bytes.buffer))
    await waitFor(() => expect(result.current.composerFileAttachments[0]?.status).toBe('ready'))
    await act(async () => {
      await result.current.handleSendAgentMessage('include this document', draftOwnerId)
    })

    expect(bridge.rpc.invokeHostMessage).toHaveBeenCalledOnce()
    expect(bridge.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
      content: 'include this document',
      attachments: [
        expect.objectContaining({
          filename: 'same-turn.txt',
          dataBase64: btoa(String.fromCharCode(...bytes)),
        }),
      ],
    })
  })

  it('revalidates a carried image against the accepted destination before chat creation', async () => {
    const { result, draftOwnerId, rerender } = renderController({
      agentNames: ['agent-x', 'agent-y'],
    })
    await waitFor(() => expect(bridge.chat.getIndex).toHaveBeenCalled())
    await act(async () => {
      await loadHostModels(modelTransport, 'agent-x', null)
    })
    const ownerAgentById = new Map([[draftOwnerId, 'agent-x']])
    rerender({
      composerOwnerId: draftOwnerId,
      getComposerOwnerAgent: ownerId => ownerAgentById.get(ownerId) ?? null,
      isComposerOwnerLive: ownerId => ownerId === draftOwnerId,
      liveComposerOwnerIds: [draftOwnerId],
    })
    act(() => {
      result.current.handleAddComposerImageAttachments([
        {
          ...image,
          id: 'carried-image',
          name: 'carried-image.png',
          dataBase64: 'Y2FycmllZA==',
          sizeBytes: CODEX_COMPOSER_MAX_IMAGE_BYTES + 1,
        },
      ])
    })
    expect(result.current.composerImageAttachments.map(item => item.id)).toEqual(['carried-image'])
    const destinationCatalog: HostModelsResult = {
      ...catalog,
      provider: 'codex-subscription',
    }
    const destinationTransport = {
      getHostModels: vi.fn(async () => destinationCatalog),
      setHostModel: modelTransport.setHostModel,
    }
    await act(async () => {
      await loadHostModels(destinationTransport, 'agent-y', null)
    })
    ownerAgentById.set(draftOwnerId, 'agent-y')
    rerender({
      selectedAgent: 'agent-y',
      agentNames: ['agent-x', 'agent-y'],
      composerOwnerId: draftOwnerId,
      getComposerOwnerAgent: ownerId => ownerAgentById.get(ownerId) ?? null,
      isComposerOwnerLive: ownerId => ownerId === draftOwnerId,
      liveComposerOwnerIds: [draftOwnerId],
    })
    await act(async () => {
      await result.current.handleSendAgentMessage('inspect carried image', draftOwnerId)
    })

    expect(bridge.chat.create).not.toHaveBeenCalled()
    expect(bridge.rpc.invokeHostMessage).not.toHaveBeenCalled()
    expect(result.current.composerImageAttachments.map(item => item.id)).toEqual(['carried-image'])
    expect(result.current.agentError).toContain('carried-image.png is too large')
  })

  it('blocks pending images after selecting a text-only model, before creating a chat', async () => {
    const { result, draftOwnerId } = await mountedVisualController()
    await act(async () => {
      await selectHostModel(modelTransport, 'agent-x', null, 'glm-5.3')
    })
    await act(async () => {
      await result.current.handleSendAgentMessage('inspect', draftOwnerId)
    })
    expect(bridge.chat.create).not.toHaveBeenCalled()
    expect(bridge.rpc.invokeHostMessage).not.toHaveBeenCalled()
    expect(result.current.composerImageAttachments).toHaveLength(1)
    expect(result.current.agentError).toContain('not supported')
  })

  it('retains a synchronous error envelope without a success boolean and recovers only on explicit action', async () => {
    let reply!: (value: unknown) => void
    bridge.rpc.invokeHostMessage.mockReturnValue(
      new Promise(resolve => {
        reply = resolve
      })
    )
    const { result, spies, draftOwnerId } = await mountedVisualController()
    let send!: Promise<void>
    act(() => {
      send = result.current.handleSendAgentMessage('inspect this image', draftOwnerId)
    })
    await waitFor(() => expect(bridge.rpc.invokeHostMessage).toHaveBeenCalledTimes(1))
    const chat = result.current.activeChatId!
    act(() => setComposerDraft(chat, 'a newer draft', 'agent-x'))
    await act(async () => {
      reply({
        error: { code: 'LLM_IMAGE_INPUT_UNKNOWN', message: 'Evidence changed', retryable: false },
      })
      await send
    })
    expect(bridge.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
      model: 'glm-5.3-flash',
      attachments: [{ dataBase64: image.dataBase64 }],
    })
    expect(result.current.failedAgentSend).toMatchObject({
      agentRef: 'agent-x',
      chatId: chat,
      content: 'inspect this image',
    })
    expect(getComposerDraft(chat, 'agent-x')).toBe('a newer draft')
    act(() => result.current.handleRecoverFailedAgentSend())
    expect(getComposerDraft(chat, 'agent-x')).toBe('a newer draft')
    expect(spies.pushToast).toHaveBeenCalledWith(expect.stringContaining('current draft'), 'error')
    act(() => setComposerDraft(chat, '', 'agent-x'))
    act(() => result.current.handleRecoverFailedAgentSend())
    expect(getComposerDraft(chat, 'agent-x')).toBe('inspect this image')
    expect(result.current.composerImageAttachments[0]?.dataBase64).toBe(image.dataBase64)
    expect(result.current.failedAgentSend).toBeNull()
    expect(bridge.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
  })

  it('keeps the failed payload when its retry is blocked before dispatch (#654 M5)', async () => {
    bridge.rpc.invokeHostMessage.mockResolvedValueOnce({
      error: { code: 'LLM_IMAGE_INPUT_UNKNOWN', message: 'Evidence changed', retryable: false },
    })
    const { result, spies, draftOwnerId } = await mountedVisualController()
    await act(async () => {
      await result.current.handleSendAgentMessage('inspect this image', draftOwnerId)
    })
    const chat = result.current.activeChatId!
    expect(result.current.failedAgentSend?.attachments[0]?.dataBase64).toBe(image.dataBase64)

    // The chat now points at a text-only model, so the send-time guard refuses
    // the retry before it retains anything of its own.
    await act(async () => {
      await selectHostModel(modelTransport, 'agent-x', chat, 'glm-5.3')
    })
    await act(async () => {
      await result.current.handleRetryFailedAgentSend()
    })

    // Witness: the guard ran and refused the retry without dispatching it.
    expect(spies.pushToast).toHaveBeenCalledWith(
      expect.stringContaining('for model "glm-5.3"'),
      'error'
    )
    expect(bridge.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
    // The failed attempt's snapshot is the only copy of the image; it survives.
    expect(result.current.failedAgentSend?.attachments[0]?.dataBase64).toBe(image.dataBase64)
  })

  it('keeps asynchronous failure input with its original chat after the tracker releases it', async () => {
    bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'visual-task' })
    bridge.rpc.getTaskResult.mockResolvedValue({
      status: 'failed',
      error: {
        code: 'LLM_IMAGE_INPUT_UNSUPPORTED',
        message: 'Fallback cannot receive images',
        retryable: false,
      },
    })
    const { result, draftOwnerId } = await mountedVisualController()
    await act(async () => {
      await result.current.handleSendAgentMessage('inspect', draftOwnerId)
    })
    const originalChat = result.current.activeChatId!
    await waitFor(() => expect(bridge.hasProgressHandler('visual-task')).toBe(true))
    await act(async () => {
      await result.current.switchToChat('agent-x', 'another-chat')
    })
    await act(async () => {
      bridge.emitTaskProgress('visual-task', {
        type: 'terminal',
        data: { taskId: 'visual-task', status: 'failed' },
      })
    })
    await waitFor(() => expect(bridge.rpc.getTaskResult).toHaveBeenCalled())
    expect(result.current.failedAgentSend).toBeNull()
    expect(getComposerDraft('another-chat')).toBe('')
    await act(async () => {
      await result.current.switchToChat('agent-x', originalChat)
    })
    await waitFor(() =>
      expect(result.current.failedAgentSend?.attachments[0]?.dataBase64).toBe(image.dataBase64)
    )
    act(() => result.current.handleDiscardFailedAgentSend())
    expect(result.current.failedAgentSend).toBeNull()
  })

  // #654 H1 — the send IS the conditional write, so its ack carries the revision
  // that write produced. A client that keeps the revision it read before sending
  // arms the next send with a revision the server has already superseded, and
  // loses a race it had won.
  it('sends the second image with the revision acknowledged by the first send', async () => {
    // The first image rides on a model the session does not run on yet, so the
    // Host writes the selection and acknowledges the revision that write
    // produced (0 → 1).
    bridge.rpc.invokeHostMessage.mockResolvedValue({
      success: true,
      taskId: 'visual-task-1',
      modelSelectionRevision: 1,
    })
    bridge.rpc.getTaskResult.mockResolvedValue({ status: 'completed', response: 'ok' })
    const { result, draftOwnerId } = await mountedVisualController()
    await act(async () => {
      await selectHostModel(modelTransport, 'agent-x', null, 'glm-5.3-vision')
    })

    await act(async () => {
      await result.current.handleSendAgentMessage('first image', draftOwnerId)
    })
    const chatId = result.current.activeChatId!
    await waitFor(() => expect(bridge.hasProgressHandler('visual-task-1')).toBe(true))
    await act(async () => {
      bridge.emitTaskProgress('visual-task-1', {
        type: 'terminal',
        data: { taskId: 'visual-task-1', status: 'completed' },
      })
    })
    await waitFor(() => expect(bridge.rpc.getTaskResult).toHaveBeenCalled())
    await waitForPersistedReply(chatId)

    // The chat now exists, so its own catalog read settles — carrying the server's
    // OWN revision 0, which is older than the ack and must not overwrite it.
    await act(async () => {
      await loadHostModels(modelTransport, 'agent-x', chatId)
    })
    act(() => result.current.handleAddComposerImageAttachments([image]))
    await act(async () => {
      await result.current.handleSendAgentMessage('second image')
    })

    expect(bridge.rpc.invokeHostMessage).toHaveBeenCalledTimes(2)
    // Witness: the first send carried the revision READ from the catalog…
    expect(bridge.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
      model: 'glm-5.3-vision',
      modelSelectionRevision: 0,
    })
    // …and the second carries the one the first send's ack produced.
    expect(bridge.rpc.invokeHostMessage.mock.calls[1]?.[1]).toMatchObject({
      model: 'glm-5.3-vision',
      modelSelectionRevision: 1,
    })
  })

  // #654 M3 — an image send on the model the session already runs on (here the
  // Host default, with no explicit selection) is admitted without a write, so
  // its ack carries the CURRENT revision, unchanged. Adopting it must leave the
  // selection settled and the next image send armed with that same revision.
  it('keeps the selection settled when the ack reports an unchanged revision', async () => {
    bridge.rpc.invokeHostMessage.mockResolvedValue({
      success: true,
      taskId: 'visual-task-1',
      modelSelectionRevision: 0,
    })
    bridge.rpc.getTaskResult.mockResolvedValue({ status: 'completed', response: 'ok' })
    const { result, draftOwnerId } = await mountedVisualController()

    await act(async () => {
      await result.current.handleSendAgentMessage('first image', draftOwnerId)
    })
    const chatId = result.current.activeChatId!
    await waitFor(() => expect(bridge.hasProgressHandler('visual-task-1')).toBe(true))
    // The ack was adopted for the chat it created: same model, same revision,
    // nothing pending, nothing conflicted, and images still allowed.
    expect(readHostModelSelection('agent-x', chatId)).toMatchObject({
      effectiveModel: 'glm-5.3-flash',
      confirmedRevision: 0,
      intentModel: null,
      pending: false,
      conflicted: false,
      selectionUnsettled: false,
    })
    await act(async () => {
      bridge.emitTaskProgress('visual-task-1', {
        type: 'terminal',
        data: { taskId: 'visual-task-1', status: 'completed' },
      })
    })
    await waitFor(() => expect(bridge.rpc.getTaskResult).toHaveBeenCalled())
    await waitForPersistedReply(chatId)

    await act(async () => {
      await loadHostModels(modelTransport, 'agent-x', chatId)
    })
    expect(readHostModelSelection('agent-x', chatId).canAttachImages).toBe(true)
    act(() => result.current.handleAddComposerImageAttachments([image]))
    await act(async () => {
      await result.current.handleSendAgentMessage('second image')
    })

    // Witness: both image sends were dispatched; each still carries the model
    // and the revision the CAS needs, and the second reuses the unchanged one.
    expect(bridge.rpc.invokeHostMessage).toHaveBeenCalledTimes(2)
    for (const call of bridge.rpc.invokeHostMessage.mock.calls) {
      expect(call[1]).toMatchObject({ model: 'glm-5.3-flash', modelSelectionRevision: 0 })
    }
    expect(readHostModelSelection('agent-x', chatId)).toMatchObject({
      effectiveModel: 'glm-5.3-flash',
      confirmedRevision: 0,
      conflicted: false,
    })
  })

  it('does not resurrect input when a POST fails after a team change', async () => {
    let reject!: (reason: Error) => void
    bridge.rpc.invokeHostMessage.mockReturnValue(
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise
      })
    )
    const { result, draftOwnerId } = await mountedVisualController()
    let send!: Promise<void>
    act(() => {
      send = result.current.handleSendAgentMessage('private draft for this session', draftOwnerId)
    })
    await waitFor(() => expect(bridge.rpc.invokeHostMessage).toHaveBeenCalled())
    await act(async () => result.current.teardownTeamActivity())
    await act(async () => {
      reject(new Error('offline'))
      await send
    })
    expect(result.current.failedAgentSend).toBeNull()
    expect(result.current.agentError).toBeNull()
    // Witness: the outgoing turn was persisted once, before the POST. The real
    // store keeps that write in `upsertMessages`; the failure path added none.
    expect(bridge.chat.upsertMessages).toHaveBeenCalledTimes(1)
    expect(bridge.chat.appendMessages).not.toHaveBeenCalled()
  })
})
