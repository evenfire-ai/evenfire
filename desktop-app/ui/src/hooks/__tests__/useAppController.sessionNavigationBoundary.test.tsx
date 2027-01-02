// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { DESKTOP_ROUTES } from '@constants/navigation'
import {
  getComposerDraft,
  isComposerDraftOwnerRetired,
  resetComposerDraftStore,
  setComposerDraft,
} from '@lib/composerDraftStore'
import { activeWorkspaceTab } from '@lib/workspaceTabs'
import {
  HARNESS_ME,
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const userA = {
  id: 'user-a',
  email: 'a@example.test',
  name: 'User A',
  teamId: 'team-a',
  teamName: 'Team A',
}
const userB = {
  id: 'user-b',
  email: 'b@example.test',
  name: 'User B',
  teamId: 'team-b',
  teamName: 'Team B',
}

describe('useAppController session navigation boundary', () => {
  let unmount: (() => void) | null = null

  afterEach(() => {
    unmount?.()
    unmount = null
    resetComposerDraftStore()
    vi.restoreAllMocks()
    uninstallMockClerum()
  })

  it('discards A navigation and selected agent before B signs in', async () => {
    let session: { authenticated: boolean; me: typeof userA | typeof userB | null } = {
      authenticated: true,
      me: userA,
    }
    const { handle } = installAppControllerClerum({ agentNames: ['agent-x'] })
    handle.getSessionState.mockImplementation(async () => session)
    handle.logout.mockImplementation(async () => {
      session = { authenticated: false, me: null }
      return { ok: true, sessionGeneration: 2 }
    })
    handle.passwordLogin.mockImplementation(async () => {
      session = { authenticated: true, me: userB }
      return { authenticated: true, me: userB }
    })

    const app = renderAppController()
    unmount = app.unmount

    await waitFor(() => expect(app.result.current.booting).toBe(false))
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))

    act(() => {
      app.result.current.setSelectedAgent('agent-x')
      app.result.current.handleNavSelect(DESKTOP_ROUTES.settings)
      app.result.current.openFilesSection('gfs://main/0123456789abcdef0123456789abcdef')
      app.result.current.handleNavSelect(DESKTOP_ROUTES.settings)
    })
    expect(app.result.current.selectedAgent).toBe('agent-x')
    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.settings)

    await act(async () => app.result.current.handleLogout())
    await act(async () => app.result.current.loadSession())
    await waitFor(() => expect(app.result.current.isAuthenticated).toBe(false))

    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.chat)
    expect(app.result.current.selectedAgent).toBeNull()
    expect(app.result.current.workspaceTabs.tabs).toHaveLength(1)
    expect(activeWorkspaceTab(app.result.current.workspaceTabs)).toMatchObject({
      kind: 'chat',
      chat: { agentRef: null, chatId: null },
    })
    expect(
      app.result.current.workspaceTabs.tabs.some(
        tab => tab.kind === 'files' && tab.files?.path !== null
      )
    ).toBe(false)
    const resetBlank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (resetBlank?.kind !== 'chat' || !resetBlank.draftOwnerId)
      throw new Error('Logout did not create a blank owner')
    expect(setComposerDraft(null, 'after logout', undefined, resetBlank.draftOwnerId)).toBe(true)
    expect(getComposerDraft(null, undefined, resetBlank.draftOwnerId)).toBe('after logout')

    act(() => {
      app.result.current.setEmail(userB.email)
      app.result.current.setPassword('test-password')
    })
    await act(async () => app.result.current.handlePasswordLogin())
    await waitFor(() => expect(app.result.current.me?.id).toBe(userB.id))

    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.chat)
    expect(app.result.current.selectedAgent).toBeNull()
    expect(app.result.current.workspaceTabs.tabs).toHaveLength(1)
    expect(activeWorkspaceTab(app.result.current.workspaceTabs)?.draftOwnerId).toBe(
      resetBlank.draftOwnerId
    )
    expect(getComposerDraft(null, undefined, resetBlank.draftOwnerId)).toBe('')
  })

  it('clears the surviving first-login blank and keeps it usable', async () => {
    const { handle } = installAppControllerClerum({
      startAuthenticated: false,
      agentNames: ['agent-x'],
    })
    const app = renderAppController()
    unmount = app.unmount
    await waitFor(() => expect(app.result.current.booting).toBe(false))
    expect(app.result.current.isAuthenticated).toBe(false)
    const initial = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (initial?.kind !== 'chat' || !initial.draftOwnerId) throw new Error('Missing initial owner')
    const owner = initial.draftOwnerId
    expect(setComposerDraft(null, 'pre-login text', undefined, owner)).toBe(true)
    act(() => {
      app.result.current.setEmail('first@example.test')
      app.result.current.setPassword('test-password')
    })
    await act(async () => app.result.current.handlePasswordLogin())
    await waitFor(() => expect(app.result.current.isAuthenticated).toBe(true))
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
    expect(handle.passwordLogin).toHaveBeenCalledOnce()
    expect(activeWorkspaceTab(app.result.current.workspaceTabs)?.draftOwnerId).toBe(owner)
    expect(getComposerDraft(null, undefined, owner)).toBe('')
    expect(setComposerDraft(null, 'unbound after login', undefined, owner)).toBe(true)
    expect(getComposerDraft(null, undefined, owner)).toBe('unbound after login')
    expect(setComposerDraft(null, '', undefined, owner)).toBe(true)
    expect(isComposerDraftOwnerRetired(owner)).toBe(false)
    await act(async () =>
      app.result.current.handleSelectChatAgent('agent-x', { selectLatest: false })
    )
    expect(activeWorkspaceTab(app.result.current.workspaceTabs)?.draftOwnerId).toBe(owner)
    expect(setComposerDraft(null, 'first-login edit', 'agent-x', owner)).toBe(true)
    expect(getComposerDraft(null, 'agent-x', owner)).toBe('first-login edit')
  })

  it('does not send a held blank draft after logout retires its owner', async () => {
    const { clerum, handle } = installAppControllerClerum({ agentNames: ['agent-x'] })
    const getSessionState = handle.getSessionState.getMockImplementation() as
      | (() => Promise<{ authenticated: boolean; me: unknown | null }>)
      | undefined
    if (!getSessionState) throw new Error('Expected the session-state producer')
    let authenticated = true
    handle.getSessionState.mockImplementation(async () => ({
      ...(await getSessionState()),
      authenticated,
    }))
    handle.logout.mockImplementation(async () => {
      authenticated = false
      return { ok: true, sessionGeneration: 2 }
    })
    const app = renderAppController()
    unmount = app.unmount

    await waitFor(() => expect(app.result.current.booting).toBe(false))
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
    act(() => {
      app.result.current.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const blank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (blank?.kind !== 'chat' || blank.chat?.chatId !== null || !blank.draftOwnerId) {
      throw new Error('The controller did not create an owned blank chat')
    }

    const createChat = clerum.chat.create.getMockImplementation()
    if (!createChat) throw new Error('Expected the real ChatStore create producer')
    let releaseCreate!: () => void
    const heldCreate = new Promise<void>(resolve => {
      releaseCreate = resolve
    })
    let signalCreated!: () => void
    const createCompleted = new Promise<void>(resolve => {
      signalCreated = resolve
    })
    clerum.chat.create.mockImplementation(async (agentRef, chatId) => {
      const meta = await createChat(agentRef, chatId)
      signalCreated()
      await heldCreate
      return meta
    })
    const acceptedText = 'session-bound accepted text'
    act(() => setComposerDraft(null, acceptedText, 'agent-x', blank.draftOwnerId))
    let sendPromise!: Promise<void>
    act(() => {
      sendPromise = app.result.current.handleSendAgentMessage(acceptedText, blank.draftOwnerId)
    })
    await createCompleted

    try {
      await act(async () => app.result.current.handleLogout())
      await act(async () => app.result.current.loadSession())
      await waitFor(() => expect(app.result.current.isAuthenticated).toBe(false))
      expect(isComposerDraftOwnerRetired(blank.draftOwnerId)).toBe(true)

      await act(async () => {
        releaseCreate()
        await sendPromise
      })

      expect(clerum.rpc.invokeHostMessage).not.toHaveBeenCalled()
      expect(getComposerDraft(null, 'agent-x', blank.draftOwnerId)).toBe('')
    } finally {
      releaseCreate()
      await act(async () => {
        await sendPromise?.catch(() => undefined)
      })
    }
  })

  it('resets a direct principal change before refresh and keeps a later user selection', async () => {
    let session = { authenticated: true, me: userA as typeof userA | typeof userB }
    const { handle } = installAppControllerClerum({ agentNames: ['agent-x'] })
    handle.getSessionState.mockImplementation(async () => session)
    const app = renderAppController()
    unmount = app.unmount

    await waitFor(() => expect(app.result.current.booting).toBe(false))
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))

    act(() => {
      app.result.current.setSelectedAgent('agent-x')
      app.result.current.handleNavSelect(DESKTOP_ROUTES.settings)
    })
    session = { authenticated: true, me: userB }
    let resolveCatalog!: (value: {
      userId: string
      teamId: string
      agentNames: string[]
      userAgentNames: string[]
      teamAgentNames: string[]
      mcpServersByAgent: Record<string, unknown>
      agentContextByName: Record<string, unknown>
      agentProviderByName: Record<string, unknown>
      contextIds: string[]
      userContextIds: string[]
      teamContextIds: string[]
    }) => void
    handle.refreshCatalog.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveCatalog = resolve
        })
    )
    const catalogForB = {
      userId: userB.id,
      teamId: userB.teamId,
      agentNames: ['agent-x'],
      userAgentNames: ['agent-x'],
      teamAgentNames: [],
      mcpServersByAgent: {},
      agentContextByName: {},
      agentProviderByName: {},
      contextIds: [],
      userContextIds: [],
      teamContextIds: [],
    }

    act(() => {
      app.result.current.setEmail(userB.email)
      app.result.current.setPassword('test-password')
    })
    let login: Promise<void> | undefined
    act(() => {
      login = app.result.current.handlePasswordLogin()
    })
    await waitFor(() => expect(handle.passwordLogin).toHaveBeenCalled())
    await waitFor(() => expect(app.result.current.me?.id).toBe(userB.id))
    await waitFor(() => expect(resolveCatalog).toBeTypeOf('function'))

    act(() => app.result.current.handleNavSelect(DESKTOP_ROUTES.files))
    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.files)

    await act(async () => {
      resolveCatalog(catalogForB)
      await login
    })
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))

    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.files)
    expect(app.result.current.selectedAgent).toBeNull()
    expect(app.result.current.workspaceTabs.tabs).toHaveLength(2)
  })

  it('retires the prior blank when the same user changes email without a global draft clear', async () => {
    const { handle } = installAppControllerClerum({ agentNames: ['agent-x'] })
    const app = renderAppController()
    unmount = app.unmount

    await waitFor(() => expect(app.result.current.booting).toBe(false))
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
    await act(async () => {
      await app.result.current.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    const originalBlank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (originalBlank?.kind !== 'chat' || !originalBlank.draftOwnerId) {
      throw new Error('The current principal has no owned blank chat')
    }
    const originalOwnerId = originalBlank.draftOwnerId
    expect(setComposerDraft(null, 'private prior-principal text', 'agent-x', originalOwnerId)).toBe(
      true
    )

    handle.getSessionState.mockResolvedValueOnce({
      authenticated: true,
      me: { ...HARNESS_ME, email: 'updated-user@example.test' },
      sessionGeneration: 1,
    })
    await act(async () => app.result.current.loadSession())

    expect(app.result.current.authenticatedPrincipalIdentity).toBe(
      `${HARNESS_ME.id}:updated-user@example.test`
    )
    expect(isComposerDraftOwnerRetired(originalOwnerId)).toBe(true)
    expect(getComposerDraft(null, 'agent-x', originalOwnerId)).toBe('')
    expect(setComposerDraft(null, 'late prior-principal input', 'agent-x', originalOwnerId)).toBe(
      false
    )
    const replacementBlank = activeWorkspaceTab(app.result.current.workspaceTabs)
    if (replacementBlank?.kind !== 'chat' || !replacementBlank.draftOwnerId) {
      throw new Error('The updated principal has no fresh blank chat')
    }
    expect(replacementBlank.draftOwnerId).not.toBe(originalOwnerId)
    expect(getComposerDraft(null, 'agent-x', replacementBlank.draftOwnerId)).toBe('')
    await act(async () => {
      await app.result.current.handleSelectChatAgent('agent-x', { selectLatest: false })
    })
    expect(
      setComposerDraft(null, 'fresh principal text', 'agent-x', replacementBlank.draftOwnerId)
    ).toBe(true)
    expect(getComposerDraft(null, 'agent-x', replacementBlank.draftOwnerId)).toBe(
      'fresh principal text'
    )
  })
})
