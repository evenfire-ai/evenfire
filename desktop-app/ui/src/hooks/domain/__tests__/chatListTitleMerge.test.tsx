// @vitest-environment jsdom
/**
 * spec 15 §2.2 — the session-title precedence merge, asserted through the
 * observable sidebar output (pr-discipline T4: assert the title the user sees,
 * not an intermediate effect). Covers cases A–D of the decision table for the
 * agent-scoped chat list, plus the cross-agent "Latest sessions" placeholder.
 *
 * T1: the catalog pages come from the fake session catalog, encoded by the
 * contract's own producer, so the fixtures are derived from the producer
 * instead of hand-built parsed shapes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { act, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import {
  HOST_ACCESS_REVOKED_CODE,
  HOST_ACCESS_REVOKED_MESSAGE,
} from '../../../../../src/upstreamErrors'
import {
  getComposerDraft,
  resetComposerDraftStore,
  setComposerDraft,
} from '../../../lib/composerDraftStore'
import { httpErrorStatus, isConfirmedHostAccessRevoked } from '../../../lib/format'
import { localIndex } from './__fixtures__/catalogFixtures'
import { renderController } from './__fixtures__/controllerHarness'
import { serverError } from './__fixtures__/fakeCatalogServer'
import {
  ipcGenericForbidden,
  ipcHostAccessDenied,
  ipcHostAccessRevoked,
  ipcHostWaking,
  ipcHttpError,
  ipcServerErrorMentioning403,
  wrapLikeElectronIpc,
} from './__fixtures__/ipcErrors'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  resetComposerDraftStore()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

describe('HTTP status parsing through Electron IPC', () => {
  it.each([
    [
      "Error invoking remote method 'rpc:listSessions': Error: 403 Forbidden: host_access_revoked",
      403,
    ],
    ["Error invoking remote method 'rpc:listSessions': Error: 401 Unauthorized", 401],
    [
      "Error invoking remote method 'rpc:listSessions': Error: 503 Service Unavailable: upstream mentioned 403",
      503,
    ],
    ["Error invoking remote method 'rpc:invoke': Error: 403 Forbidden", 403],
    ['request to support-401 failed', undefined],
  ])('parses %s as %s', (message, expected) => {
    expect(httpErrorStatus(message)).toBe(expected)
  })

  // Electron never emits the wrapper without the quoted channel, so a
  // quote-less prefix is not stripped and no status is read through it.
  it('does not strip a wrapper that lacks the quoted channel Electron always emits', () => {
    expect(
      httpErrorStatus("Error invoking remote method 'rpc:listSessions': Error: 403 Forbidden")
    ).toBe(403)
    expect(httpErrorStatus('Error invoking remote method: Error: 403 Forbidden')).toBeUndefined()
  })

  // R2-B1 / NEW-dui-3: every shape the real producers emit, wrapped by IPC.
  it.each([
    ['listSessions revoked', () => ipcHostAccessRevoked('rpc:listSessions'), 403, true],
    [
      'loadSessionMessages revoked',
      () => ipcHostAccessRevoked('rpc:loadSessionMessages'),
      403,
      true,
    ],
    ['renameSession revoked', () => ipcHostAccessRevoked('rpc:renameSession'), 403, true],
    ['invokeHostMessage revoked', () => ipcHostAccessRevoked('rpc:invokeHostMessage'), 403, true],
    ['getTaskResult revoked', () => ipcHostAccessRevoked('rpc:getTaskResult'), 403, true],
    ['listSessions host_access_denied', () => ipcHostAccessDenied('rpc:listSessions'), 403, false],
    ['List sessions failed (403)', () => ipcGenericForbidden('rpc:listSessions'), 403, false],
    ['Rename session failed (403)', () => ipcGenericForbidden('rpc:renameSession'), 403, false],
    ['ApiError 403 Forbidden: …', () => ipcGenericForbidden('rpc:invokeHostMessage'), 403, false],
    [
      'ApiError 401 Unauthorized: …',
      () => ipcHttpError('rpc:getTaskResult', 401, 'Unauthorized', { error: 'expired' }),
      401,
      false,
    ],
    [
      'List sessions 503 body mentions 403',
      () => ipcServerErrorMentioning403('rpc:listSessions'),
      503,
      false,
    ],
    [
      'ApiError 503 body mentions 403',
      () => ipcServerErrorMentioning403('rpc:invokeHostMessage'),
      503,
      false,
    ],
    [
      'host_waking for support-401',
      async () => ipcHostWaking('rpc:invokeHostMessage', 'support-401'),
      undefined,
      false,
    ],
  ])('classifies the real %s', async (_label, build, status, revoked) => {
    const error = await build()
    expect(error.message).toMatch(/^Error invoking remote method 'rpc:[A-Za-z]+': Error: /)
    expect(httpErrorStatus(error)).toBe(status)
    expect(isConfirmedHostAccessRevoked(error)).toBe(revoked)
  })

  // R3-L16: only the upstream projection's exact text confirms a revocation.
  // No producer emits a rename-prefixed revocation, so that spelling is not
  // accepted either; every case still carries a parsed 403.
  it.each([
    ['the IPC-wrapped Host-wide revocation', HOST_ACCESS_REVOKED_MESSAGE, true],
    [
      'a rename-prefixed revocation no producer emits',
      `Rename session failed (403): ${HOST_ACCESS_REVOKED_CODE}`,
      false,
    ],
    ['the real generic rename denial', 'Rename session failed (403)', false],
  ])('confirms revocation only for %s', (_label, message, revoked) => {
    const error = wrapLikeElectronIpc('rpc:renameSession', new Error(message))
    expect(httpErrorStatus(error)).toBe(403)
    expect(isConfirmedHostAccessRevoked(error)).toBe(revoked)
  })
})

const T = Date.parse('2026-11-20T10:00:00.000Z')

/** A catalog row with a title, or none when `title` is undefined. */
function row(agent: string, chatId: string, title: string | undefined, at = T) {
  return dbRow(agent, chatId, at, { title: title ?? null })
}

describe('chat list title merge (spec 15 §2.2, cases A–D)', () => {
  it('case A: server-only session with a title shows the server title (no placeholder)', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([row('agent-x', 'chat-a', 'Deploy staging')])

    const { result } = renderController({ selectedAgent: 'agent-x', agentNames: ['agent-x'] })

    await waitFor(() =>
      expect(result.current.chatList.find(c => c.id === 'chat-a')?.title).toBe('Deploy staging')
    )
  })

  it('case B: server-only session with no title shows the "Chat <id>" placeholder', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([row('agent-x', 'chat-bcdef012345', undefined)])

    const { result } = renderController({ selectedAgent: 'agent-x', agentNames: ['agent-x'] })

    await waitFor(() =>
      expect(result.current.chatList.find(c => c.id === 'chat-bcdef012345')?.title).toBe(
        'Chat chat-bcd'
      )
    )
  })

  it('case C: cached session + server title -> server wins (picks up a rename from another device)', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'chat-c', title: 'old local name' }]))
    clerum.catalogServer.setRows([row('agent-x', 'chat-c', 'renamed on device B')])

    const { result } = renderController({ selectedAgent: 'agent-x', agentNames: ['agent-x'] })

    await waitFor(() =>
      expect(result.current.chatList.find(c => c.id === 'chat-c')?.title).toBe(
        'renamed on device B'
      )
    )
  })

  it('case D: cached session + server sends no title -> local fallback survives', async () => {
    clerum.chat.getIndex.mockResolvedValue(
      localIndex([{ id: 'chat-d', title: 'my local only name' }])
    )
    clerum.catalogServer.setRows([row('agent-x', 'chat-d', undefined)])

    const { result } = renderController({ selectedAgent: 'agent-x', agentNames: ['agent-x'] })

    // Wait until the catalog head has been published, then confirm the local
    // title was NOT clobbered by a placeholder.
    await waitFor(() => expect(result.current.chatListLoading).toBe(false))
    await waitFor(() => expect(clerum.catalog.listSessions).toHaveBeenCalled())
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(result.current.chatList.find(c => c.id === 'chat-d')?.title).toBe('my local only name')
  })
})

describe('cross-agent "Latest sessions" title merge (spec 15 §2.2)', () => {
  it('case A: server title on a cross-agent session replaces the placeholder', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([row('agent-y', 'chat-y', 'Cross-device title')])

    const { result } = renderController({
      selectedAgent: 'agent-x',
      agentNames: ['agent-x', 'agent-y'],
    })

    await waitFor(() =>
      expect(
        result.current.latestChatSessions.find(s => s.agentRef === 'agent-y' && s.id === 'chat-y')
          ?.title
      ).toBe('Cross-device title')
    )
  })

  it('case B: no server title on a cross-agent session shows the "Chat <id>" placeholder', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([row('agent-y', 'chat-yabcdef01', undefined)])

    const { result } = renderController({
      selectedAgent: 'agent-x',
      agentNames: ['agent-x', 'agent-y'],
    })

    await waitFor(() =>
      expect(
        result.current.latestChatSessions.find(
          s => s.agentRef === 'agent-y' && s.id === 'chat-yabcdef01'
        )?.title
      ).toBe('Chat chat-yab')
    )
  })
})

describe('confirmed deletion catalog protection', () => {
  it('keeps a deleted session out of selected-agent and cross-agent catalogs after reload', async () => {
    expect(setComposerDraft('deleted-x', 'existing draft', 'agent-x')).toBe(true)
    clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
      agentRef === 'agent-y'
        ? localIndex([], ['deleted-y'])
        : localIndex([{ id: 'kept-x', title: 'Kept chat' }], ['deleted-x'])
    )
    clerum.catalogServer.setRows([
      row('agent-y', 'deleted-y', undefined),
      row('agent-x', 'deleted-x', undefined),
      row('agent-x', 'kept-x', undefined, T - 1000),
    ])

    const { result } = renderController({
      selectedAgent: 'agent-x',
      agentNames: ['agent-x', 'agent-y'],
    })
    await waitFor(() => expect(result.current.chatList.map(chat => chat.id)).toEqual(['kept-x']))
    await waitFor(() => expect(result.current.latestChatSessionsLoading).toBe(false))
    expect(result.current.latestChatSessions.map(session => session.id)).not.toContain('deleted-x')
    expect(result.current.latestChatSessions.map(session => session.id)).not.toContain('deleted-y')
    expect(getComposerDraft('deleted-x', 'agent-x')).toBe('existing draft')
    expect(setComposerDraft('deleted-x', 'later edit', 'agent-x')).toBe(true)
    expect(getComposerDraft('deleted-x', 'agent-x')).toBe('later edit')
  })
})

describe('revoked host catalog protection', () => {
  it('filters held-host sessions from the sidebar while retaining them for recovery', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([row('agent-a', 'cached-session', 'Private title')])
    const controller = renderController({
      selectedAgent: null,
      agentNames: ['agent-a'],
    })

    await waitFor(() =>
      expect(controller.result.current.latestChatSessions.map(session => session.id)).toEqual([
        'cached-session',
      ])
    )

    controller.hostAuthority.hold('agent-a', 'uncertain')
    expect(controller.hostAuthority.isBlocked('agent-a')).toBe(true)
    expect(controller.result.current.latestChatSessions).toEqual([])

    controller.hostAuthority.release('agent-a')
    await waitFor(() =>
      expect(controller.result.current.latestChatSessions.map(session => session.id)).toEqual([
        'cached-session',
      ])
    )
  })

  it('hides a nonselected host after 403 and blocks direct reselection', async () => {
    const blocked = new Set<string>()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([row('agent-y', 'protected-y', undefined)])
    const controller = renderController({
      selectedAgent: 'agent-x',
      agentNames: ['agent-x', 'agent-y'],
      onHostAccessRevoked: agentRef => blocked.add(agentRef),
      onHostAuthorityUncertain: agentRef => blocked.add(agentRef),
      isHostAccessBlocked: agentRef => blocked.has(agentRef),
    })
    await waitFor(() =>
      expect(controller.result.current.latestChatSessions.some(s => s.id === 'protected-y')).toBe(
        true
      )
    )

    clerum.rpc.loadSessionMessages.mockRejectedValue(
      await ipcHostAccessRevoked('rpc:loadSessionMessages')
    )
    await expect(
      controller.result.current.reconcileChat(makeTaskKey('agent-y', 'protected-y'), {
        reason: 'background_refresh',
      })
    ).resolves.toBe('revoked')
    expect(blocked.has('agent-y')).toBe(true)
    await waitFor(() =>
      expect(controller.result.current.latestChatSessions.some(s => s.id === 'protected-y')).toBe(
        false
      )
    )

    await controller.result.current.switchToChat('agent-y', 'protected-y')
    expect(controller.result.current.activeChatId).toBeNull()
    expect(clerum.chat.loadMessages).not.toHaveBeenCalledWith(
      'agent-y',
      'protected-y',
      expect.anything()
    )
  })

  it('keeps the selected agent and cached chat list after a 503 catalog failure', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'cached-a', title: 'Cached chat' }]))
    clerum.catalog.listSessions.mockRejectedValue(await serverError(503))
    const controller = renderController({
      selectedAgent: 'agent-a',
      agentNames: ['agent-a'],
    })
    await waitFor(() => expect(clerum.catalog.listSessions).toHaveBeenCalled())
    await waitFor(() =>
      expect(controller.result.current.chatList.some(chat => chat.id === 'cached-a')).toBe(true)
    )
    expect(controller.hostAuthority.isBlocked('agent-a')).toBe(false)
    await waitFor(() => expect(controller.spies.pushToast).toHaveBeenCalledTimes(1))
    expect(controller.spies.pushToast).toHaveBeenCalledWith(
      'Chat list is offline. Showing saved chats.',
      'info'
    )
  })

  it('does not show the offline toast for a client-side catalog error', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'cached-a', title: 'Cached chat' }]))
    clerum.catalog.listSessions.mockRejectedValue(
      await ipcHttpError('rpc:listSessions', 400, 'Bad Request', { error: 'invalid query' })
    )
    const controller = renderController({
      selectedAgent: 'agent-a',
      agentNames: ['agent-a'],
    })

    await waitFor(() => expect(clerum.catalog.listSessions).toHaveBeenCalled())
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(controller.spies.pushToast).not.toHaveBeenCalledWith(
      expect.stringContaining('Chat list'),
      'info'
    )
  })
})

describe('late catalog response', () => {
  it.each(['revocation', 'confirmed deletion'])(
    'does not publish Host A after %s while the catalog head is pending',
    async action => {
      const blocked = new Set<string>()
      clerum.chat.getIndex.mockResolvedValue(localIndex([]))
      clerum.catalogServer.setRows([
        row('agent-a', 'session-a', undefined),
        row('agent-b', 'session-b', undefined, T - 1000),
      ])
      clerum.catalogServer.holdCalls(true)
      const controller = renderController({
        selectedAgent: null,
        agentNames: ['agent-a', 'agent-b'],
        onHostAccessRevoked: agentRef => blocked.add(agentRef),
        onHostAuthorityUncertain: agentRef => blocked.add(agentRef),
        isHostAccessBlocked: agentRef => blocked.has(agentRef),
      })
      await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(1))

      if (action === 'revocation') {
        clerum.rpc.loadSessionMessages.mockRejectedValue(
          await ipcHostAccessRevoked('rpc:loadSessionMessages')
        )
        await act(async () => {
          await controller.result.current.reconcileChat(makeTaskKey('agent-a', 'session-a'), {
            reason: 'background_refresh',
          })
        })
        expect(blocked.has('agent-a')).toBe(true)
      } else {
        await act(async () => {
          const deletion = await controller.result.current.captureChatDeleteFence('agent-a')
          await controller.result.current.handleDeleteChatForAgent('agent-a', 'session-a', deletion)
        })
        expect(clerum.chat.delete).toHaveBeenCalledWith(
          'agent-a',
          'session-a',
          expect.objectContaining({ version: 1, bindingGeneration: 1 })
        )
      }

      await act(async () => {
        clerum.catalogServer.holdCalls(false)
        for (const call of clerum.catalogServer.pending()) call.releaseAsSent()
      })
      await waitFor(() =>
        expect(
          controller.result.current.latestChatSessions.some(chat => chat.id === 'session-b')
        ).toBe(true)
      )
      expect(
        controller.result.current.latestChatSessions.some(chat => chat.id === 'session-a')
      ).toBe(false)
    }
  )
})
