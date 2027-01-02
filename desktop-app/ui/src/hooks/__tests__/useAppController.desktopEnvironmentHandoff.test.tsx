// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { DESKTOP_ROUTES } from '@constants/navigation'
import {
  getComposerDraft,
  resetComposerDraftStore,
  setComposerDraft,
} from '@lib/composerDraftStore'
import { activeWorkspaceTab } from '@lib/workspaceTabs'
import { MainWindowDocument } from '../../../../src/mainWindowDocument'
import { SessionExits } from '../../../../src/sessionExit'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../../../testSupport/appService.nativeCommitTestHarness'
import { sessionUuid, testSessionToken } from '../../../../testSupport/sessionTokens'
import {
  type AppControllerDesktopEnvironmentHandoffProducer,
  installAppControllerClerum,
  renderAppController,
} from '../domain/__tests__/__fixtures__/appControllerHarness'
import { uninstallMockClerum } from '../domain/__tests__/__fixtures__/mockClerum'
import { desktopQueryKeys } from '../domain/queryKeys'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Longer than any other notice: it says what to do. */
const tokenNotice = (environment: string) => ({
  text: `Signed out, but some local cleanup failed: the saved sign-in could not be removed, so Evenfire may sign you in again on this computer. To check, quit and reopen it while online and in “${environment}”. If it signs you in, log out again.`,
  durationMs: 10_000,
})

describe('useAppController desktop environment handoff', () => {
  let unmount: (() => void) | null = null

  beforeEach(() => {
    resetComposerDraftStore()
  })

  afterEach(async () => {
    unmount?.()
    unmount = null
    vi.restoreAllMocks()
    uninstallMockClerum()
    resetComposerDraftStore()
    await cleanupNativeCommitTestHarness()
  })

  async function openSwitchConfirmation() {
    const native = await createNativeCommitTestHarness()
    const producer = native.service as unknown as AppControllerDesktopEnvironmentHandoffProducer & {
      authClient: unknown
      passwordLogin: (email: string, password: string) => Promise<unknown>
      suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void>
    }
    producer.authClient = {
      passwordLogin: vi.fn().mockResolvedValue({
        token: testSessionToken('synthetic-session-a', { userId: 'user-1' }),
        me: {
          id: sessionUuid('user-1'),
          email: 'test@clerum.io',
          name: 'Test User',
          picture: null,
          teamId: 'team-a',
          teamName: 'Team A',
          role: 'member',
        },
      }),
    }
    producer.suspendDesktopGfsUploadsForAuthBoundary = vi.fn(async () => {})
    await producer.passwordLogin('user-a@example.test', 'synthetic-password')

    const { handle } = installAppControllerClerum({
      desktopEnvironmentHandoffProducer: producer,
    })
    const app = renderAppController()
    unmount = app.unmount
    await waitFor(() => expect(app.result.current.booting).toBe(false))
    await waitFor(() => expect(app.result.current.initialExperienceLoading).toBe(false))
    await waitFor(() => expect(handle.onDesktopEnvironmentSetup).toHaveBeenCalledOnce())

    let handoff!: Promise<void>
    await act(async () => {
      handoff = handle.emitDesktopEnvironmentSetup({
        appName: 'Environment B',
        externalRestApiBaseUrl: native.restB,
      })
    })
    await waitFor(() =>
      expect(app.result.current.pendingDesktopEnvironmentSwitchConfirmation).toMatchObject({
        targetEnvironmentName: 'Environment B',
        targetExternalRestApiBaseUrl: native.restB,
      })
    )
    return { app, handle, handoff, native, targetOptionId: native.optionB.id }
  }

  function seedSamePrincipalWorkspace(app: ReturnType<typeof renderAppController>) {
    act(() => {
      app.result.current.handleSelectChatAgent('agent-x', {
        chatId: 'logout-preservation-chat',
        title: 'Same-principal conversation',
        selectLatest: false,
      })
      app.result.current.openFilesSection('gfs://main/0123456789abcdef0123456789abcdef')
    })
    const workspace = app.result.current.workspaceTabs
    const activeTab = activeWorkspaceTab(workspace)
    const chatTab = workspace.tabs.find(
      tab => tab.kind === 'chat' && tab.chat?.chatId === 'logout-preservation-chat'
    )
    if (activeTab?.kind !== 'files') throw new Error('expected the producer-created Files tab')
    if (chatTab?.kind !== 'chat') throw new Error('expected the producer-created chat tab')
    const draft = 'same-principal owned draft'
    expect(setComposerDraft('logout-preservation-chat', draft, 'agent-x', chatTab.id)).toBe(true)
    const accessCatalog = app.queryClient.getQueryData(desktopQueryKeys.accessCatalog)
    if (!accessCatalog) throw new Error('expected the authenticated catalog query to be cached')
    const gfsCacheKey = [...desktopQueryKeys.gfsRoot, 'logout-preservation']
    const gfsCacheValue = { principalId: 'user-1', marker: 'same-principal gfs data' }
    app.queryClient.setQueryData(gfsCacheKey, gfsCacheValue)
    return {
      workspace,
      activeTabId: activeTab.id,
      chatTabId: chatTab.id,
      draft,
      accessCatalog,
      gfsCacheKey,
      gfsCacheValue,
    }
  }

  function expectSamePrincipalWorkspace(
    app: ReturnType<typeof renderAppController>,
    preserved: ReturnType<typeof seedSamePrincipalWorkspace>
  ) {
    expect(app.result.current.me?.id).toBe(sessionUuid('user-1'))
    expect(app.result.current.workspaceTabs).toEqual(preserved.workspace)
    expect(activeWorkspaceTab(app.result.current.workspaceTabs)?.id).toBe(preserved.activeTabId)
    expect(app.result.current.navItem).toBe(DESKTOP_ROUTES.files)
    expect(app.result.current.selectedAgent).toBe('agent-x')
    expect(getComposerDraft('logout-preservation-chat', 'agent-x', preserved.chatTabId)).toBe(
      preserved.draft
    )
    expect(app.queryClient.getQueryData(desktopQueryKeys.accessCatalog)).toEqual(
      preserved.accessCatalog
    )
    expect(app.queryClient.getQueryData(preserved.gfsCacheKey)).toEqual(preserved.gfsCacheValue)
  }

  it('keeps the signed-in session and skips selection when the user cancels', async () => {
    const { app, handle, handoff } = await openSwitchConfirmation()

    await act(async () => app.result.current.handleCancelDesktopEnvironmentSwitchConfirmation())
    await act(async () => handoff)

    expect(handle.logout).not.toHaveBeenCalled()
    expect(handle.selectRuntimeConfigForHandoff).not.toHaveBeenCalled()
    expect(app.result.current.isAuthenticated).toBe(true)
    expect(app.result.current.pendingDesktopEnvironmentSwitchConfirmation).toBeNull()
    expect(app.result.current.toasts.map(toast => toast.text)).toContain(
      'Environment switch cancelled. Your current session remains active.'
    )
  })

  it('signs out with the linked environment, and leaves everything as it is to go with the window', async () => {
    const { app, handle, handoff, native } = await openSwitchConfirmation()
    const preserved = seedSamePrincipalWorkspace(app)
    let finishNativeLogout!: () => void
    native.service.tokenStore.clearSessionToken.mockImplementationOnce(
      () => new Promise(resolve => (finishNativeLogout = () => resolve({ tokenLeft: false })))
    )

    act(() => app.result.current.handleConfirmDesktopEnvironmentSwitchConfirmation())
    await waitFor(() => expect(native.service.tokenStore.clearSessionToken).toHaveBeenCalledOnce())
    expect(app.result.current.signingOut).toBe(true)
    await act(async () => {
      finishNativeLogout()
      await handoff
    })

    expect(handle.logout.mock.calls).toEqual([
      [expect.objectContaining({ appName: 'Environment B', externalRestApiBaseUrl: native.restB })],
    ])
    expect(handle.selectRuntimeConfigForHandoff).not.toHaveBeenCalled()
    expect(app.result.current.signingOut).toBe(true)
    expectSamePrincipalWorkspace(app, preserved)
  })

  it('goes on in the next window, which says first that the saved token stayed', async () => {
    const { app, handoff, native, targetOptionId } = await openSwitchConfirmation()
    const exits = new SessionExits({
      document: new MainWindowDocument(),
      onLeaving() {},
      retire() {},
    })
    Object.assign(native.service, { beginSessionExit: () => exits.begin() })
    native.service.tokenStore.clearSessionToken.mockRejectedValueOnce(
      new Error('secure storage unavailable')
    )
    await act(async () => app.result.current.handleConfirmDesktopEnvironmentSwitchConfirmation())
    await act(async () => handoff)
    app.unmount()
    uninstallMockClerum()

    const { clerum, handle } = installAppControllerClerum({
      desktopEnvironmentHandoffProducer:
        native.service as unknown as AppControllerDesktopEnvironmentHandoffProducer,
    })
    const { auth } = clerum as unknown as { auth: Record<string, unknown> }
    auth.getLastSessionExit = async () => exits.lastFor(null)
    const next = renderAppController()
    unmount = next.unmount
    await waitFor(() => expect(next.result.current.booting).toBe(false))
    expect(next.result.current.isAuthenticated).toBe(false)
    expect(next.result.current.email).toBe('test@clerum.io')

    await act(async () =>
      handle.emitDesktopEnvironmentSetup({
        appName: 'Environment B',
        externalRestApiBaseUrl: native.restB,
      })
    )
    expect(handle.selectRuntimeConfigForHandoff).toHaveBeenCalledOnce()
    expect(next.result.current.runtimeConfigState?.activeOptionId).toBe(targetOptionId)
    expect(next.result.current.toasts).toMatchObject([
      tokenNotice('Environment A'),
      { text: expect.stringMatching(/^Environment selected/) },
    ])
  })

  it('keeps the signed-in session and says so when main does not answer the logout', async () => {
    const { app, handle, handoff, native } = await openSwitchConfirmation()
    const preserved = seedSamePrincipalWorkspace(app)
    vi.spyOn(native.service, 'logout').mockRejectedValueOnce(new Error('reply was never sent'))

    await act(async () => app.result.current.handleConfirmDesktopEnvironmentSwitchConfirmation())
    await act(async () => handoff)

    expect(handle.logout).toHaveBeenCalledOnce()
    expect(handle.selectRuntimeConfigForHandoff).not.toHaveBeenCalled()
    expect(app.result.current.signingOut).toBe(false)
    expect(app.result.current.isAuthenticated).toBe(true)
    expectSamePrincipalWorkspace(app, preserved)
    expect(app.result.current.statusText).toContain(
      "Logout failed: Error invoking remote method 'auth:logout': Error: reply was never sent"
    )
  })
})
