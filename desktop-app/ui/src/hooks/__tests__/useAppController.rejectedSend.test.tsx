// @vitest-environment jsdom
/**
 * A send the server rejects, on the real coordinator and the real IPC error
 * producers. A generic rejection (a 401, or a 403 whose follow-up read does not
 * deny the agent) returns the input to the composer with no message, keeps the
 * agent selected and withdraws the rejected turn. A loss of access holds or
 * revokes the agent as before; the input waits for the user in the composer, or
 * behind Recover input when the send carried attachments. Where the input waits
 * behind Recover input, the composer shows the sentence for the failure's kind
 * and keeps the raw error under Technical details.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import fc from 'fast-check'
import {
  getComposerDraft,
  getComposerDraftRevision,
  isComposerDraftOwnerAttachmentLive,
  isComposerDraftOwnerHandoffActive,
  isComposerDraftOwnerRetired,
  resetComposerDraftStore,
  setComposerDraft,
} from '@lib/composerDraftStore'
import { activeWorkspaceTab } from '@lib/workspaceTabs'
import {
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import {
  ipcGenericForbidden,
  ipcHostAccessDenied,
  ipcHostAccessRevoked,
  ipcHttpError,
} from '../domain/__tests__/__fixtures__/ipcErrors'
import { type MockClerum, uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'
import { useComposerDraft } from '../useComposerDraft'

const AGENT = 'agent-x'
const REFERENCE = {
  id: 'plugin-ref',
  type: 'plugin',
  namespace: 'ns',
  name: 'helper',
  label: 'helper plugin',
} as const

type App = ReturnType<typeof renderAppController>
type SendError = () => Promise<Error>

const networkError: SendError = async () => new Error('network down')
const http401: SendError = () =>
  ipcHttpError('rpc:invokeHostMessage', 401, 'Unauthorized', { error: 'expired' })

// The alert a send kept behind Recover input shows for its kind.
const AUTH_ALERT =
  'Access issue while sending to this agent. You may not have access to this agent anymore. Sign in again or ask an admin for access.'
const NETWORK_ALERT =
  'Temporary connection issue while sending to the agent. Temporary connectivity issue. Retry in a few seconds or check backend health.'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// After a 403 the send's follow-up read is the wake-free status probe of the host.

function serverTurn(number: number, userInput: string, response: string) {
  return {
    number,
    user_input: userInput,
    response,
    started_at: new Date(Date.UTC(2026, 0, 1, 0, number)).toISOString(),
    completed_at: new Date(Date.UTC(2026, 0, 1, 0, number, 30)).toISOString(),
  }
}

describe('useAppController: a send the server rejects', () => {
  let unmount: (() => void) | undefined

  afterEach(() => {
    cleanup()
    unmount?.()
    unmount = undefined
    vi.restoreAllMocks()
    uninstallMockClerum()
    resetComposerDraftStore()
  })

  async function boot() {
    const { clerum, handle } = installAppControllerClerum({ agentNames: [AGENT, 'agent-y'] })
    // The harness default answers a fixed empty index; read the real store's.
    clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
    const app = renderAppController()
    unmount = app.unmount
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false })
    })
    await waitFor(() => expect(app.result.current.selectedAgent).toBe(AGENT))
    return { app, clerum, handle }
  }

  it('retains the originating blank owner on a promoted failure so Discard ends its handoff', async () => {
    const { app, clerum } = await boot()
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (blank?.kind !== 'chat' || blank.chat?.chatId !== null || !blank.draftOwnerId) {
      throw new Error('The test needs an owned blank composer')
    }
    const ownerId = blank.draftOwnerId
    clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await networkError())

    await send(app, 'first send that fails after promotion')
    await waitFor(() => expect(app.result.current.activeChatId).not.toBeNull())
    await waitFor(() => expect(app.result.current.failedAgentSend).not.toBeNull())
    expect(app.result.current.failedAgentSend?.workspaceTabId).toBe(ownerId)
    expect(isComposerDraftOwnerHandoffActive(ownerId)).toBe(true)

    act(() => app.result.current.handleDiscardFailedAgentSend())

    expect(isComposerDraftOwnerHandoffActive(ownerId)).toBe(false)
    expect(isComposerDraftOwnerAttachmentLive(ownerId)).toBe(false)
    expect(app.result.current.failedAgentSend).toBeNull()
  })

  it('keeps the originating owner on a rejected send of the visible chat so Discard ends its handoff', async () => {
    const { app, clerum } = await boot()
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (blank?.kind !== 'chat' || blank.chat?.chatId !== null || !blank.draftOwnerId) {
      throw new Error('The test needs an owned blank composer')
    }
    const ownerId = blank.draftOwnerId
    const { post, pendingSend } = await sendHeldAtPost(app, clerum, 'first message')
    await waitFor(() => expect(app.result.current.activeChatId).not.toBeNull())
    const chatId = app.result.current.activeChatId as string
    // A newer draft in the promoted chat keeps the rejected payload out of the composer.
    act(() => {
      expect(setComposerDraft(chatId, 'a newer draft', AGENT)).toBe(true)
    })

    post.reject(await ipcGenericForbidden('rpc:invokeHostMessage'))
    await act(async () => pendingSend)

    await waitFor(() =>
      expect(app.result.current.failedAgentSend).toMatchObject({
        content: 'first message',
        chatId,
        workspaceTabId: ownerId,
      })
    )
    expect(isComposerDraftOwnerHandoffActive(ownerId)).toBe(true)

    act(() => app.result.current.handleDiscardFailedAgentSend())

    expect(isComposerDraftOwnerHandoffActive(ownerId)).toBe(false)
    expect(app.result.current.failedAgentSend).toBeNull()
  })

  it('recovers a promoted failure through the originating handoff owner', async () => {
    const { app, clerum } = await boot()
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (blank?.kind !== 'chat' || blank.chat?.chatId !== null || !blank.draftOwnerId) {
      throw new Error('The test needs an owned blank composer')
    }
    const ownerId = blank.draftOwnerId
    await addReference(app)
    clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await networkError())

    await send(app, 'recover this promoted send')
    await waitFor(() => expect(app.result.current.failedAgentSend).not.toBeNull())
    expect(app.result.current.failedAgentSend?.workspaceTabId).toBe(ownerId)

    act(() => app.result.current.handleRecoverFailedAgentSend(ownerId))

    expect(getComposerDraft(app.result.current.activeChatId, AGENT)).toBe(
      'recover this promoted send'
    )
    expect(app.result.current.composerReferenceAttachments.map(item => item.id)).toEqual([
      REFERENCE.id,
    ])
    expect(isComposerDraftOwnerHandoffActive(ownerId)).toBe(true)
    expect(app.result.current.failedAgentSend).toBeNull()
  })

  async function createChat(app: App): Promise<string> {
    await act(async () => {
      await app.result.current.handleCreateChat()
    })
    await waitFor(() => expect(app.result.current.activeChatId).not.toBeNull())
    return app.result.current.activeChatId as string
  }

  /** A chat whose transcript already holds server turn 1, visible and stored. */
  async function createChatWithServerTurn(app: App, clerum: MockClerum): Promise<string> {
    const chatId = await createChat(app)
    const first = serverTurn(1, 'first question', 'first answer')
    clerum.rpc.loadSessionMessages.mockResolvedValue({
      agent: AGENT,
      chatId,
      state: 'idle',
      totalTurns: 1,
      turns: [first],
    })
    await act(async () => {
      await app.result.current.handleSelectChat(chatId)
    })
    await waitFor(() =>
      expect(app.result.current.chatMessages.map(message => message.content)).toEqual([
        'first question',
        'first answer',
      ])
    )
    return chatId
  }

  async function addReference(app: App) {
    act(() => app.result.current.handleAddComposerReferenceAttachments([REFERENCE] as never))
    await waitFor(() => expect(app.result.current.composerReferenceAttachments).toHaveLength(1))
  }

  async function addDocument(app: App, text: string) {
    const note = new File(['rejected send attachment'], 'notes.txt', { type: 'text/plain' })
    act(() => app.result.current.handleAddComposerFiles([note], text))
    await waitFor(() =>
      expect(app.result.current.composerFileAttachments.map(file => file.status)).toEqual(['ready'])
    )
  }

  async function send(app: App, text: string) {
    await act(async () => {
      await sendFromCurrentComposer(app, text)
    })
  }

  function sendFromCurrentComposer(app: App, text: string) {
    const active = activeWorkspaceTab(app.result.current.workspaceTabs)
    const ownerId =
      active?.kind === 'chat' && active.chat?.chatId === null ? active.draftOwnerId : undefined
    return app.result.current.handleSendAgentMessage(text, ownerId)
  }

  const visibleUserTurns = (app: App, text: string) =>
    app.result.current.chatMessages.filter(
      message => message.role === 'user' && message.content === text
    )

  const storedUserTurns = async (clerum: MockClerum, chatId: string, text: string) =>
    (await clerum.persistedMessages(AGENT, chatId)).filter(
      message => message.role === 'user' && message.content === text
    )

  /** The id of the optimistic user turn the send wrote for `text`. */
  function writtenTurnId(clerum: MockClerum, chatId: string, text: string): string {
    const call = clerum.chat.upsertMessages.mock.calls.find(
      ([agentRef, callChatId, messages]) =>
        agentRef === AGENT &&
        callChatId === chatId &&
        (messages as Array<{ role: string; content: string }>).some(
          message => message.role === 'user' && message.content === text
        )
    )
    const message = (
      call?.[2] as Array<{ id: string; role: string; content: string }> | undefined
    )?.find(candidate => candidate.role === 'user' && candidate.content === text)
    if (!message) throw new Error(`No user turn with "${text}" was written to chat ${chatId}`)
    return message.id
  }

  async function reselect(app: App, clerum: MockClerum, chatId: string) {
    // The catalog lists no session, so the newest chat is the one this device wrote.
    clerum.catalogServer.setRows([])
    clerum.rpc.loadSessionMessages.mockReset()
    clerum.rpc.loadSessionMessages.mockResolvedValue({
      agent: AGENT,
      chatId,
      state: 'idle',
      totalTurns: 0,
      turns: [],
    })
    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, { selectLatest: true })
    })
    await waitFor(() => expect(app.result.current.selectedAgent).toBe(AGENT))
    await waitFor(() => expect(app.result.current.activeChatId).toBe(chatId))
  }

  /** Starts a send whose POST stays pending until the returned `post` settles. */
  async function sendHeldAtPost(app: App, clerum: MockClerum, text: string) {
    const post = deferred<never>()
    const callsBefore = clerum.rpc.invokeHostMessage.mock.calls.length
    clerum.rpc.invokeHostMessage.mockImplementationOnce(() => post.promise)
    let pendingSend!: Promise<void>
    act(() => {
      pendingSend = sendFromCurrentComposer(app, text)
    })
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(callsBefore + 1))
    return { post, pendingSend }
  }

  /** Another path holds the agent: a read of the chat's transcript is denied. */
  async function holdByDeniedRead(app: App, clerum: MockClerum, chatId: string, denial: Error) {
    clerum.rpc.loadSessionMessages.mockRejectedValue(denial)
    await act(async () => {
      await app.result.current.handleSelectChat(chatId)
    })
    await waitFor(() => expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(true))
  }

  /** After access returns: the text is in the draft and the turn is gone. */
  async function expectInputReturnedAfterReselect(
    app: App,
    clerum: MockClerum,
    chatId: string,
    text: string
  ) {
    await reselect(app, clerum, chatId)
    expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe(text)
    expect.soft(await storedUserTurns(clerum, chatId, text), 'stored turn').toHaveLength(0)
    expect.soft(visibleUserTurns(app, text), 'visible turn').toHaveLength(0)
  }

  describe('a generic rejection returns the input and keeps the agent', () => {
    const rows: Array<{
      label: string
      sendError: SendError
      readError: SendError | null
      chat: 'existing' | 'created by the send'
      document: boolean
    }> = [
      { label: '401', sendError: http401, readError: null, chat: 'existing', document: false },
      {
        label: '401',
        sendError: http401,
        readError: null,
        chat: 'created by the send',
        document: false,
      },
      {
        label: 'generic 403 with a readable read',
        sendError: () => ipcGenericForbidden('rpc:invokeHostMessage'),
        readError: null,
        chat: 'existing',
        document: true,
      },
      {
        label: 'generic 403 with a readable read',
        sendError: () => ipcGenericForbidden('rpc:invokeHostMessage'),
        readError: null,
        chat: 'created by the send',
        document: false,
      },
      {
        label: 'generic 403 with a read that fails 503',
        sendError: () => ipcGenericForbidden('rpc:invokeHostMessage'),
        readError: () =>
          ipcHttpError('rpc:getHostStatus', 500, 'Internal Server Error', {
            error: 'Internal Server Error',
          }),
        chat: 'existing',
        document: false,
      },
      {
        label: 'generic 403 with a read that fails 503',
        sendError: () => ipcGenericForbidden('rpc:invokeHostMessage'),
        readError: () =>
          ipcHttpError('rpc:getHostStatus', 500, 'Internal Server Error', {
            error: 'Internal Server Error',
          }),
        chat: 'created by the send',
        document: false,
      },
    ]

    it.each(rows)(
      '$label, chat $chat, document $document',
      async ({ sendError, readError, chat, document }) => {
        const { app, clerum } = await boot()
        if (chat === 'existing') await createChat(app)
        const text = 'text the server rejects'
        await addReference(app)
        if (document) await addDocument(app, text)
        const sendFailure = await sendError()
        const readFailure = readError ? await readError() : null
        clerum.rpc.invokeHostMessage.mockImplementationOnce(async () => {
          if (readFailure) {
            clerum.rpc.getHostStatus.mockRejectedValue(readFailure)
          }
          throw sendFailure
        })
        const toastsBefore = app.result.current.toasts.length

        await send(app, text)

        // Step 1, the liveness witness for every step below.
        expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
        const chatId = app.result.current.activeChatId as string
        expect(chatId).not.toBeNull()
        // Step 2.
        expect.soft(app.result.current.selectedAgent, 'step 2: selected agent').toBe(AGENT)
        expect.soft(app.result.current.isHostAccessBlocked(AGENT), 'step 2: blocked').toBe(false)
        // Step 3.
        expect.soft(getComposerDraft(chatId, AGENT), 'step 3: draft').toBe(text)
        expect
          .soft(
            app.result.current.composerReferenceAttachments.map(reference => reference.id),
            'step 3: references'
          )
          .toEqual([REFERENCE.id])
        if (document) {
          expect
            .soft(
              app.result.current.composerFileAttachments.map(file => file.filename),
              'step 3: documents'
            )
            .toEqual(['notes.txt'])
        }
        // Step 4. Witnesses for these negatives: steps 1 and 3.
        expect.soft(app.result.current.agentError, 'step 4: agent error').toBeNull()
        expect.soft(app.result.current.failedAgentSend, 'step 4: failed send').toBeNull()
        expect.soft(app.result.current.toasts.slice(toastsBefore), 'step 4: toasts').toEqual([])
        // Step 5. Witness: the turn was written before the POST.
        expect(() => writtenTurnId(clerum, chatId, text)).not.toThrow()
        await waitFor(async () => {
          expect.soft(visibleUserTurns(app, text), 'step 5: visible turn').toHaveLength(0)
          expect
            .soft(await storedUserTurns(clerum, chatId, text), 'step 5: stored turn')
            .toHaveLength(0)
        })

        // Step 6: a second send is accepted.
        clerum.rpc.getHostStatus.mockReset()
        clerum.rpc.getHostStatus.mockResolvedValue({ hostRef: AGENT })
        await send(app, text)
        expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(2)
        await waitFor(async () =>
          expect(await storedUserTurns(clerum, chatId, text)).not.toHaveLength(0)
        )
        expect.soft(visibleUserTurns(app, text), 'step 6: visible turns').toHaveLength(1)
        expect
          .soft(await storedUserTurns(clerum, chatId, text), 'step 6: stored turns')
          .toHaveLength(1)
      }
    )
  })

  describe('a loss of access holds the agent and keeps the input', () => {
    const rows: Array<{ label: string; sendError: SendError; readError: SendError | null }> = [
      {
        label: 'host_access_revoked on the send',
        sendError: () => ipcHostAccessRevoked('rpc:invokeHostMessage'),
        readError: null,
      },
      {
        label: 'generic 403 with the read answering host_access_revoked',
        sendError: () => ipcGenericForbidden('rpc:invokeHostMessage'),
        readError: () => ipcHostAccessRevoked('rpc:getHostStatus'),
      },
      {
        label: 'host_access_denied with a denied read',
        sendError: () => ipcHostAccessDenied('rpc:invokeHostMessage'),
        readError: () => ipcHostAccessDenied('rpc:getHostStatus'),
      },
    ]
    const payloads = [
      { payload: 'text only', withReference: false },
      { payload: 'text and a reference', withReference: true },
    ] as const

    it.each(rows.flatMap(row => payloads.map(payload => ({ ...row, ...payload }))))(
      '$label, $payload',
      async ({ sendError, readError, withReference }) => {
        const { app, clerum } = await boot()
        const chatId = await createChat(app)
        const text = 'text sent as access is lost'
        if (withReference) await addReference(app)
        const sendFailure = await sendError()
        const readFailure = readError ? await readError() : null
        clerum.rpc.invokeHostMessage.mockImplementationOnce(async () => {
          if (readFailure) clerum.rpc.getHostStatus.mockRejectedValue(readFailure)
          throw sendFailure
        })
        const toastsBefore = app.result.current.toasts.length

        await send(app, text)

        // Step 1.
        expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
        // Step 2: the hold is as today.
        await waitFor(() => expect(app.result.current.selectedAgent).toBeNull())
        expect.soft(app.result.current.isHostAccessBlocked(AGENT), 'step 2: blocked').toBe(true)
        expect.soft(app.result.current.toasts.slice(toastsBefore), 'step 2: toasts').toEqual([])

        // Step 3: the read answers again and the agent is reselected.
        await reselect(app, clerum, chatId)
        expect
          .soft(await storedUserTurns(clerum, chatId, text), 'step 3: stored turn')
          .toHaveLength(0)
        expect.soft(visibleUserTurns(app, text), 'step 3: visible turn').toHaveLength(0)
        if (!withReference) {
          expect.soft(getComposerDraft(chatId, AGENT), 'step 3: draft').toBe(text)
          expect.soft(app.result.current.failedAgentSend, 'step 3: failed send').toBeNull()
          return
        }
        // Step 4: text and reference wait together behind Recover input.
        expect.soft(getComposerDraft(chatId, AGENT), 'step 4: draft').toBe('')
        await waitFor(() => expect(app.result.current.failedAgentSend).not.toBeNull())
        expect.soft(app.result.current.failedAgentSend?.content, 'step 4: retained text').toBe(text)
        expect
          .soft(
            app.result.current.failedAgentSend?.references.map(reference => reference.id),
            'step 4: retained reference'
          )
          .toEqual([REFERENCE.id])
        act(() => {
          app.result.current.handleRecoverFailedAgentSend()
        })
        expect.soft(getComposerDraft(chatId, AGENT), 'step 4: recovered draft').toBe(text)
        expect
          .soft(
            app.result.current.composerReferenceAttachments.map(reference => reference.id),
            'step 4: recovered reference'
          )
          .toEqual([REFERENCE.id])
      }
    )
  })

  describe("a failure that is not a rejection keeps today's error (control)", () => {
    it.each([
      { label: 'a network error', sendError: networkError },
      {
        label: 'a 503',
        sendError: () =>
          ipcHttpError('rpc:invokeHostMessage', 503, 'Service Unavailable', { error: 'down' }),
      },
      {
        label: 'a 404',
        sendError: () => ipcHttpError('rpc:invokeHostMessage', 404, 'Not Found', { error: 'gone' }),
      },
      {
        label: 'a 413',
        sendError: () =>
          ipcHttpError('rpc:invokeHostMessage', 413, 'Payload Too Large', {
            error: 'request entity too large',
          }),
      },
    ])('$label', async ({ sendError }) => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text that fails to send'
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await sendError())
      const toastsBefore = app.result.current.toasts.length

      await send(app, text)

      expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(app.result.current.failedAgentSend).not.toBeNull())
      expect(app.result.current.agentError).not.toBeNull()
      expect(app.result.current.failedAgentSend?.content).toBe(text)
      const kind = app.result.current.failedAgentSend?.kind
      expect(app.result.current.toasts.slice(toastsBefore).map(toast => toast.text)).toContain(
        kind === 'waking'
          ? 'Agent is waking up — message not sent yet.'
          : `Message failed (${kind}).`
      )
      expect(getComposerDraft(chatId, AGENT)).toBe('')
      await waitFor(async () =>
        expect(await storedUserTurns(clerum, chatId, text)).toEqual([
          expect.objectContaining({ preserveLocal: true }),
        ])
      )
      // Witness for this negative: the send ran and recorded its failure above.
      expect(clerum.chat.removeMessages).not.toHaveBeenCalled()
    })
  })

  describe('an agent held by another path', () => {
    it.each<[string, SendError]>([
      [
        'held by a denied transcript read while the POST is pending, then the POST is denied',
        () => ipcHostAccessRevoked('rpc:invokeHostMessage'),
      ],
    ])('%s', async (_label, postError) => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text for the held agent'
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
      await holdByDeniedRead(
        app,
        clerum,
        chatId,
        await ipcHostAccessRevoked('rpc:loadSessionMessages')
      )
      const failure = await postError()
      await act(async () => {
        post.reject(failure)
        await pendingSend
      })

      await expectInputReturnedAfterReselect(app, clerum, chatId, text)
    })

    it('held while the send waits for the activity stream, before the POST', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text held before the POST'
      const activity = deferred<() => Promise<void>>()
      const activityCallsBefore = clerum.rpc.subscribeHostActivity.mock.calls.length
      clerum.rpc.subscribeHostActivity.mockImplementationOnce(() => activity.promise)
      let pendingSend!: Promise<void>
      act(() => {
        pendingSend = sendFromCurrentComposer(app, text)
      })
      await waitFor(() =>
        expect(clerum.rpc.subscribeHostActivity.mock.calls.length).toBeGreaterThan(
          activityCallsBefore
        )
      )
      await holdByDeniedRead(
        app,
        clerum,
        chatId,
        await ipcHostAccessRevoked('rpc:loadSessionMessages')
      )
      await act(async () => {
        activity.resolve(async () => undefined)
        await pendingSend
      })
      // Witness: the send stopped before its POST.
      expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()

      await expectInputReturnedAfterReselect(app, clerum, chatId, text)
    })

    it.each<[string, SendError]>([
      ['a network error', networkError],
      [
        'a 504',
        () =>
          ipcHttpError('rpc:invokeHostMessage', 504, 'Gateway Timeout', {
            error: 'upstream timeout',
          }),
      ],
      ['a 404', () => ipcHttpError('rpc:invokeHostMessage', 404, 'Not Found', { error: 'gone' })],
    ])(
      'held while the POST is pending, then the POST fails without a rejection: %s keeps the turn and offers the input back',
      async (_label, postError) => {
        const { app, clerum } = await boot()
        const chatId = await createChat(app)
        const text = 'text for the held agent'
        const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
        await holdByDeniedRead(
          app,
          clerum,
          chatId,
          await ipcHostAccessRevoked('rpc:loadSessionMessages')
        )
        const failure = await postError()
        await act(async () => {
          post.reject(failure)
          await pendingSend
        })
        await reselect(app, clerum, chatId)
        const stored = await storedUserTurns(clerum, chatId, text)

        // Witness: the send reached the Host once, and its failure was retained.
        expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
        expect(app.result.current.failedAgentSend).not.toBeNull()
        expect
          .soft(stored, 'stored turn')
          .toEqual([expect.objectContaining({ preserveLocal: true })])
        expect.soft(visibleUserTurns(app, text), 'visible turn').toHaveLength(1)
        expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe('')
        expect.soft(app.result.current.failedAgentSend?.content, 'retained input').toBe(text)
        expect.soft(clerum.chat.removeMessages, 'removal').not.toHaveBeenCalled()
      }
    )

    it('held while the POST is pending, with a reference, then a network error: the kept send shows the network sentence', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text with a reference for the held agent'
      await addReference(app)
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
      await holdByDeniedRead(
        app,
        clerum,
        chatId,
        await ipcHostAccessRevoked('rpc:loadSessionMessages')
      )
      const failure = await networkError()
      await act(async () => {
        post.reject(failure)
        await pendingSend
      })
      await reselect(app, clerum, chatId)
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      const stored = await storedUserTurns(clerum, chatId, text)

      // Witness: the send was posted once.
      expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
      expect.soft(stored, 'stored turn').toEqual([expect.objectContaining({ preserveLocal: true })])
      expect.soft(clerum.chat.removeMessages, 'removal').not.toHaveBeenCalled()
      expect.soft(app.result.current.failedAgentSend?.kind, 'kind').toBe('network')
      expect.soft(app.result.current.failedAgentSend?.references, 'references').toHaveLength(1)
      expect.soft(app.result.current.agentError, 'alert').toBe(NETWORK_ALERT)
    })

    /** Starts a send whose activity subscription stays pending. */
    async function sendHeldAtStream(app: App, clerum: MockClerum, text: string) {
      const activity = deferred<() => Promise<void>>()
      const activityCallsBefore = clerum.rpc.subscribeHostActivity.mock.calls.length
      clerum.rpc.subscribeHostActivity.mockImplementationOnce(() => activity.promise)
      let pendingSend!: Promise<void>
      act(() => {
        pendingSend = sendFromCurrentComposer(app, text)
      })
      // Witness: the send reached the subscription, inside the try.
      await waitFor(() =>
        expect(clerum.rpc.subscribeHostActivity.mock.calls.length).toBeGreaterThan(
          activityCallsBefore
        )
      )
      return { activity, pendingSend }
    }

    it.each<[string, SendError]>([
      ['a network error', networkError],
      ['a 403', () => ipcGenericForbidden('rpc:invokeHostMessage')],
    ])(
      'held while the activity stream opens, then the stream fails with %s: the send was never posted, so the turn is withdrawn and the text returns',
      async (_label, streamError) => {
        const { app, clerum } = await boot()
        const chatId = await createChat(app)
        const text = 'text whose stream fails while the agent is held'
        const { activity, pendingSend } = await sendHeldAtStream(app, clerum, text)
        await holdByDeniedRead(
          app,
          clerum,
          chatId,
          await ipcHostAccessRevoked('rpc:loadSessionMessages')
        )
        const failure = await streamError()
        await act(async () => {
          activity.reject(failure)
          await pendingSend
        })
        await reselect(app, clerum, chatId)
        const stored = await storedUserTurns(clerum, chatId, text)

        // Witness: nothing was posted, and the withdrawal ran.
        expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
        expect.soft(clerum.chat.removeMessages, 'removal').toHaveBeenCalledTimes(1)
        expect.soft(stored, 'stored turn').toHaveLength(0)
        expect.soft(visibleUserTurns(app, text), 'visible turn').toHaveLength(0)
        expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe(text)
        expect.soft(app.result.current.failedAgentSend, 'retained failure').toBeNull()
      }
    )

    it('held while the activity stream opens, with a reference, then the stream fails: the input waits behind Recover input under the network sentence', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text with a reference whose stream fails while held'
      await addReference(app)
      const { activity, pendingSend } = await sendHeldAtStream(app, clerum, text)
      await holdByDeniedRead(
        app,
        clerum,
        chatId,
        await ipcHostAccessRevoked('rpc:loadSessionMessages')
      )
      await act(async () => {
        activity.reject(new Error('network down'))
        await pendingSend
      })
      await reselect(app, clerum, chatId)
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      const stored = await storedUserTurns(clerum, chatId, text)

      // Witness: nothing was posted.
      expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
      expect.soft(clerum.chat.removeMessages, 'removal').toHaveBeenCalledTimes(1)
      expect.soft(stored, 'stored turn').toHaveLength(0)
      expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe('')
      expect.soft(app.result.current.failedAgentSend?.references, 'references').toHaveLength(1)
      expect.soft(app.result.current.failedAgentSend?.kind, 'kind').toBe('network')
      expect.soft(app.result.current.failedAgentSend?.message, 'detail').toBe('network down')
      expect.soft(app.result.current.agentError, 'alert').toBe(NETWORK_ALERT)
    })
  })

  describe('the composer changed while the POST was pending', () => {
    it("a new draft in the send's chat stays, and the rejected input is retained", async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text rejected after a new draft'
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
      act(() => {
        setComposerDraft(chatId, 'a newer draft', AGENT)
      })
      const rejection = await ipcGenericForbidden('rpc:invokeHostMessage')
      await act(async () => {
        post.reject(rejection)
        await pendingSend
      })

      expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe('a newer draft')
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      const toastsBefore = app.result.current.toasts.length
      act(() => {
        app.result.current.handleRecoverFailedAgentSend()
      })
      expect(app.result.current.toasts.slice(toastsBefore).map(toast => toast.text)).toEqual([
        'Keep or clear the current draft before recovering the earlier input.',
      ])
    })

    it.each([
      { payload: 'text and a reference', withReference: true },
      { payload: 'text only', withReference: false },
    ])(
      'a send from chat A rejected while chat B of the same agent is shown: $payload',
      async ({ withReference }) => {
        const { app, clerum } = await boot()
        const chatB = await createChat(app)
        const chatA = await createChat(app)
        expect(chatA).not.toBe(chatB)
        const text = 'text from chat A'
        if (withReference) await addReference(app)
        const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
        await act(async () => {
          await app.result.current.handleSelectChat(chatB)
        })
        await waitFor(() => expect(app.result.current.activeChatId).toBe(chatB))
        const referencesOnB = app.result.current.composerReferenceAttachments.map(
          reference => reference.id
        )
        const rejection = await ipcGenericForbidden('rpc:invokeHostMessage')
        await act(async () => {
          post.reject(rejection)
          await pendingSend
        })

        expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
        expect
          .soft(
            app.result.current.composerReferenceAttachments.map(reference => reference.id),
            'composer on chat B'
          )
          .toEqual(referencesOnB)
        if (!withReference) {
          expect.soft(getComposerDraft(chatA, AGENT), 'draft of chat A').toBe(text)
          await act(async () => {
            await app.result.current.handleSelectChat(chatA)
          })
          await waitFor(() => expect(app.result.current.activeChatId).toBe(chatA))
          expect.soft(app.result.current.failedAgentSend, 'nothing retained').toBeNull()
          return
        }
        expect.soft(getComposerDraft(chatA, AGENT), 'draft of chat A').toBe('')
        await act(async () => {
          await app.result.current.handleSelectChat(chatA)
        })
        await waitFor(() => expect(app.result.current.activeChatId).toBe(chatA))
        // Witness: the reference is in the retained failure.
        await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
        expect(
          app.result.current.failedAgentSend?.references.map(reference => reference.id)
        ).toEqual([REFERENCE.id])
      }
    )
  })

  describe('a Retry answered with a 401', () => {
    it.each([
      { composer: 'empty', draft: '' },
      { composer: 'with a draft', draft: 'a draft typed after the failure' },
    ])('composer $composer', async ({ draft }) => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text retried after a network failure'
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await networkError())
      await send(app, text)
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      if (draft) {
        act(() => {
          setComposerDraft(chatId, draft, AGENT)
        })
      }
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await http401())
      await act(async () => {
        await app.result.current.handleRetryFailedAgentSend()
      })

      expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(2)
      expect.soft(app.result.current.selectedAgent, 'selected agent').toBe(AGENT)
      if (!draft) {
        expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe(text)
        expect.soft(app.result.current.failedAgentSend, 'failed send').toBeNull()
        return
      }
      expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe(draft)
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
    })
  })

  it('a stale Retry cannot create or adopt a later blank owner cell', async () => {
    const { app, clerum } = await boot()
    const savedChatId = await createChat(app)
    const failedText = 'saved text with a stale Retry action'
    clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await networkError())
    await send(app, failedText)
    await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(failedText))
    const staleRetry = app.result.current.handleRetryFailedAgentSend

    act(() => {
      app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false })
    })
    await waitFor(() => {
      const active = activeWorkspaceTab(app.result.current.workspaceTabs)
      expect(active?.kind === 'chat' ? active.chat?.chatId : undefined).toBeNull()
    })
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (!blank || blank.kind !== 'chat' || !blank.draftOwnerId) {
      throw new Error('The current New Chat has no exact draft owner')
    }
    const blankOwner = blank.draftOwnerId
    const blankRevision = getComposerDraftRevision(null, AGENT, blankOwner)
    setComposerDraft(null, 'current blank text', AGENT, blankOwner)
    const revisionWithText = getComposerDraftRevision(null, AGENT, blankOwner)
    const chatCreatesBeforeRetry = clerum.chat.create.mock.calls.length
    const stagesBeforeRetry = clerum.chat.upsertMessages.mock.calls.length
    const postsBeforeRetry = clerum.rpc.invokeHostMessage.mock.calls.length
    const savedDraftBeforeRetry = getComposerDraft(savedChatId, AGENT)
    const savedRevisionBeforeRetry = getComposerDraftRevision(savedChatId, AGENT)
    const workspaceBeforeRetry = app.result.current.workspaceTabs

    await act(async () => {
      await staleRetry()
    })

    expect(clerum.chat.create).toHaveBeenCalledTimes(chatCreatesBeforeRetry)
    expect(clerum.chat.upsertMessages).toHaveBeenCalledTimes(stagesBeforeRetry)
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(postsBeforeRetry)
    expect(app.result.current.workspaceTabs).toBe(workspaceBeforeRetry)
    expect(isComposerDraftOwnerRetired(blankOwner)).toBe(false)
    expect(getComposerDraftRevision(null, AGENT, blankOwner)).toBe(revisionWithText)
    expect(getComposerDraft(null, AGENT, blankOwner)).toBe('current blank text')
    expect(getComposerDraft(savedChatId, AGENT)).toBe(savedDraftBeforeRetry)
    expect(getComposerDraftRevision(savedChatId, AGENT)).toBe(savedRevisionBeforeRetry)
    expect(revisionWithText).toBeGreaterThan(blankRevision)
    expect(app.result.current.activeChatId).toBeNull()
    expect(savedChatId).not.toBe(blank.chat?.chatId)
    expect(setComposerDraft(null, 'valid edit after stale retry', AGENT, blankOwner)).toBe(true)
    expect(getComposerDraft(null, AGENT, blankOwner)).toBe('valid edit after stale retry')
  })

  it('rejects stale Recover after switching chats and still recovers on the original chat', async () => {
    const { app, clerum } = await boot()
    const otherChatId = await createChat(app)
    expect(setComposerDraft(otherChatId, 'other chat draft', AGENT)).toBe(true)
    act(() => app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false }))
    await waitFor(() => expect(app.result.current.activeChatId).toBeNull())
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
    const failedText = 'failed input for the original chat'
    expect(setComposerDraft(null, failedText, AGENT, blank.draftOwnerId)).toBe(true)
    clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await networkError())
    await send(app, failedText)
    const failedChatId = app.result.current.activeChatId
    if (!failedChatId) throw new Error('The first send did not create a saved chat')
    expect(failedChatId).not.toBe(otherChatId)
    await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(failedText))
    const staleRecover = app.result.current.handleRecoverFailedAgentSend

    await act(async () => {
      await app.result.current.handleSelectChat(otherChatId)
    })
    await waitFor(() => expect(app.result.current.activeChatId).toBe(otherChatId))
    const postsBeforeRecover = clerum.rpc.invokeHostMessage.mock.calls.length
    act(() => staleRecover())
    expect(getComposerDraft(otherChatId, AGENT)).toBe('other chat draft')
    expect(getComposerDraft(failedChatId, AGENT)).toBe('')
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(postsBeforeRecover)

    await act(async () => {
      await app.result.current.handleSelectChat(failedChatId)
    })
    await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(failedText))
    const savedTab = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (savedTab?.kind !== 'chat') throw new Error('Missing saved chat tab')
    act(() => app.result.current.handleRecoverFailedAgentSend(savedTab.draftOwnerId ?? savedTab.id))
    expect(getComposerDraft(failedChatId, AGENT)).toBe(failedText)
    expect(getComposerDraft(otherChatId, AGENT)).toBe('other chat draft')
    await waitFor(() => expect(app.result.current.failedAgentSend).toBeNull())
  })

  it.each(['agent-x', 'agent-y'] as const)(
    'ends only the denied Host handoff when a held rename rejects for %s',
    async deniedAgent => {
      const { app, clerum, handle } = await boot()
      const otherChatId = await createChat(app)
      if (deniedAgent !== AGENT) await clerum.chat.create(deniedAgent, 'other-agent-chat')
      const renameGate = deferred<void>()
      const renameStarted = deferred<void>()
      clerum.rpc.renameSession.mockImplementationOnce(async () => {
        renameStarted.resolve()
        await renameGate.promise
      })
      let rename!: Promise<void>
      act(() => {
        rename = app.result.current.handleRenameChatForAgent(
          deniedAgent,
          deniedAgent === AGENT ? otherChatId : 'other-agent-chat',
          'updated title'
        )
      })
      await renameStarted.promise
      act(() => app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false }))
      await waitFor(() => expect(app.result.current.activeChatId).toBeNull())
      const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
      if (!blank?.draftOwnerId) throw new Error('Missing first-send blank owner')
      const owner = blank.draftOwnerId
      const draft = renderHook(() => useComposerDraft(null, AGENT, owner))
      act(() => expect(draft.result.current[1]('accepted input').accepted).toBe(true))
      const lastActiveGate = deferred<void>()
      const lastActiveStarted = deferred<string>()
      const setLastActive = clerum.chat.setLastActive.getMockImplementation()
      if (!setLastActive) throw new Error('Missing last-active producer')
      clerum.chat.setLastActive.mockImplementationOnce(async (agent, chatId) => {
        await setLastActive(agent, chatId)
        lastActiveStarted.resolve(chatId)
        await lastActiveGate.promise
      })
      let sending!: Promise<void>
      try {
        act(() => {
          sending = app.result.current.handleSendAgentMessage('accepted input', owner)
        })
        const savedId = await lastActiveStarted.promise
        expect(clerum.chat.setLastActive).toHaveBeenCalled()
        act(() => expect(draft.result.current[1]('legal handoff input').accepted).toBe(true))
        expect(getComposerDraft(savedId, AGENT)).toBe('legal handoff input')
        const refreshCatalog = handle.refreshCatalog.getMockImplementation() as
          | Window['clerum']['access']['refreshCatalog']
          | undefined
        if (!refreshCatalog) throw new Error('Missing catalog refresh producer')
        let gapAccepted: boolean | null = null
        let gapDraft: string | null = null
        let selectedAtGap: string | null = null
        handle.refreshCatalog.mockImplementationOnce(async () => {
          selectedAtGap = app.result.current.selectedAgent
          gapAccepted = draft.result.current[1]('input during Host hold').accepted
          gapDraft = getComposerDraft(savedId, AGENT)
          return refreshCatalog()
        })
        const denial = await ipcHostAccessRevoked('rpc:renameSession')
        await act(async () => {
          renameGate.reject(denial)
          await rename
        })
        expect(app.result.current.isHostAccessBlocked(deniedAgent)).toBe(true)
        expect(selectedAtGap).toBe(AGENT)
        expect(gapDraft).toBe(
          deniedAgent === AGENT ? 'legal handoff input' : 'input during Host hold'
        )
        expect(gapAccepted).toBe(deniedAgent !== AGENT)
        let accepted = false
        act(() => {
          accepted = draft.result.current[1]('input after Host denial').accepted
        })
        expect(getComposerDraft(savedId, AGENT)).toBe(
          deniedAgent === AGENT ? 'legal handoff input' : 'input after Host denial'
        )
        expect(accepted).toBe(deniedAgent !== AGENT)
        expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
      } finally {
        lastActiveGate.resolve()
        await act(async () => await sending)
        draft.unmount()
      }
    }
  )

  it('returns a rejected first send to its moved saved chat after another chat is selected', async () => {
    const { app, clerum } = await boot()
    const otherChatId = await createChat(app)
    expect(setComposerDraft(otherChatId, 'unrelated saved draft', AGENT)).toBe(true)
    act(() => app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false }))
    await waitFor(() => expect(app.result.current.activeChatId).toBeNull())
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
    const acceptedText = 'first send for the moved chat'
    expect(setComposerDraft(null, acceptedText, AGENT, blank.draftOwnerId)).toBe(true)
    const { post, pendingSend } = await sendHeldAtPost(app, clerum, acceptedText)
    const movedChatId = app.result.current.activeChatId
    if (!movedChatId) throw new Error('The first send did not create a saved chat')
    expect(movedChatId).not.toBe(otherChatId)
    expect(getComposerDraft(movedChatId, AGENT)).toBe('')

    await act(async () => {
      await app.result.current.handleSelectChat(otherChatId)
    })
    await waitFor(() => expect(app.result.current.activeChatId).toBe(otherChatId))
    await act(async () => {
      post.reject(await http401())
      await pendingSend
    })

    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce()
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
      threadId: movedChatId,
      content: acceptedText,
    })
    expect(getComposerDraft(movedChatId, AGENT)).toBe(acceptedText)
    expect(getComposerDraft(otherChatId, AGENT)).toBe('unrelated saved draft')
    expect(app.result.current.activeChatId).toBe(otherChatId)
  })

  it('does not promote an attachment-only send after its empty owner is retired', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const { app, clerum } = await boot()
    await addReference(app)
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
    const ownerId = blank.draftOwnerId
    expect(getComposerDraftRevision(null, AGENT, ownerId)).toBe(0)
    const create = clerum.chat.create.getMockImplementation()
    if (!create) throw new Error('Expected the chat creation producer')
    const gate = deferred<void>()
    const started = deferred<void>()
    clerum.chat.create.mockImplementationOnce(async (agentRef, chatId) => {
      const created = await create(agentRef, chatId)
      started.resolve()
      await gate.promise
      return created
    })
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
    let sending!: Promise<void>
    try {
      act(() => {
        sending = app.result.current.handleSendAgentMessage('', ownerId)
      })
      await started.promise
      act(() => {
        app.result.current.setWorkspaceTabs(state => ({
          ...state,
          tabs: state.tabs.filter(tab => tab.id !== blank.id),
          activeTabId: null,
        }))
      })
      expect(isComposerDraftOwnerRetired(ownerId)).toBe(true)
      await act(async () => {
        gate.resolve()
        await sending
      })
      expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce()
      expect(app.result.current.activeChatId).toBeNull()
      expect(getComposerDraft(null, AGENT, ownerId)).toBe('')
    } finally {
      gate.resolve()
      if (sending) await sending
    }
  })

  it('rejects Send from an unselected live blank sibling', async () => {
    const { app, clerum } = await boot()
    const first = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (first?.kind !== 'chat' || !first.draftOwnerId) throw new Error('Missing first blank owner')
    const firstText = 'first blank input'
    expect(setComposerDraft(null, firstText, AGENT, first.draftOwnerId)).toBe(true)
    const oldSend = app.result.current.handleSendAgentMessage
    act(() => app.result.current.openFilesSection(null))
    await act(async () => {
      app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false })
    })
    const second = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (second?.kind !== 'chat' || !second.draftOwnerId || second.id === first.id)
      throw new Error('Missing second blank owner')
    expect(setComposerDraft(null, 'second blank input', AGENT, second.draftOwnerId)).toBe(true)
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
    await act(async () => oldSend(firstText, first.draftOwnerId))
    expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
    expect(getComposerDraft(null, AGENT, first.draftOwnerId)).toBe(firstText)
    expect(getComposerDraft(null, AGENT, second.draftOwnerId)).toBe('second blank input')
    await act(async () =>
      app.result.current.handleSendAgentMessage('second blank input', second.draftOwnerId)
    )
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce()
    expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1].content).toBe('second blank input')
  })

  it('rejects an old blank Send after a saved chat is selected before render', async () => {
    const { app, clerum } = await boot()
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
    const text = 'blank input before saved selection'
    expect(setComposerDraft(null, text, AGENT, blank.draftOwnerId)).toBe(true)
    await clerum.chat.create(AGENT, 'saved-selection')
    const lastActive = deferred<void>()
    clerum.chat.setLastActive.mockImplementationOnce(() => lastActive.promise)
    clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'accepted' })
    const staleSend = app.result.current.handleSendAgentMessage
    let selecting!: Promise<void>
    try {
      await act(async () => {
        selecting = app.result.current.handleSelectChat('saved-selection')
        await staleSend(text, blank.draftOwnerId)
      })
      expect(clerum.chat.setLastActive).toHaveBeenCalled()
      expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
      expect(getComposerDraft(null, AGENT, blank.draftOwnerId)).toBe(text)
      await act(async () => {
        lastActive.resolve()
        await selecting
      })
      await waitFor(() => expect(app.result.current.activeChatId).toBe('saved-selection'))
      await act(async () => {
        await app.result.current.handleSendAgentMessage('saved chat control')
      })
      expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce()
      expect(clerum.rpc.invokeHostMessage.mock.calls[0]?.[1]).toMatchObject({
        threadId: 'saved-selection',
        content: 'saved chat control',
      })
    } finally {
      lastActive.resolve()
      await selecting
    }
  })

  it('keeps the accepted first-send destination across scheduled creation and selection', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const firstResolved = new Set<string>()
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async scheduler => {
        const { app, clerum } = await boot()
        const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
        if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
        const ownerId = blank.draftOwnerId
        const exactText = '  scheduled first-send body  '
        expect(setComposerDraft(null, exactText, AGENT, ownerId)).toBe(true)
        const create = clerum.chat.create.getMockImplementation()
        if (!create) throw new Error('Expected the real chat creation producer')
        clerum.chat.create.mockImplementation(async (agentRef, chatId) => {
          const created = await create(agentRef, chatId)
          return scheduler.schedule(Promise.resolve(created), 'created chat')
        })
        const lastActive = clerum.chat.setLastActive.getMockImplementation()
        const stage = clerum.chat.upsertMessages.getMockImplementation()
        const subscribeActivity = clerum.rpc.subscribeHostActivity.getMockImplementation()
        if (!lastActive || !stage || !subscribeActivity)
          throw new Error('Expected the real chat storage and activity producers')
        clerum.chat.setLastActive.mockImplementation(async (...args) => {
          const result = await lastActive(...args)
          return scheduler.schedule(Promise.resolve(result), 'last active')
        })
        let messageWrite = 0
        clerum.chat.upsertMessages.mockImplementation(async (...args) => {
          const writeNumber = ++messageWrite
          const result = await stage(...args)
          return scheduler.schedule(Promise.resolve(result), `message write ${writeNumber}`)
        })
        clerum.rpc.subscribeHostActivity.mockImplementation(async (...args) => {
          const unsubscribe = await subscribeActivity(...args)
          return scheduler.schedule(Promise.resolve(unsubscribe), 'activity subscription')
        })
        clerum.rpc.invokeHostMessage.mockImplementation(() =>
          scheduler.schedule(Promise.resolve({ response: 'accepted' }), 'host response')
        )
        let sending!: Promise<void>
        let sendFinished = false
        act(() => {
          sending = sendFromCurrentComposer(app, exactText)
        })
        void sending.then(() => {
          sendFinished = true
        })
        await waitFor(() => expect(scheduler.count()).toBe(1))
        const selecting = scheduler.schedule(Promise.resolve(), 'select agent-y').then(() => {
          act(() => app.result.current.handleSelectChatAgent('agent-y', { selectLatest: false }))
        })
        try {
          for (let round = 0; round < 30 && (!sendFinished || scheduler.count() > 0); round += 1) {
            if (scheduler.count() === 0) {
              await waitFor(() => expect(sendFinished || scheduler.count() > 0).toBe(true))
            }
            await act(async () => {
              if (scheduler.count() > 0) await scheduler.waitOne()
            })
          }
          expect(sendFinished).toBe(true)
          await act(async () => {
            await selecting
            await sending
          })
          await waitFor(() => expect(app.result.current.selectedAgent).toBe('agent-y'))
          expect(clerum.chat.create).toHaveBeenCalledOnce()
          expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce()
          const [agent, request] = clerum.rpc.invokeHostMessage.mock.calls[0]!
          expect(agent).toBe(AGENT)
          expect(request.content).toBe(exactText.trim())
          expect(request.threadId).toBe(clerum.chat.create.mock.calls[0]?.[1])
          expect(getComposerDraft(null, 'agent-y', ownerId)).toBe('')
          const report = scheduler.report()
          expect(report.every(entry => entry.status === 'resolved')).toBe(true)
          expect(report.map(entry => entry.label)).toEqual(
            expect.arrayContaining([
              'created chat',
              'select agent-y',
              'last active',
              'message write 1',
              'activity subscription',
              'host response',
            ])
          )
          firstResolved.add(scheduler.report()[0]!.label)
        } finally {
          app.unmount()
          cleanup()
          resetComposerDraftStore()
          uninstallMockClerum()
          unmount = undefined
        }
      }),
      { numRuns: 12, seed: 13301 }
    )
    expect(firstResolved).toEqual(new Set(['created chat', 'select agent-y']))
  })

  it('preserves the blank across scheduled Host verification and superseding selection', async () => {
    const observed = new Set<string>()
    const allowedOrders = new Set<string>()
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (allow, supersede, verifyFirst) => {
          const scheduler = fc.schedulerFor(supersede ? (verifyFirst ? [1, 2] : [2, 1]) : [1])
          const { app, clerum } = await boot()
          // A rename the host refuses, with the status probe denied too, holds
          // agent-y without navigating (the list reads no host since the catalog).
          act(() => app.result.current.handleSelectChatAgent('agent-y', { selectLatest: false }))
          await waitFor(() => expect(app.result.current.selectedAgent).toBe('agent-y'))
          const defaultProbe = clerum.rpc.getHostStatus.getMockImplementation()!
          const probeDenial = await ipcHostAccessDenied('rpc:getHostStatus')
          clerum.rpc.renameSession.mockRejectedValueOnce(
            await ipcGenericForbidden('rpc:renameSession')
          )
          clerum.rpc.getHostStatus.mockImplementation(async (hostRef: string, ...rest) => {
            if (hostRef === 'agent-y') throw probeDenial
            return defaultProbe(hostRef, ...rest)
          })
          await act(async () => {
            await app.result.current.handleRenameChatForAgent('agent-y', 'y-chat', 'held')
          })
          await waitFor(() => expect(app.result.current.isHostAccessBlocked('agent-y')).toBe(true))
          clerum.rpc.getHostStatus.mockImplementation(defaultProbe)
          act(() => app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false }))
          await waitFor(() => expect(app.result.current.selectedAgent).toBe(AGENT))
          const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
          if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
          const ownerId = blank.draftOwnerId
          const exactText = '  held verification @mention\nsecond line  '
          expect(setComposerDraft(null, exactText, AGENT, ownerId)).toBe(true)
          const revision = getComposerDraftRevision(null, AGENT, ownerId)
          // Re-selecting a held host verifies it with a fresh wake.
          const wakeDenial = await ipcHostAccessDenied('rpc:wakeHost')
          const defaultWake = clerum.rpc.wakeHost.getMockImplementation()!
          clerum.rpc.wakeHost.mockImplementation(
            async (hostRef: string, options?: { fresh?: boolean }) => {
              if (hostRef === 'agent-y' && options?.fresh) {
                await scheduler.schedule(Promise.resolve(), 'verify agent-y')
                if (!allow) throw wakeDenial
              }
              return defaultWake(hostRef, options)
            }
          )
          try {
            act(() => app.result.current.handleSelectChatAgent('agent-y', { selectLatest: false }))
            await waitFor(() => expect(scheduler.count()).toBe(1))
            expect(
              clerum.rpc.wakeHost.mock.calls.some(
                ([hostRef, options]) => hostRef === 'agent-y' && options?.fresh === true
              )
            ).toBe(true)
            if (supersede) scheduler.schedule(Promise.resolve(), 'select agent-x')
            while (scheduler.count() > 0) {
              await act(async () => {
                await scheduler.waitOne()
              })
              const resolved = scheduler.report().filter(entry => entry.status === 'resolved')
              const latest = resolved.at(-1)!.label
              if (latest === 'select agent-x') {
                act(() => app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false }))
              }
            }
            const expectedAgent = supersede || !allow ? AGENT : 'agent-y'
            await waitFor(() => expect(app.result.current.selectedAgent).toBe(expectedAgent))
            expect(activeWorkspaceTab(app.result.current.workspaceTabs)?.draftOwnerId).toBe(ownerId)
            expect(getComposerDraft(null, expectedAgent, ownerId)).toBe(exactText)
            expect(getComposerDraftRevision(null, expectedAgent, ownerId)).toBe(revision)
            expect(clerum.chat.create).not.toHaveBeenCalled()
            expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
            observed.add(`${allow ? 'allow' : 'deny'}:${supersede ? 'supersede' : 'current'}`)
            if (allow && supersede) allowedOrders.add(scheduler.report()[0]!.label)
          } finally {
            app.unmount()
            cleanup()
            resetComposerDraftStore()
            uninstallMockClerum()
            unmount = undefined
          }
        }
      ),
      { numRuns: 32, seed: 13304 }
    )
    expect(observed).toEqual(
      new Set(['allow:current', 'deny:current', 'allow:supersede', 'deny:supersede'])
    )
    expect(allowedOrders).toEqual(new Set(['verify agent-y', 'select agent-x']))
  }, 60_000)

  it('does not return a rejected first send after its moved chat is deleted', async () => {
    const { app, clerum } = await boot()
    const otherChatId = await createChat(app)
    expect(setComposerDraft(otherChatId, 'surviving chat draft', AGENT)).toBe(true)
    act(() => app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false }))
    await waitFor(() => expect(app.result.current.activeChatId).toBeNull())
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
    const acceptedText = 'first send whose saved chat is deleted'
    expect(setComposerDraft(null, acceptedText, AGENT, blank.draftOwnerId)).toBe(true)
    const { post, pendingSend } = await sendHeldAtPost(app, clerum, acceptedText)
    const movedChatId = app.result.current.activeChatId
    if (!movedChatId) throw new Error('The first send did not create a saved chat')
    expect(movedChatId).not.toBe(otherChatId)
    expect(getComposerDraft(movedChatId, AGENT)).toBe('')

    const deletion = await app.result.current.captureChatDeleteFence(AGENT)
    await act(async () => {
      await app.result.current.handleDeleteChatForAgent(AGENT, movedChatId, deletion)
    })
    expect(clerum.chat.delete).toHaveBeenCalledOnce()
    await act(async () => {
      post.reject(await http401())
      await pendingSend
    })

    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce()
    expect(getComposerDraft(movedChatId, AGENT)).toBe('')
    const acceptedLateWrite = setComposerDraft(movedChatId, 'late write', AGENT)
    expect(getComposerDraft(movedChatId, AGENT)).toBe('')
    expect(acceptedLateWrite).toBe(false)
    expect(getComposerDraft(otherChatId, AGENT)).toBe('surviving chat draft')
    expect(setComposerDraft(otherChatId, 'valid later edit', AGENT)).toBe(true)
    expect(getComposerDraft(otherChatId, AGENT)).toBe('valid later edit')
  })

  it('keeps a deleted moved draft empty across scheduled delete and rejection orderings', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const firstResolved = new Set<string>()
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async scheduler => {
        const { app, clerum } = await boot()
        const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
        if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
        const acceptedText = 'scheduled rejection and deletion'
        expect(setComposerDraft(null, acceptedText, AGENT, blank.draftOwnerId)).toBe(true)
        const { post, pendingSend } = await sendHeldAtPost(app, clerum, acceptedText)
        const chatId = app.result.current.activeChatId
        if (!chatId) throw new Error('The first send did not create a saved chat')
        const deletion = await app.result.current.captureChatDeleteFence(AGENT)
        const rejection = await http401()
        scheduler.schedule(Promise.resolve(), 'delete')
        scheduler.schedule(Promise.resolve(), 'reject')
        let deleted = false
        try {
          for (let step = 0; step < 2; step += 1) {
            await scheduler.waitOne()
            const label = scheduler.report()[step]!.label
            if (step === 0) firstResolved.add(label)
            if (label === 'delete') {
              await act(async () => {
                await app.result.current.handleDeleteChatForAgent(AGENT, chatId, deletion)
              })
              deleted = true
              expect(clerum.chat.delete).toHaveBeenCalledOnce()
              expect(getComposerDraft(chatId, AGENT)).toBe('')
            } else {
              await act(async () => {
                post.reject(rejection)
                await pendingSend
              })
              expect(getComposerDraft(chatId, AGENT)).toBe(deleted ? '' : acceptedText)
            }
          }
          expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledOnce()
          expect(getComposerDraft(chatId, AGENT)).toBe('')
          const acceptedLateInput = setComposerDraft(chatId, 'late input', AGENT)
          expect(getComposerDraft(chatId, AGENT)).toBe('')
          expect(acceptedLateInput).toBe(false)
        } finally {
          post.reject(rejection)
          await pendingSend
          app.unmount()
          cleanup()
          resetComposerDraftStore()
          uninstallMockClerum()
          unmount = undefined
        }
      }),
      { numRuns: 12, seed: 13302 }
    )
    expect(firstResolved).toEqual(new Set(['delete', 'reject']))
  })

  it('matches a command journal for blank editing, navigation, sending and deletion', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    type Agent = 'agent-x' | 'agent-y'
    type Model = {
      agent: Agent
      text: string
      revision: number
      clock: number
      sibling: { agent: Agent; text: string } | null
      phase: 'blank' | 'pending' | 'saved' | 'deleted' | 'reset'
      pending: { agent: Agent; text: string; revision: number; superseded: boolean } | null
      hasSent: boolean
      hasVerified: boolean
    }
    type DraftProps = { chatId: string | null; agent: Agent; ownerId: string }
    type Real = {
      app: App
      clerum: MockClerum
      ownerId: string
      tabId: string
      chatId: string | null
      scheduler: fc.Scheduler
      pendingSend: Promise<void> | null
      siblingOwnerId: string | null
      draft: ReturnType<typeof renderHook<ReturnType<typeof useComposerDraft>, DraftProps>>
    }
    type Cmd = fc.AsyncCommand<Model, Real>
    const seen = new Set<string>()
    const scheduledKinds = new Set<string>()
    const latestSendOrders = new Set<string>()
    const syncDraft = (model: Model, real: Real) => {
      real.draft.rerender({ chatId: real.chatId, agent: model.agent, ownerId: real.ownerId })
      expect(real.draft.result.current[0]).toBe(model.text)
      expect(getComposerDraftRevision(real.chatId, model.agent, real.ownerId)).toBe(model.revision)
      if (model.sibling && real.siblingOwnerId) {
        expect(getComposerDraft(null, model.sibling.agent, real.siblingOwnerId)).toBe(
          model.sibling.text
        )
      }
    }
    const settle = async (real: Real, operation: Promise<unknown>) => {
      let finished = false
      void operation.then(
        () => {
          finished = true
        },
        () => {
          finished = true
        }
      )
      for (let round = 0; round < 30 && (!finished || real.scheduler.count() > 0); round += 1) {
        if (real.scheduler.count() === 0) {
          await waitFor(() => expect(finished || real.scheduler.count() > 0).toBe(true))
        }
        await act(async () => {
          if (real.scheduler.count() > 0) await real.scheduler.waitOne()
        })
      }
      expect(finished).toBe(true)
      await act(async () => {
        await operation
      })
    }
    const edit = (value: string): Cmd => ({
      check: model => model.phase !== 'deleted' && model.phase !== 'reset',
      async run(model, real) {
        seen.add('edit')
        if (model.phase === 'pending') seen.add('edit while held')
        if (model.phase === 'pending' && model.text !== value) seen.add('changed edit while held')
        let accepted = false
        act(() => {
          accepted = real.draft.result.current[1](value).accepted
        })
        expect(accepted).toBe(true)
        if (model.text !== value) model.revision = ++model.clock
        model.text = value
        syncDraft(model, real)
      },
      toString: () => `edit(${JSON.stringify(value)})`,
    })
    const select = (agent: Agent): Cmd => ({
      check: model => model.phase === 'blank' || model.phase === 'pending',
      async run(model, real) {
        seen.add('selection')
        if (model.phase === 'pending') seen.add('selection while held')
        if (model.phase === 'pending' && model.agent !== agent)
          seen.add('different agent while held')
        await act(async () => {
          real.app.result.current.handleSelectChatAgent(agent, { selectLatest: false })
        })
        await waitFor(() => expect(real.app.result.current.selectedAgent).toBe(agent))
        expect(activeWorkspaceTab(real.app.result.current.workspaceTabs)?.draftOwnerId).toBe(
          real.ownerId
        )
        model.agent = agent
        if (model.pending) model.pending.superseded = true
        syncDraft(model, real)
      },
      toString: () => `select(${agent})`,
    })
    const supersedeVerification: Cmd = {
      check: model =>
        model.phase === 'blank' && model.agent === AGENT && !model.hasSent && !model.hasVerified,
      async run(model, real) {
        seen.add('superseded host verification')
        model.hasVerified = true
        // A rename the host refuses, with the status probe denied too, holds
        // agent-y without navigating (the list reads no host since the catalog).
        const originalProbe = real.clerum.rpc.getHostStatus.getMockImplementation()!
        const originalWake = real.clerum.rpc.wakeHost.getMockImplementation()
        const refusal = await ipcGenericForbidden('rpc:renameSession')
        const probeDenial = await ipcHostAccessDenied('rpc:getHostStatus')
        try {
          act(() =>
            real.app.result.current.handleSelectChatAgent('agent-y', { selectLatest: false })
          )
          await waitFor(() => expect(real.app.result.current.selectedAgent).toBe('agent-y'))
          real.clerum.rpc.renameSession.mockRejectedValueOnce(refusal)
          real.clerum.rpc.getHostStatus.mockImplementation(async (hostRef: string, ...rest) => {
            if (hostRef === 'agent-y') throw probeDenial
            return originalProbe(hostRef, ...rest)
          })
          await act(async () => {
            await real.app.result.current.handleRenameChatForAgent('agent-y', 'y-chat', 'held')
          })
          await waitFor(() =>
            expect(real.app.result.current.isHostAccessBlocked('agent-y')).toBe(true)
          )
          real.clerum.rpc.getHostStatus.mockImplementation(originalProbe)
          act(() => real.app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false }))
          await waitFor(() => expect(real.app.result.current.selectedAgent).toBe(AGENT))
          // Re-selecting a held host verifies it with a fresh wake.
          real.clerum.rpc.wakeHost.mockImplementation(
            async (hostRef: string, options?: { fresh?: boolean }) => {
              if (hostRef === 'agent-y' && options?.fresh)
                await real.scheduler.schedule(Promise.resolve(), 'host-verification')
              return originalWake!(hostRef, options)
            }
          )
          act(() =>
            real.app.result.current.handleSelectChatAgent('agent-y', { selectLatest: false })
          )
          await waitFor(() => expect(real.scheduler.count()).toBeGreaterThan(0))
          act(() => real.app.result.current.handleSelectChatAgent(AGENT, { selectLatest: false }))
          await act(async () => real.scheduler.waitOne())
          await waitFor(() => expect(real.app.result.current.selectedAgent).toBe(AGENT))
          expect(activeWorkspaceTab(real.app.result.current.workspaceTabs)?.draftOwnerId).toBe(
            real.ownerId
          )
          syncDraft(model, real)
        } finally {
          real.clerum.rpc.getHostStatus.mockImplementation(originalProbe)
          if (originalWake) real.clerum.rpc.wakeHost.mockImplementation(originalWake)
        }
      },
      toString: () => 'supersede held host verification',
    }
    const latest: Cmd = {
      check: model => model.phase === 'blank' && !model.hasSent,
      async run(model, real) {
        seen.add('latest open')
        await edit('input before latest').run(model, real)
        const target: Agent = model.agent === 'agent-x' ? 'agent-y' : 'agent-x'
        const originalIndex = real.clerum.chat.getIndex.getMockImplementation()
        real.clerum.chat.getIndex.mockImplementation((agentRef: string) =>
          real.scheduler.schedule(real.clerum.readIndex(agentRef), 'latest-index')
        )
        try {
          act(() => real.app.result.current.handleSelectChatAgent(target, { selectLatest: true }))
          await waitFor(() => expect(real.scheduler.count()).toBeGreaterThan(0))
          await waitFor(() => expect(real.app.result.current.selectedAgent).toBe(target))
          model.agent = target
          syncDraft(model, real)
          await edit('input while latest is held').run(model, real)
          seen.add('input during latest open')
          await act(async () => real.scheduler.waitOne())
          expect(real.app.result.current.activeChatId).toBeNull()
          expect(activeWorkspaceTab(real.app.result.current.workspaceTabs)?.draftOwnerId).toBe(
            real.ownerId
          )
          model.agent = target
          syncDraft(model, real)
        } finally {
          if (originalIndex) real.clerum.chat.getIndex.mockImplementation(originalIndex)
        }
      },
      toString: () => 'open latest from empty catalog',
    }
    const layout: Cmd = {
      check: model => (model.phase === 'blank' || model.phase === 'pending') && !model.hasSent,
      async run(model, real) {
        seen.add('layout')
        if (model.phase === 'pending') seen.add('layout while held')
        act(() => real.app.result.current.openFilesSection(null))
        act(() => expect(real.app.result.current.selectWorkspaceTabById(real.tabId)).toBe(true))
        await waitFor(() =>
          expect(activeWorkspaceTab(real.app.result.current.workspaceTabs)?.draftOwnerId).toBe(
            real.ownerId
          )
        )
        // Returning to the chat route starts a catalog read from disk. Wait for
        // it to finish, so the model compares against the selection it settled on.
        await waitFor(() => expect(real.app.result.current.chatListLoading).toBe(false))
        if (model.pending) model.pending.superseded = true
        syncDraft(model, real)
      },
      toString: () => 'files-and-return',
    }
    const clear: Cmd = {
      check: model => model.phase !== 'deleted' && model.phase !== 'reset' && model.text !== '',
      async run(model, real) {
        seen.add('clear')
        if (model.phase === 'pending') seen.add('clear while held')
        act(() => expect(real.draft.result.current[1]('').accepted).toBe(true))
        model.text = ''
        model.revision = ++model.clock
        syncDraft(model, real)
      },
      toString: () => 'clear',
    }
    const sendCommand: Cmd = {
      check: model => model.phase === 'blank' && model.text.trim().length > 0,
      async run(model, real) {
        seen.add('send')
        if (model.sibling) seen.add('send with sibling')
        const capturedAgent = model.agent
        const capturedText = model.text.trim()
        const callsBefore = real.clerum.rpc.invokeHostMessage.mock.calls.length
        let sending!: Promise<void>
        act(() => {
          sending = real.app.result.current.handleSendAgentMessage(model.text, real.ownerId)
        })
        await settle(real, sending)
        expect(real.clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(callsBefore + 1)
        const [agent, request] = real.clerum.rpc.invokeHostMessage.mock.calls.at(-1)!
        expect(agent).toBe(capturedAgent)
        expect(request.content).toBe(capturedText)
        real.chatId = String(request.threadId ?? '')
        expect(real.chatId).toBeTruthy()
        expect(real.app.result.current.activeChatId).toBe(real.chatId)
        model.text = ''
        model.revision = ++model.clock
        model.phase = 'saved'
        model.hasSent = true
        syncDraft(model, real)
      },
      toString: () => 'send',
    }
    const sendDuringLatest: Cmd = {
      check: model => model.phase === 'blank' && !model.hasSent,
      async run(model, real) {
        seen.add('send during latest')
        await edit('send while latest is held').run(model, real)
        const target: Agent = model.agent === 'agent-x' ? 'agent-y' : 'agent-x'
        const reportStart = real.scheduler.report().length
        const originalIndex = real.clerum.chat.getIndex.getMockImplementation()
        real.clerum.chat.getIndex.mockImplementation((agentRef: string) =>
          real.scheduler.schedule(real.clerum.readIndex(agentRef), 'latest-index')
        )
        try {
          act(() => real.app.result.current.handleSelectChatAgent(target, { selectLatest: true }))
          await waitFor(() => expect(real.scheduler.count()).toBeGreaterThan(0))
          await waitFor(() => expect(real.app.result.current.selectedAgent).toBe(target))
          model.agent = target
          syncDraft(model, real)
          await sendCommand.run(model, real)
          const order = real.scheduler
            .report()
            .slice(reportStart)
            .filter(entry => entry.label === 'latest-index' || entry.label === 'create')
            .map(entry => entry.label)
          expect(order).toContain('latest-index')
          expect(order).toContain('create')
          latestSendOrders.add(order[0]!)
        } finally {
          if (originalIndex) real.clerum.chat.getIndex.mockImplementation(originalIndex)
        }
      },
      toString: () => 'send while latest index is held',
    }
    const holdSend: Cmd = {
      check: model => model.phase === 'blank' && model.text.trim().length > 0,
      async run(model, real) {
        seen.add('hold send')
        model.pending = {
          agent: model.agent,
          text: model.text,
          revision: model.revision,
          superseded: false,
        }
        act(() => {
          real.pendingSend = real.app.result.current.handleSendAgentMessage(
            model.text,
            real.ownerId
          )
        })
        await waitFor(() => expect(real.scheduler.count()).toBeGreaterThan(0))
        model.phase = 'pending'
      },
      toString: () => 'hold send at creation',
    }
    const releaseSend: Cmd = {
      check: model => model.phase === 'pending',
      async run(model, real) {
        seen.add('release send')
        const pending = model.pending!
        await settle(real, real.pendingSend!)
        const [agent, request] = real.clerum.rpc.invokeHostMessage.mock.calls.at(-1)!
        expect(agent).toBe(pending.agent)
        expect(request.content).toBe(pending.text.trim())
        expect(request.threadId).toBeTruthy()
        const unchanged = model.revision === pending.revision
        if (!pending.superseded && !unchanged) seen.add('changed origin without supersession')
        if (!pending.superseded && unchanged) {
          real.chatId = String(request.threadId)
          model.phase = 'saved'
          expect(real.app.result.current.activeChatId).toBe(real.chatId)
        } else {
          model.phase = 'blank'
          expect(real.app.result.current.activeChatId).toBeNull()
        }
        if (unchanged) {
          model.text = ''
          model.revision = ++model.clock
        }
        model.pending = null
        model.hasSent = true
        real.pendingSend = null
        syncDraft(model, real)
      },
      toString: () => 'release held send',
    }
    const remove: Cmd = {
      check: model => model.phase === 'saved',
      async run(model, real) {
        seen.add('delete')
        const chatId = real.chatId!
        const staleWriter = real.draft.result.current[1]
        const deletion = await real.app.result.current.captureChatDeleteFence(model.agent)
        let deleting!: Promise<unknown>
        act(() => {
          deleting = real.app.result.current.handleDeleteChatForAgent(model.agent, chatId, deletion)
        })
        await settle(real, deleting)
        expect(real.clerum.chat.delete).toHaveBeenCalled()
        let staleAccepted = true
        act(() => {
          staleAccepted = staleWriter('obsolete input').accepted
        })
        expect(getComposerDraft(chatId, model.agent)).toBe('')
        expect(staleAccepted).toBe(false)
        if (model.sibling && real.siblingOwnerId) {
          seen.add('delete with sibling')
          expect(getComposerDraft(null, model.sibling.agent, real.siblingOwnerId)).toBe(
            model.sibling.text
          )
        }
        model.phase = 'deleted'
        model.text = ''
      },
      toString: () => 'delete',
    }
    const editDuringHeldSend: Cmd = {
      check: model => model.phase === 'blank',
      async run(model, real) {
        await edit('captured before hold').run(model, real)
        await holdSend.run(model, real)
        await edit('newer while held').run(model, real)
        await releaseSend.run(model, real)
      },
      toString: () => 'edit, hold send, edit, release',
    }
    const selectDuringHeldSend: Cmd = {
      check: model => model.phase === 'blank',
      async run(model, real) {
        await edit('captured before selection').run(model, real)
        await holdSend.run(model, real)
        await select(model.agent === 'agent-x' ? 'agent-y' : 'agent-x').run(model, real)
        await releaseSend.run(model, real)
      },
      toString: () => 'edit, hold send, select another agent, release',
    }
    const addSibling: Cmd = {
      check: model => model.phase === 'blank' && !model.hasSent && model.sibling === null,
      async run(model, real) {
        seen.add('sibling')
        act(() => real.app.result.current.openFilesSection(null))
        await act(async () => {
          real.app.result.current.handleSelectChatAgent(model.agent, { selectLatest: false })
        })
        const sibling = activeWorkspaceTab(real.app.result.current.workspaceTabs)
        if (sibling?.kind !== 'chat' || !sibling.draftOwnerId || sibling.id === real.tabId)
          throw new Error('The second blank owner was not created')
        real.siblingOwnerId = sibling.draftOwnerId
        real.draft.rerender({ chatId: null, agent: model.agent, ownerId: sibling.draftOwnerId })
        act(() => expect(real.draft.result.current[1]('sibling draft').accepted).toBe(true))
        model.clock += 1
        model.sibling = { agent: model.agent, text: 'sibling draft' }
        act(() => expect(real.app.result.current.selectWorkspaceTabById(real.tabId)).toBe(true))
        await waitFor(() =>
          expect(activeWorkspaceTab(real.app.result.current.workspaceTabs)?.draftOwnerId).toBe(
            real.ownerId
          )
        )
        syncDraft(model, real)
      },
      toString: () => 'create and edit a sibling, then return',
    }
    const siblingSendDelete: Cmd = {
      check: model => model.phase === 'blank' && !model.hasSent && model.sibling === null,
      async run(model, real) {
        await addSibling.run(model, real)
        await edit('origin with sibling').run(model, real)
        await sendCommand.run(model, real)
        await remove.run(model, real)
      },
      toString: () => 'edit sibling, send origin, delete origin',
    }
    const signOut: Cmd = {
      check: model =>
        model.phase === 'blank' || model.phase === 'pending' || model.phase === 'saved',
      async run(model, real) {
        seen.add('sign out')
        const pendingSend = real.pendingSend
        const postsBefore = real.clerum.rpc.invokeHostMessage.mock.calls.length
        const staleWriter = real.draft.result.current[1]
        await act(async () => real.app.result.current.handleLogout())
        await act(async () => real.app.result.current.loadSession())
        await waitFor(() => expect(real.app.result.current.isAuthenticated).toBe(false))
        if (pendingSend) {
          seen.add('sign out during held send')
          await settle(real, pendingSend)
          expect(real.clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(postsBefore)
          real.pendingSend = null
          model.pending = null
        }
        let staleAccepted = true
        act(() => {
          staleAccepted = staleWriter('old principal input').accepted
        })
        expect(getComposerDraft(real.chatId, model.agent, real.ownerId)).toBe('')
        expect(staleAccepted).toBe(false)
        if (model.sibling && real.siblingOwnerId) {
          seen.add('sign out with sibling')
          expect(getComposerDraft(null, model.sibling.agent, real.siblingOwnerId)).toBe('')
        }
        model.phase = 'reset'
        model.text = ''
      },
      toString: () => 'sign out and reject old writers',
    }
    const siblingSignOut: Cmd = {
      check: model => model.phase === 'blank' && !model.hasSent && model.sibling === null,
      async run(model, real) {
        await addSibling.run(model, real)
        await edit('principal draft').run(model, real)
        await signOut.run(model, real)
      },
      toString: () => 'edit sibling and origin, then sign out',
    }
    const heldSendSignOut: Cmd = {
      check: model => model.phase === 'blank',
      async run(model, real) {
        await edit('held through sign out').run(model, real)
        await clear.run(model, real)
        await edit('held through sign out').run(model, real)
        await holdSend.run(model, real)
        await signOut.run(model, real)
      },
      toString: () => 'hold first send, sign out, release create',
    }
    const command = fc.oneof(
      fc.constantFrom('first', '  spaced @mention  ', '').map(edit),
      fc.constantFrom<Agent>('agent-x', 'agent-y').map(select),
      fc.constant(layout),
      fc.constant(latest),
      fc.constant(supersedeVerification),
      fc.constant(clear),
      fc.constant(sendCommand),
      fc.constant(sendDuringLatest),
      fc.constant(holdSend),
      fc.constant(releaseSend),
      fc.constant(editDuringHeldSend),
      fc.constant(selectDuringHeldSend),
      fc.constant(addSibling),
      fc.constant(siblingSendDelete),
      fc.constant(signOut),
      fc.constant(siblingSignOut),
      fc.constant(heldSendSignOut),
      fc.constant(remove)
    )
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands([command], { maxCommands: 12 }),
        async (scheduler, commands) => {
          const { app, clerum, handle } = await boot()
          const signedInState = handle.getSessionState.getMockImplementation()! as () => Promise<{
            authenticated: boolean
            me: unknown | null
          }>
          let signedIn = true
          handle.getSessionState.mockImplementation(async () =>
            signedIn ? signedInState() : { authenticated: false, me: null }
          )
          handle.logout.mockImplementation(async () => {
            signedIn = false
            return { ok: true, sessionGeneration: 2 }
          })
          const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
          if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
          const create = clerum.chat.create.getMockImplementation()!
          const lastActive = clerum.chat.setLastActive.getMockImplementation()!
          const stage = clerum.chat.upsertMessages.getMockImplementation()!
          const removeChat = clerum.chat.delete.getMockImplementation()!
          const subscribe = clerum.rpc.subscribeHostActivity.getMockImplementation()!
          // Hold the create itself, not only its result: the store writes the
          // chat to disk, and a catalog read racing that write would let the
          // test see a chat the model has not released yet.
          clerum.chat.create.mockImplementation(async (...args) => {
            await scheduler.schedule(Promise.resolve(), 'create')
            return create(...args)
          })
          clerum.chat.setLastActive.mockImplementation(async (...args) =>
            scheduler.schedule(lastActive(...args), 'last-active')
          )
          clerum.chat.upsertMessages.mockImplementation(async (...args) =>
            scheduler.schedule(stage(...args), 'message-write')
          )
          clerum.chat.delete.mockImplementation(async (...args) =>
            scheduler.schedule(removeChat(...args), 'delete')
          )
          clerum.rpc.subscribeHostActivity.mockImplementation(async (...args) =>
            scheduler.schedule(subscribe(...args), 'activity')
          )
          clerum.rpc.invokeHostMessage.mockImplementation(() =>
            scheduler.schedule(Promise.resolve({ response: 'accepted' }), 'post')
          )
          const ownerId = blank.draftOwnerId
          const draft = renderHook(
            ({ chatId, agent, ownerId }: DraftProps) => useComposerDraft(chatId, agent, ownerId),
            { initialProps: { chatId: null, agent: 'agent-x', ownerId } as DraftProps }
          )
          const model: Model = {
            agent: 'agent-x',
            text: '',
            revision: 0,
            clock: 0,
            sibling: null,
            phase: 'blank',
            pending: null,
            hasSent: false,
            hasVerified: false,
          }
          const real: Real = {
            app,
            clerum,
            ownerId,
            tabId: blank.id,
            chatId: null,
            scheduler,
            pendingSend: null,
            siblingOwnerId: null,
            draft,
          }
          try {
            await fc.asyncModelRun(() => ({ model, real }), commands)
            if (model.phase === 'pending') await releaseSend.run(model, real)
            await settle(real, Promise.resolve())
            if (model.phase !== 'deleted' && model.phase !== 'reset') syncDraft(model, real)
            for (const entry of scheduler.report()) {
              expect(entry.status).toBe('resolved')
              scheduledKinds.add(entry.label)
            }
          } finally {
            draft.unmount()
            app.unmount()
            cleanup()
            resetComposerDraftStore()
            uninstallMockClerum()
            unmount = undefined
          }
        }
      ),
      { numRuns: 80, seed: 13303 }
    )
    for (const kind of [
      'edit',
      'layout',
      'selection',
      'superseded host verification',
      'latest open',
      'input during latest open',
      'send during latest',
      'clear',
      'send',
      'hold send',
      'release send',
      'delete',
      'sibling',
      'send with sibling',
      'delete with sibling',
      'sign out',
      'sign out with sibling',
      'sign out during held send',
      'edit while held',
      'selection while held',
      'changed edit while held',
      'different agent while held',
      'changed origin without supersession',
    ]) {
      expect(seen.has(kind), `generated command was exercised: ${kind}`).toBe(true)
    }
    expect(latestSendOrders).toEqual(new Set(['latest-index', 'create']))
    expect(scheduledKinds).toEqual(
      new Set([
        'create',
        'last-active',
        'message-write',
        'delete',
        'activity',
        'post',
        'host-verification',
        'latest-index',
      ])
    )
  }, 60_000)

  it('a removal the store refuses fails loud and keeps the turn, also through a later reconcile', async () => {
    const { app, clerum } = await boot()
    const chatId = await createChatWithServerTurn(app, clerum)
    const text = 'text whose withdrawal is refused'
    const warn = vi.spyOn(console, 'warn')
    const storeFault = new Error('local chat store unavailable')
    clerum.chat.removeMessages.mockRejectedValueOnce(storeFault)
    let streamOpenAtPost = false
    clerum.rpc.invokeHostMessage.mockImplementationOnce(async () => {
      streamOpenAtPost = clerum.hasActivityHandler(AGENT)
      throw await ipcGenericForbidden('rpc:invokeHostMessage')
    })
    const toastsBefore = app.result.current.toasts.length

    await send(app, text)

    // Witness: the removal was asked for.
    expect(clerum.chat.removeMessages).toHaveBeenCalledTimes(1)
    const turnId = writtenTurnId(clerum, chatId, text)
    expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe(text)
    expect.soft(visibleUserTurns(app, text), 'visible turn').toHaveLength(1)
    expect.soft(await storedUserTurns(clerum, chatId, text), 'stored turn').toHaveLength(1)
    const activity = app.result.current.activityByMessageId as Record<string, { status: string }>
    expect.soft(activity[turnId]?.status, 'activity entry').toBe('error')
    expect.soft(streamOpenAtPost, 'stream open during the send').toBe(true)
    await waitFor(() => expect(clerum.hasActivityHandler(AGENT)).toBe(false))
    const added = app.result.current.toasts.slice(toastsBefore)
    expect.soft(added, 'toasts').toHaveLength(1)
    expect.soft(added[0]?.tone, 'toast tone').toBe('error')
    const warning = warn.mock.calls.find(
      ([label]) => label === '[chat-history] failed to withdraw an undelivered message'
    )
    expect.soft(warning?.[1], 'warning').toEqual({ agentRef: AGENT, chatId, error: storeFault })
    expect.soft(JSON.stringify(warning?.[1] ?? null), 'warning text').not.toContain(text)

    // A later reconcile with new server turns keeps the refused turn visible.
    const replaceCallsBefore = clerum.chat.replaceMessages.mock.calls.length
    clerum.rpc.loadSessionMessages.mockResolvedValue({
      agent: AGENT,
      chatId,
      state: 'idle',
      totalTurns: 2,
      turns: [
        serverTurn(1, 'first question', 'first answer'),
        serverTurn(2, 'second question', 'second answer'),
      ],
    })
    await act(async () => {
      await app.result.current.handleSelectChat(chatId)
    })
    await waitFor(() =>
      expect(app.result.current.chatMessages.map(message => message.content)).toContain(
        'second answer'
      )
    )
    // Witness: the reconcile wrote its list.
    expect(clerum.chat.replaceMessages.mock.calls.length).toBeGreaterThan(replaceCallsBefore)
    expect.soft(visibleUserTurns(app, text), 'visible turn after the reconcile').toHaveLength(1)
  })

  it.each(['last-active', 'stage'] as const)(
    'does not resurrect a deleted first-send draft after held %s completes',
    async boundary => {
      vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
      const { app, clerum } = await boot()
      const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
      if (blank?.kind !== 'chat' || !blank.draftOwnerId) throw new Error('Missing blank owner')
      const text = 'captured before deletion'
      expect(setComposerDraft(null, text, AGENT, blank.draftOwnerId)).toBe(true)
      const gate = deferred<void>()
      const entered = deferred<void>()
      if (boundary === 'last-active') {
        clerum.chat.setLastActive.mockImplementationOnce(async () => {
          entered.resolve()
          await gate.promise
        })
      } else {
        const originalStage = clerum.chat.upsertMessages.getMockImplementation()!
        clerum.chat.upsertMessages.mockImplementationOnce(async (...args) => {
          entered.resolve()
          await gate.promise
          return originalStage(...args)
        })
      }
      let sending!: Promise<void>
      try {
        act(() => {
          sending = app.result.current.handleSendAgentMessage(text, blank.draftOwnerId)
        })
        await entered.promise
        expect(clerum.chat.create).toHaveBeenCalledOnce()
        if (boundary === 'last-active') expect(clerum.chat.setLastActive).toHaveBeenCalled()
        else expect(clerum.chat.upsertMessages).toHaveBeenCalled()
        const chatId = String(clerum.chat.create.mock.calls[0]?.[1] ?? '')
        expect(chatId).toBeTruthy()
        const fence = await app.result.current.captureChatDeleteFence(AGENT)
        await act(async () => {
          await app.result.current.handleDeleteChatForAgent(AGENT, chatId, fence)
        })
        expect(clerum.chat.delete).toHaveBeenCalledOnce()
        await act(async () => {
          gate.resolve()
          await sending
        })
        expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
        expect(getComposerDraft(chatId, AGENT)).toBe('')
        expect(setComposerDraft(chatId, 'late deleted input', AGENT)).toBe(false)
      } finally {
        gate.resolve()
        if (sending) await sending
      }
    }
  )

  it('a loss of access answered after the chat was deleted', async () => {
    const { app, clerum } = await boot()
    const chatId = await createChat(app)
    const text = 'text for a chat deleted during the send'
    const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
    const deletion = await app.result.current.captureChatDeleteFence(AGENT)
    await act(async () => {
      await app.result.current.handleDeleteChatForAgent(AGENT, chatId, deletion)
    })
    expect(clerum.chat.delete).toHaveBeenCalledTimes(1)
    const denial = await ipcHostAccessRevoked('rpc:invokeHostMessage')
    await act(async () => {
      post.reject(denial)
      await pendingSend
    })

    // Witness: the revoke ran.
    await waitFor(() => expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(true))
    expect.soft(getComposerDraft(chatId, AGENT), 'draft of the deleted chat').toBe('')
    expect.soft(clerum.chat.removeMessages, 'removal').not.toHaveBeenCalled()
  })

  describe('a send whose chat was deleted releases the activity stream', () => {
    async function deleteChat(app: App, chatId: string) {
      const deletion = await app.result.current.captureChatDeleteFence(AGENT)
      await act(async () => {
        await app.result.current.handleDeleteChatForAgent(AGENT, chatId, deletion)
      })
    }

    it.each<[string, SendError | null]>([
      ['a 401', http401],
      ['a 403 whose read is not denied', () => ipcGenericForbidden('rpc:invokeHostMessage')],
      ['a network error', networkError],
      ['an accepted POST', null],
    ])('%s', async (_label, postError) => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text for a chat deleted during the send'
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
      // Witness: the send opened the stream.
      expect(clerum.hasActivityHandler(AGENT)).toBe(true)
      await deleteChat(app, chatId)
      expect(clerum.chat.delete).toHaveBeenCalledTimes(1)
      const failure = postError ? await postError() : null
      await act(async () => {
        if (failure) post.reject(failure)
        else (post.resolve as (value: unknown) => void)({ taskId: 'task-after-delete' })
        await pendingSend
      })

      await waitFor(() => expect(clerum.hasActivityHandler(AGENT)).toBe(false))
      expect.soft(app.result.current.isHostAccessBlocked(AGENT), 'blocked').toBe(false)
    })

    it('deleted while the send waits for the activity stream, before the POST', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const activity = deferred<() => Promise<void>>()
      const activityCallsBefore = clerum.rpc.subscribeHostActivity.mock.calls.length
      clerum.rpc.subscribeHostActivity.mockImplementationOnce(() => activity.promise)
      let pendingSend!: Promise<void>
      act(() => {
        pendingSend = sendFromCurrentComposer(app, 'text deleted before the POST')
      })
      await waitFor(() =>
        expect(clerum.rpc.subscribeHostActivity.mock.calls.length).toBeGreaterThan(
          activityCallsBefore
        )
      )
      await deleteChat(app, chatId)
      let streamOpen = true
      await act(async () => {
        activity.resolve(async () => {
          streamOpen = false
        })
        await pendingSend
      })

      // Witness: the send stopped before its POST.
      expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
      await waitFor(() => expect(streamOpen).toBe(false))
    })

    it('a send accepted as a task keeps the activity stream open (control)', async () => {
      const { app, clerum } = await boot()
      await createChat(app)
      clerum.rpc.invokeHostMessage.mockResolvedValueOnce({ taskId: 'task-running' })
      await send(app, 'text for a running task')
      // Witness: the task is tracked.
      await waitFor(() => expect(clerum.hasProgressHandler('task-running')).toBe(true))
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(clerum.hasActivityHandler(AGENT)).toBe(true)
    })
  })

  describe('a send that starts no task releases the activity stream', () => {
    it('a POST that fails with a network error while the agent is not held keeps the turn', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text whose POST fails with a network error'
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
      // Witness: the send opened the stream.
      expect(clerum.hasActivityHandler(AGENT)).toBe(true)
      const failure = await networkError()
      await act(async () => {
        post.reject(failure)
        await pendingSend
      })

      // Witness: the send took the generic failure path and kept its turn.
      expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(false)
      expect(app.result.current.failedAgentSend?.content).toBe(text)
      expect(await storedUserTurns(clerum, chatId, text)).toHaveLength(1)
      await waitFor(() => expect(clerum.hasActivityHandler(AGENT)).toBe(false))
    })

    it('a synchronous reply', async () => {
      const { app, clerum } = await boot()
      await createChat(app)
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, 'text answered at once')
      // Witness: the send opened the stream.
      expect(clerum.hasActivityHandler(AGENT)).toBe(true)
      await act(async () => {
        ;(post.resolve as (value: unknown) => void)({
          success: true,
          content: 'synchronous reply',
        })
        await pendingSend
      })

      // Witness: the reply was shown.
      await waitFor(() =>
        expect(
          app.result.current.chatMessages.some(
            message => message.role === 'assistant' && message.content === 'synchronous reply'
          )
        ).toBe(true)
      )
      await waitFor(() => expect(clerum.hasActivityHandler(AGENT)).toBe(false))
    })
  })

  it('a rejection that persists returns the text on every send', async () => {
    const { app, clerum } = await boot()
    const chatId = await createChat(app)
    const text = 'text the server keeps rejecting'
    const toastsBefore = app.result.current.toasts.length
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(
        await ipcGenericForbidden('rpc:invokeHostMessage')
      )
      await send(app, text)
      expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(attempt)
      expect.soft(getComposerDraft(chatId, AGENT), `attempt ${attempt}: draft`).toBe(text)
      await waitFor(async () =>
        expect
          .soft(await storedUserTurns(clerum, chatId, text), `attempt ${attempt}: stored turn`)
          .toHaveLength(0)
      )
      expect.soft(visibleUserTurns(app, text), `attempt ${attempt}: visible turn`).toHaveLength(0)
      expect.soft(app.result.current.selectedAgent, `attempt ${attempt}: agent`).toBe(AGENT)
      expect.soft(app.result.current.failedAgentSend, `attempt ${attempt}: failed`).toBeNull()
      expect.soft(app.result.current.agentError, `attempt ${attempt}: error`).toBeNull()
    }
    expect.soft(app.result.current.toasts.slice(toastsBefore), 'toasts').toEqual([])
  })

  describe('the scope changes while the removal is pending', () => {
    it('a 401 followed by a logout', async () => {
      const { app, clerum, handle } = await boot()
      const signedInState = handle.getSessionState.getMockImplementation() as
        | (() => Promise<unknown>)
        | undefined
      if (!signedInState) throw new Error('The harness session state producer is unavailable')
      let signedIn = true
      handle.getSessionState.mockImplementation(async () =>
        signedIn ? signedInState() : { authenticated: false, me: null }
      )
      handle.logout.mockImplementation(async () => {
        signedIn = false
        return { ok: true, sessionGeneration: 2 }
      })
      const chatId = await createChat(app)
      const text = 'text rejected before a logout'
      const removal = deferred<number>()
      clerum.chat.removeMessages.mockImplementationOnce(() => removal.promise)
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await http401())
      let pendingSend!: Promise<void>
      act(() => {
        pendingSend = sendFromCurrentComposer(app, text)
      })
      await waitFor(() => expect(clerum.chat.removeMessages).toHaveBeenCalledTimes(1))
      await act(async () => app.result.current.handleLogout())
      await act(async () => app.result.current.loadSession())
      await waitFor(() => expect(app.result.current.isAuthenticated).toBe(false))
      const toastsBefore = app.result.current.toasts.length
      const messagesBefore = app.result.current.chatMessages
      await act(async () => {
        removal.resolve(1)
        await pendingSend
      })

      // Witness: the removal was asked for and has settled.
      expect(clerum.chat.removeMessages).toHaveBeenCalledTimes(1)
      expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe('')
      expect.soft(app.result.current.isHostAccessBlocked(AGENT), 'blocked').toBe(false)
      expect.soft(app.result.current.toasts.slice(toastsBefore), 'toasts').toEqual([])
      expect.soft(app.result.current.chatMessages, 'messages').toBe(messagesBefore)
    })

    it('host_access_revoked followed by a team switch', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text revoked before a team switch'
      const removal = deferred<number>()
      clerum.chat.removeMessages.mockImplementationOnce(() => removal.promise)
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(
        await ipcHostAccessRevoked('rpc:invokeHostMessage')
      )
      let pendingSend!: Promise<void>
      act(() => {
        pendingSend = sendFromCurrentComposer(app, text)
      })
      await waitFor(() => expect(clerum.chat.removeMessages).toHaveBeenCalledTimes(1))
      const draftBeforeSwitch = getComposerDraft(chatId, AGENT)
      await act(async () => {
        await app.result.current.handleEnsureTeamContext({ teamId: 'team-2' })
      })
      await waitFor(() => expect(app.result.current.isHostAccessBlocked(AGENT)).toBe(false))
      const toastsBefore = app.result.current.toasts.length
      const messagesBefore = app.result.current.chatMessages
      await act(async () => {
        removal.resolve(1)
        await pendingSend
      })

      // Witness: the removal was asked for and has settled.
      expect(clerum.chat.removeMessages).toHaveBeenCalledTimes(1)
      expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe(draftBeforeSwitch)
      expect.soft(app.result.current.isHostAccessBlocked(AGENT), 'blocked').toBe(false)
      expect.soft(app.result.current.toasts.slice(toastsBefore), 'toasts').toEqual([])
      expect.soft(app.result.current.chatMessages, 'messages').toBe(messagesBefore)
    })

    it('a 401 whose removal is refused after a logout', async () => {
      const { app, clerum, handle } = await boot()
      const signedInState = handle.getSessionState.getMockImplementation() as
        | (() => Promise<unknown>)
        | undefined
      if (!signedInState) throw new Error('The harness session state producer is unavailable')
      let signedIn = true
      handle.getSessionState.mockImplementation(async () =>
        signedIn ? signedInState() : { authenticated: false, me: null }
      )
      handle.logout.mockImplementation(async () => {
        signedIn = false
        return { ok: true, sessionGeneration: 2 }
      })
      await createChat(app)
      const text = 'text whose withdrawal is refused after a logout'
      const warn = vi.spyOn(console, 'warn')
      const removal = deferred<number>()
      clerum.chat.removeMessages.mockImplementationOnce(() => removal.promise)
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await http401())
      let pendingSend!: Promise<void>
      act(() => {
        pendingSend = sendFromCurrentComposer(app, text)
      })
      await waitFor(() => expect(clerum.chat.removeMessages).toHaveBeenCalledTimes(1))
      await act(async () => app.result.current.handleLogout())
      await act(async () => app.result.current.loadSession())
      await waitFor(() => expect(app.result.current.isAuthenticated).toBe(false))
      const toastsBefore = app.result.current.toasts.length
      await act(async () => {
        removal.reject(new Error('local chat store unavailable'))
        await pendingSend
      })

      // Witness: the refusal was handled (its warning was logged).
      expect(
        warn.mock.calls.filter(
          ([label]) => label === '[chat-history] failed to withdraw an undelivered message'
        )
      ).toHaveLength(1)
      expect(app.result.current.toasts.slice(toastsBefore)).toEqual([])
    })
  })

  describe('a reconcile in flight at the rejection', () => {
    const secondWindow = {
      agent: AGENT,
      state: 'idle',
      totalTurns: 2,
      turns: [
        serverTurn(1, 'first question', 'first answer'),
        serverTurn(2, 'second question', 'second answer'),
      ],
    }

    it.each([
      { order: 'the reconcile writes after the rejection', writeFirst: false },
      { order: 'the reconcile writes before the rejection', writeFirst: true },
    ])('$order', async ({ writeFirst }) => {
      const { app, clerum } = await boot()
      const chatId = await createChatWithServerTurn(app, clerum)
      clerum.chat.replaceMessages.mockImplementation(clerum.replaceStoredMessages)
      const text = 'text rejected during a reconcile'
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)

      // The reconcile response is delivered while the POST is pending, and the
      // hydrate is held where it creates the chat before writing.
      const create = deferred<void>()
      const createChat = clerum.chat.create.getMockImplementation()!
      clerum.chat.create.mockImplementationOnce(async (agentRef: string, id: string) => {
        await create.promise
        return createChat(agentRef, id)
      })
      clerum.rpc.loadSessionMessages.mockResolvedValue({ ...secondWindow, chatId })
      const createCallsBefore = clerum.chat.create.mock.calls.length
      let reconcile!: Promise<void>
      act(() => {
        reconcile = app.result.current.handleSelectChat(chatId) as Promise<void>
      })
      await waitFor(() =>
        expect(clerum.chat.create.mock.calls.length).toBeGreaterThan(createCallsBefore)
      )
      const replaceCallsBefore = clerum.chat.replaceMessages.mock.calls.length
      if (writeFirst) {
        await act(async () => {
          create.resolve()
          await reconcile
        })
        // The reconcile stored the pending turn before numbered server turns.
        expect(
          (await clerum.persistedMessages(AGENT, chatId)).map(message =>
            message.role === 'user' && message.content === text ? 'pending' : message.id
          )
        ).toEqual(['turn-1-user', 'turn-1-assistant', 'pending', 'turn-2-user', 'turn-2-assistant'])
      }
      const rejection = await ipcGenericForbidden('rpc:invokeHostMessage')
      await act(async () => {
        post.reject(rejection)
        await pendingSend
      })
      if (!writeFirst) {
        await act(async () => {
          create.resolve()
          await reconcile
        })
      }

      // Witness: the reconcile wrote a list holding the server turns.
      const replaceCalls = clerum.chat.replaceMessages.mock.calls.slice(
        writeFirst ? replaceCallsBefore - 1 : replaceCallsBefore
      )
      expect(
        replaceCalls.some(([, , messages]) =>
          (messages as Array<{ id: string }>).some(message => message.id === 'turn-2-assistant')
        )
      ).toBe(true)
      await expectTurnWithdrawnAndServerTurnsKept(app, clerum, chatId, text)
      expect
        .soft(
          app.result.current.chatMessages.map(message => message.content),
          'visible server turns'
        )
        .toEqual(['first question', 'first answer', 'second question', 'second answer'])
    })

    async function expectTurnWithdrawnAndServerTurnsKept(
      app: App,
      clerum: MockClerum,
      chatId: string,
      text: string
    ) {
      expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe(text)
      await waitFor(() =>
        expect(app.result.current.chatMessages.map(message => message.content)).toContain(
          'second answer'
        )
      )
      expect.soft(visibleUserTurns(app, text), 'visible turn').toHaveLength(0)
      expect.soft(await storedUserTurns(clerum, chatId, text), 'stored turn').toHaveLength(0)
      expect
        .soft(
          (await clerum.persistedMessages(AGENT, chatId)).map(message => message.id),
          'stored server turns'
        )
        .toEqual(['turn-1-user', 'turn-1-assistant', 'turn-2-user', 'turn-2-assistant'])
    }

    it('the rejection lands after the hydrate read the local page and before it merged', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChatWithServerTurn(app, clerum)
      clerum.chat.replaceMessages.mockImplementation(clerum.replaceStoredMessages)
      const text = 'text rejected while the hydrate reads'
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)

      // The hydrate's own read of the local page (the first one after the
      // server window arrives) returns what the store held when it was read,
      // which still includes the pending turn, but only once the gate opens.
      const localRead = deferred<void>()
      let localPageRead = false
      let serverWindowSent = false
      const loadLocal = clerum.chat.loadMessages.getMockImplementation()!
      clerum.chat.loadMessages.mockImplementation(async (...args: unknown[]) => {
        const page = await loadLocal(...args)
        if (!serverWindowSent || localPageRead) return page
        localPageRead = true
        await localRead.promise
        return page
      })
      clerum.rpc.loadSessionMessages.mockImplementation(async () => {
        serverWindowSent = true
        return { ...secondWindow, chatId }
      })
      let reconcile!: Promise<void>
      act(() => {
        reconcile = app.result.current.handleSelectChat(chatId) as Promise<void>
      })
      await waitFor(() => expect(localPageRead).toBe(true))
      const rejection = await ipcGenericForbidden('rpc:invokeHostMessage')
      await act(async () => {
        post.reject(rejection)
        await pendingSend
      })
      // Witness: the withdrawal finished before the hydrate merged.
      expect(await storedUserTurns(clerum, chatId, text)).toHaveLength(0)
      const replaceCallsBefore = clerum.chat.replaceMessages.mock.calls.length
      await act(async () => {
        localRead.resolve()
        await reconcile
      })

      // Witness: the hydrate wrote its merged list.
      expect(clerum.chat.replaceMessages.mock.calls.length).toBeGreaterThan(replaceCallsBefore)
      await expectTurnWithdrawnAndServerTurnsKept(app, clerum, chatId, text)
    })

    it('the hydrate writes while the removal is still pending in the renderer', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChatWithServerTurn(app, clerum)
      clerum.chat.replaceMessages.mockImplementation(clerum.replaceStoredMessages)
      const text = 'text rejected while its removal is pending'
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)

      // The server window is requested first and held, so the switch has read
      // its local page before the rejection.
      const serverWindow = deferred<void>()
      clerum.rpc.loadSessionMessages.mockImplementation(async () => {
        await serverWindow.promise
        return { ...secondWindow, chatId }
      })
      const windowCallsBefore = clerum.rpc.loadSessionMessages.mock.calls.length
      let reconcile!: Promise<void>
      act(() => {
        reconcile = app.result.current.handleSelectChat(chatId) as Promise<void>
      })
      await waitFor(() =>
        expect(clerum.rpc.loadSessionMessages.mock.calls.length).toBeGreaterThan(windowCallsBefore)
      )

      // Main applies the removal, but its reply has not reached the renderer.
      const removalReply = deferred<void>()
      const removeStored = clerum.chat.removeMessages.getMockImplementation()!
      clerum.chat.removeMessages.mockImplementationOnce(async (...args: unknown[]) => {
        const removed = await removeStored(...args)
        await removalReply.promise
        return removed
      })
      const rejection = await ipcGenericForbidden('rpc:invokeHostMessage')
      let rejectionHandled!: Promise<void>
      act(() => {
        post.reject(rejection)
        rejectionHandled = pendingSend
      })
      await waitFor(() => expect(clerum.chat.removeMessages).toHaveBeenCalledTimes(1))
      await waitFor(async () => expect(await storedUserTurns(clerum, chatId, text)).toHaveLength(0))
      const replaceCallsBefore = clerum.chat.replaceMessages.mock.calls.length
      await act(async () => {
        serverWindow.resolve()
        await reconcile
      })
      // Witness: the hydrate wrote while the removal reply was still pending.
      expect(clerum.chat.replaceMessages.mock.calls.length).toBeGreaterThan(replaceCallsBefore)
      await act(async () => {
        removalReply.resolve()
        await rejectionHandled
      })

      await expectTurnWithdrawnAndServerTurnsKept(app, clerum, chatId, text)
    })
  })

  it('held by another path during the follow-up read', async () => {
    const { app, clerum } = await boot()
    const chatId = await createChat(app)
    const text = 'text whose follow-up read is overtaken'
    const followUp = deferred<{ hostRef: string }>()
    clerum.rpc.getHostStatus.mockImplementation(() => followUp.promise)
    clerum.rpc.invokeHostMessage.mockRejectedValueOnce(
      await ipcGenericForbidden('rpc:invokeHostMessage')
    )
    let pendingSend!: Promise<void>
    act(() => {
      pendingSend = sendFromCurrentComposer(app, text)
    })
    await waitFor(() =>
      expect(clerum.rpc.getHostStatus).toHaveBeenCalledWith(AGENT, undefined, {
        timeoutMs: 10_000,
      })
    )
    await holdByDeniedRead(
      app,
      clerum,
      chatId,
      await ipcHostAccessDenied('rpc:loadSessionMessages')
    )
    await act(async () => {
      followUp.resolve({ hostRef: AGENT })
      await pendingSend
    })

    // Witness: the send was answered once and made its follow-up read.
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
    await expectInputReturnedAfterReselect(app, clerum, chatId, text)
  })

  describe('the alert of a send kept behind Recover input', () => {
    it('a loss of access with a reference', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text sent as access is lost'
      await addReference(app)
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(
        await ipcHostAccessRevoked('rpc:invokeHostMessage')
      )
      await send(app, text)
      await waitFor(() => expect(app.result.current.selectedAgent).toBeNull())
      await reselect(app, clerum, chatId)
      // Witness: the retained failure is the visible one and keeps the raw detail.
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      expect
        .soft(app.result.current.failedAgentSend?.message, 'technical detail')
        .toContain('host_access_revoked')
      expect.soft(app.result.current.agentError, 'alert').toBe(AUTH_ALERT)
    })

    it('a generic rejection after the draft changed', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text rejected after a new draft'
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
      act(() => {
        setComposerDraft(chatId, 'a newer draft', AGENT)
      })
      const rejection = await ipcGenericForbidden('rpc:invokeHostMessage')
      await act(async () => {
        post.reject(rejection)
        await pendingSend
      })
      // Witness: the retained failure is the visible one.
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      expect.soft(app.result.current.failedAgentSend?.message, 'technical detail').toContain('403')
      expect.soft(app.result.current.agentError, 'alert').toBe(AUTH_ALERT)
    })

    it('an agent held before the POST, with a reference', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text held before the POST'
      await addReference(app)
      const activity = deferred<() => Promise<void>>()
      const activityCallsBefore = clerum.rpc.subscribeHostActivity.mock.calls.length
      clerum.rpc.subscribeHostActivity.mockImplementationOnce(() => activity.promise)
      let pendingSend!: Promise<void>
      act(() => {
        pendingSend = sendFromCurrentComposer(app, text)
      })
      await waitFor(() =>
        expect(clerum.rpc.subscribeHostActivity.mock.calls.length).toBeGreaterThan(
          activityCallsBefore
        )
      )
      await holdByDeniedRead(
        app,
        clerum,
        chatId,
        await ipcHostAccessRevoked('rpc:loadSessionMessages')
      )
      await act(async () => {
        activity.resolve(async () => undefined)
        await pendingSend
      })
      // Witness: the send stopped before its POST, and its input is the visible failure.
      expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
      await reselect(app, clerum, chatId)
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      expect.soft(app.result.current.agentError, 'alert').toBe(AUTH_ALERT)
    })

    it('a network failure, after the user resumed typing', async () => {
      const { app, clerum } = await boot()
      await createChat(app)
      const text = 'text that fails to send'
      clerum.rpc.invokeHostMessage.mockRejectedValueOnce(await networkError())
      await send(app, text)
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      expect.soft(app.result.current.agentError, 'alert at the failure').toBe(NETWORK_ALERT)
      act(() => app.result.current.clearComposerSendError())
      // Witness: the retained failure is still the visible one.
      expect(app.result.current.failedAgentSend?.content).toBe(text)
      expect.soft(app.result.current.agentError, 'alert after typing').toBe(NETWORK_ALERT)
    })

    it('a synchronous error envelope keeps the text the Host sent (control)', async () => {
      const { app, clerum } = await boot()
      await createChat(app)
      const text = 'text the Host answers with an error'
      clerum.rpc.invokeHostMessage.mockResolvedValueOnce({
        error: { message: 'The model is overloaded.', code: 'LLM_MODEL_OVERLOADED' },
      })
      await send(app, text)
      // Witness: the retained failure is the visible one.
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      expect(app.result.current.agentError).toBe('The model is overloaded.')
    })
  })

  it('an older page loaded while the removal is pending does not write the turn back', async () => {
    const { app, clerum } = await boot()
    const chatId = await createChat(app)
    // The newest window holds turns 2 and 3, so turn 1 is an older page.
    clerum.rpc.loadSessionMessages.mockResolvedValue({
      agent: AGENT,
      chatId,
      state: 'idle',
      totalTurns: 3,
      turns: [
        serverTurn(2, 'second question', 'second answer'),
        serverTurn(3, 'third question', 'third answer'),
      ],
    })
    await act(async () => {
      await app.result.current.handleSelectChat(chatId)
    })
    await waitFor(() =>
      expect(app.result.current.chatMessages.map(message => message.content)).toEqual([
        'second question',
        'second answer',
        'third question',
        'third answer',
      ])
    )
    await waitFor(() => expect(app.result.current.hasOlderMessages).toBe(true))
    clerum.chat.replaceMessages.mockImplementation(clerum.replaceStoredMessages)
    const text = 'text rejected while an older page loads'
    const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)

    // The older page is requested and held.
    const olderPage = deferred<void>()
    const hasBeforeTurn = (args: unknown[]) =>
      args.some(arg => typeof arg === 'object' && arg !== null && 'beforeTurn' in arg)
    clerum.rpc.loadSessionMessages.mockImplementation(async (...args: unknown[]) => {
      if (!hasBeforeTurn(args)) {
        return { agent: AGENT, chatId, state: 'idle', totalTurns: 3, turns: [] }
      }
      await olderPage.promise
      return {
        agent: AGENT,
        chatId,
        state: 'idle',
        totalTurns: 3,
        turns: [serverTurn(1, 'first question', 'first answer')],
      }
    })
    let backfill!: Promise<void>
    act(() => {
      backfill = app.result.current.handleLoadOlderMessages() as Promise<void>
    })
    await waitFor(() =>
      expect(clerum.rpc.loadSessionMessages.mock.calls.some(call => hasBeforeTurn(call))).toBe(true)
    )

    // Main applies the removal, but its reply has not reached the renderer.
    const removalReply = deferred<void>()
    const removeStored = clerum.chat.removeMessages.getMockImplementation()!
    clerum.chat.removeMessages.mockImplementationOnce(async (...args: unknown[]) => {
      const removed = await removeStored(...args)
      await removalReply.promise
      return removed
    })
    const rejection = await ipcGenericForbidden('rpc:invokeHostMessage')
    let rejectionHandled!: Promise<void>
    act(() => {
      post.reject(rejection)
      rejectionHandled = pendingSend
    })
    await waitFor(() => expect(clerum.chat.removeMessages).toHaveBeenCalledTimes(1))
    await waitFor(async () => expect(await storedUserTurns(clerum, chatId, text)).toHaveLength(0))
    // Witness: the turn is still in the visible list the backfill merges onto.
    expect(visibleUserTurns(app, text)).toHaveLength(1)
    const replaceCallsBefore = clerum.chat.replaceMessages.mock.calls.length
    await act(async () => {
      olderPage.resolve()
      await backfill
    })
    // Witness: the backfill wrote a list holding the older turn.
    const backfillWrites = clerum.chat.replaceMessages.mock.calls.slice(replaceCallsBefore)
    expect(
      backfillWrites.some(([, , messages]) =>
        (messages as Array<{ id: string }>).some(message => message.id === 'turn-1-user')
      )
    ).toBe(true)
    await act(async () => {
      removalReply.resolve()
      await rejectionHandled
    })

    expect.soft(await storedUserTurns(clerum, chatId, text), 'stored turn').toHaveLength(0)
    expect.soft(visibleUserTurns(app, text), 'visible turn').toHaveLength(0)
    expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe(text)
  })

  it('a turn withdrawn while its chat is hidden does not come back from memory', async () => {
    const { app, clerum } = await boot()
    const chatB = await createChat(app)
    const chatA = await createChat(app)
    const text = 'text from chat A'
    const warn = vi.spyOn(console, 'warn')
    const localReadFailures = () =>
      warn.mock.calls.filter(([label]) => label === '[chat-history] failed to load local messages')
        .length
    const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
    await waitFor(() => expect(visibleUserTurns(app, text)).toHaveLength(1))
    const selectChat = async (chatId: string) => {
      await act(async () => {
        await app.result.current.handleSelectChat(chatId)
      })
      await waitFor(() => expect(app.result.current.activeChatId).toBe(chatId))
    }
    const loadLocal = clerum.chat.loadMessages.getMockImplementation()!
    const failNextLocalReadOf = (chatId: string) => {
      let failed = false
      clerum.chat.loadMessages.mockImplementation(async (...args: unknown[]) => {
        if (!failed && args[1] === chatId) {
          failed = true
          throw new Error('local chat store unavailable')
        }
        return loadLocal(...args)
      })
    }

    // Witness: with a failed local read, the remembered transcript is what is
    // shown. The pending turn comes back from memory while the send is pending.
    await selectChat(chatB)
    failNextLocalReadOf(chatA)
    await selectChat(chatA)
    expect(localReadFailures()).toBe(1)
    expect(visibleUserTurns(app, text), 'remembered while pending').toHaveLength(1)
    clerum.chat.loadMessages.mockImplementation(loadLocal)

    await selectChat(chatB)
    const rejection = await ipcGenericForbidden('rpc:invokeHostMessage')
    await act(async () => {
      post.reject(rejection)
      await pendingSend
    })
    // Witness: the turn was withdrawn while chat B was shown.
    expect(clerum.chat.removeMessages).toHaveBeenCalledTimes(1)
    expect(await storedUserTurns(clerum, chatA, text)).toHaveLength(0)

    // The server window stays pending, so only the first paint is observed.
    const serverWindow = deferred<never>()
    clerum.rpc.loadSessionMessages.mockImplementation(() => serverWindow.promise)
    failNextLocalReadOf(chatA)
    act(() => {
      void app.result.current.handleSelectChat(chatA)
    })
    await waitFor(() => expect(app.result.current.activeChatId).toBe(chatA))
    await waitFor(() => expect(localReadFailures()).toBe(2))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(visibleUserTurns(app, text), 'visible turn on return').toHaveLength(0)
    clerum.chat.loadMessages.mockImplementation(loadLocal)
  })

  it('a logout during the follow-up read leaves the draft store and the turn alone', async () => {
    const { app, clerum, handle } = await boot()
    const signedInState = handle.getSessionState.getMockImplementation() as
      | (() => Promise<unknown>)
      | undefined
    if (!signedInState) throw new Error('The harness session state producer is unavailable')
    let signedIn = true
    handle.getSessionState.mockImplementation(async () =>
      signedIn ? signedInState() : { authenticated: false, me: null }
    )
    handle.logout.mockImplementation(async () => {
      signedIn = false
      return { ok: true, sessionGeneration: 2 }
    })
    const chatId = await createChat(app)
    const text = 'text rejected before a logout during the read'
    const followUp = deferred<{ hostRef: string }>()
    clerum.rpc.getHostStatus.mockImplementation(() => followUp.promise)
    clerum.rpc.invokeHostMessage.mockRejectedValueOnce(
      await ipcGenericForbidden('rpc:invokeHostMessage')
    )
    let pendingSend!: Promise<void>
    act(() => {
      pendingSend = sendFromCurrentComposer(app, text)
    })
    await waitFor(() =>
      expect(clerum.rpc.getHostStatus).toHaveBeenCalledWith(AGENT, undefined, {
        timeoutMs: 10_000,
      })
    )
    // The send already emptied this chat's draft, so a draft of another chat
    // is what can show that the logout cleared the draft store.
    setComposerDraft('another-chat', 'draft written before the logout', AGENT)
    expect(getComposerDraft('another-chat', AGENT)).toBe('draft written before the logout')
    await act(async () => app.result.current.handleLogout())
    await act(async () => app.result.current.loadSession())
    await waitFor(() => expect(app.result.current.isAuthenticated).toBe(false))
    // Witness: the logout cleared the draft store.
    expect(getComposerDraft('another-chat', AGENT), 'draft of another chat').toBe('')
    await act(async () => {
      followUp.resolve({ hostRef: AGENT })
      await pendingSend
    })

    // Witness: the send was answered once and its follow-up read settled.
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(1)
    expect.soft(getComposerDraft(chatId, AGENT), 'draft').toBe('')
    expect.soft(clerum.chat.removeMessages, 'removal').not.toHaveBeenCalled()
  })

  describe('the composer attachments while a rejected send was pending', () => {
    it('a text-only send rejected after a document was attached keeps that document', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'text-only send'
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
      const note = new File(['attached during the POST'], 'later.txt', { type: 'text/plain' })
      act(() => app.result.current.handleAddComposerFiles([note], ''))
      await waitFor(() =>
        expect(app.result.current.composerFileAttachments.map(file => file.status)).toEqual([
          'ready',
        ])
      )
      const rejection = await http401()
      await act(async () => {
        post.reject(rejection)
        await pendingSend
      })

      // Witness: the put-back ran.
      expect(getComposerDraft(chatId, AGENT)).toBe(text)
      expect(app.result.current.composerFileAttachments.map(file => file.filename)).toEqual([
        'later.txt',
      ])
    })

    it('a send with a reference rejected after the attachments changed is retained', async () => {
      const { app, clerum } = await boot()
      const chatId = await createChat(app)
      const text = 'send with a reference'
      await addReference(app)
      const { post, pendingSend } = await sendHeldAtPost(app, clerum, text)
      await waitFor(() => expect(app.result.current.composerReferenceAttachments).toHaveLength(0))
      const laterReference = { ...REFERENCE, id: 'later-ref', name: 'later' }
      act(() => app.result.current.handleAddComposerReferenceAttachments([laterReference] as never))
      await waitFor(() => expect(app.result.current.composerReferenceAttachments).toHaveLength(1))
      const rejection = await http401()
      await act(async () => {
        post.reject(rejection)
        await pendingSend
      })

      // Witness: the send ended and kept its payload.
      await waitFor(() => expect(app.result.current.failedAgentSend?.content).toBe(text))
      expect(app.result.current.failedAgentSend?.references.map(reference => reference.id)).toEqual(
        [REFERENCE.id]
      )
      expect(getComposerDraft(chatId, AGENT)).toBe('')
      expect(app.result.current.composerReferenceAttachments.map(item => item.id)).toEqual([
        'later-ref',
      ])
    })
  })
})
