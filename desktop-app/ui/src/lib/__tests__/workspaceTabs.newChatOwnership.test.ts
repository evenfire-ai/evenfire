import { describe, expect, it } from 'vitest'
import {
  activeWorkspaceTab,
  createEmptyWorkspaceTabsState,
  createWorkspaceTabsState,
  openAppTab,
  openChatTab,
  openFilesTab,
  prepareNewChatWorkspaceTab,
  publishFirstSendWorkspaceChat,
  reconcileWorkspaceChatTab,
  selectWorkspaceTab,
} from '../workspaceTabs'

describe('prepareNewChatWorkspaceTab', () => {
  it('keeps the exact blank birth attached to its promoted saved chat', () => {
    const state = createWorkspaceTabsState('blank', 'agent-a')
    const ownerId = state.tabs[0]!.draftOwnerId!

    const published = publishFirstSendWorkspaceChat(
      state,
      ownerId,
      'agent-a',
      'created-chat',
      'created-tab'
    )

    expect(published?.state.tabs).toEqual([
      expect.objectContaining({
        id: 'blank',
        draftOwnerId: ownerId,
        chat: { agentRef: 'agent-a', chatId: 'created-chat' },
      }),
    ])
  })

  it('transfers the first-send owner to an inactive saved tab and gives the blank a new birth', () => {
    const withApp = openAppTab(createWorkspaceTabsState('blank', 'agent-a'), {
      id: 'app',
      appRef: 'ns/app',
      title: 'App',
    })
    const ownerId = withApp.tabs.find(tab => tab.id === 'blank')!.draftOwnerId!

    const published = publishFirstSendWorkspaceChat(
      withApp,
      ownerId,
      'agent-a',
      'created-chat',
      'created-tab'
    )

    expect(published?.state.tabs.find(tab => tab.id === 'created-tab')).toMatchObject({
      draftOwnerId: ownerId,
      chat: { agentRef: 'agent-a', chatId: 'created-chat' },
    })
    const remainingBlank = published?.state.tabs.find(tab => tab.id === 'blank')
    expect(remainingBlank?.draftOwnerId).toEqual(expect.any(String))
    expect(remainingBlank?.draftOwnerId).not.toBe(ownerId)
  })

  it('preserves an occupied active blank when a different saved chat is projected', () => {
    const blank = createWorkspaceTabsState('blank', 'agent-a')
    const owner = blank.tabs[0]!.draftOwnerId
    const saved = { agentRef: 'agent-a', chatId: 'replacement' }
    const occupied = reconcileWorkspaceChatTab(blank, saved, 'saved-tab', id => id === owner)
    expect(occupied.tabs).toHaveLength(2)
    expect(occupied.tabs.find(tab => tab.id === 'blank')?.draftOwnerId).toBe(owner)
    expect(activeWorkspaceTab(occupied)?.chat?.chatId).toBe('replacement')

    const empty = reconcileWorkspaceChatTab(blank, saved, 'saved-tab', () => false)
    expect(empty.tabs).toHaveLength(1)
    expect(activeWorkspaceTab(empty)).toMatchObject({ id: 'blank', chat: saved })
  })

  it('gives every opened blank a birth and retargets the explicitly addressed drawer blank', () => {
    const app = openAppTab(createEmptyWorkspaceTabsState(), {
      id: 'app-tab',
      appRef: 'ns/alpha',
      title: 'Alpha',
    })
    const blankA = openChatTab(app, { id: 'blank-a', agentRef: 'agent-a', chatId: null })
    const withAppActive = selectWorkspaceTab(blankA, 'app-tab')
    const blankB = openChatTab(withAppActive, {
      id: 'blank-b',
      agentRef: 'agent-a',
      chatId: null,
    })
    const state = selectWorkspaceTab(blankB, 'app-tab')
    const blankBOwner = state.tabs.find(tab => tab.id === 'blank-b')?.draftOwnerId

    expect(blankBOwner).toEqual(expect.any(String))
    const prepared = prepareNewChatWorkspaceTab(state, 'unused-id', 'agent-b', true, 'blank-b')

    expect(prepared.tabId).toBe('blank-b')
    expect(prepared.draftOwnerId).toBe(blankBOwner)
    expect(prepared.state.activeTabId).toBe('app-tab')
    expect(prepared.state.tabs.find(tab => tab.id === 'blank-a')).toMatchObject({
      chat: { agentRef: 'agent-a', chatId: null },
    })
    expect(prepared.state.tabs.find(tab => tab.id === 'blank-b')).toMatchObject({
      chat: { agentRef: 'agent-b', chatId: null },
      draftOwnerId: blankBOwner,
    })
  })

  it('keeps an addressed blank binding during a temporary controller mismatch', () => {
    const state = createWorkspaceTabsState('addressed-blank', 'agent-a')
    const owner = state.tabs[0]!.draftOwnerId
    const reconciled = reconcileWorkspaceChatTab(
      state,
      { agentRef: 'agent-b', chatId: null },
      'unused',
      () => true
    )
    expect(reconciled).toBe(state)
    expect(reconciled.tabs[0]).toMatchObject({
      draftOwnerId: owner,
      chat: { agentRef: 'agent-a', chatId: null },
    })
  })

  it('publishes a missing owner for an already addressed same-agent blank', () => {
    const state = createWorkspaceTabsState('blank-without-owner', 'agent-a')
    const blankWithoutOwner = {
      ...state,
      tabs: state.tabs.map(({ draftOwnerId: _draftOwnerId, ...tab }) => tab),
    }

    const prepared = prepareNewChatWorkspaceTab(
      blankWithoutOwner,
      'unused-id',
      'agent-a',
      true,
      'blank-without-owner'
    )
    const published = prepared.state.tabs.find(tab => tab.id === 'blank-without-owner')

    expect(published?.draftOwnerId).toBe(prepared.draftOwnerId)
    expect(prepared.draftOwnerId).toEqual(expect.any(String))
    expect(prepared.state).not.toBe(blankWithoutOwner)
  })

  it('reuses the drawer blank-chat owner without changing the active Files tab', () => {
    const state = openFilesTab(createWorkspaceTabsState('seed-chat'), {
      id: 'files-root',
      path: null,
    })

    const prepared = prepareNewChatWorkspaceTab(state, 'unused-chat-id', 'agent-a', true)

    expect(prepared.tabId).toBe('seed-chat')
    expect(prepared.state.activeTabId).toBe('files-root')
    expect(activeWorkspaceTab(prepared.state)?.kind).toBe('files')
    expect(prepared.state.tabs.find(tab => tab.id === prepared.tabId)?.chat).toEqual({
      agentRef: 'agent-a',
      chatId: null,
    })
  })

  it('reuses an occupied unbound blank when accepting its first agent', () => {
    const state = openFilesTab(createWorkspaceTabsState('unbound'), { id: 'files', path: null })
    const owner = state.tabs.find(tab => tab.id === 'unbound')!.draftOwnerId
    const prepared = prepareNewChatWorkspaceTab(
      state,
      'unused',
      'agent-a',
      true,
      undefined,
      () => true
    )
    expect(prepared.tabId).toBe('unbound')
    expect(prepared.draftOwnerId).toBe(owner)
    expect(prepared.state.activeTabId).toBe('files')
    expect(prepared.state.tabs.find(tab => tab.id === 'unbound')?.chat?.agentRef).toBe('agent-a')
    const reconciled = reconcileWorkspaceChatTab(
      state,
      { agentRef: 'agent-a', chatId: null },
      'unused',
      () => true
    )
    expect(reconciled.activeTabId).toBe('unbound')
    expect(reconciled.tabs.find(tab => tab.id === 'unbound')?.draftOwnerId).toBe(owner)
    const fullPage = createWorkspaceTabsState('full-unbound')
    const fullOwner = fullPage.tabs[0]!.draftOwnerId
    const fullPrepared = prepareNewChatWorkspaceTab(
      fullPage,
      'unused',
      'agent-a',
      false,
      undefined,
      () => true
    )
    expect(fullPrepared.tabId).toBe('full-unbound')
    expect(fullPrepared.draftOwnerId).toBe(fullOwner)
  })

  it('reserves a blank drawer destination when none exists and preserves the active tab', () => {
    const state = openFilesTab(createEmptyWorkspaceTabsState(), {
      id: 'files-root',
      path: null,
    })

    const prepared = prepareNewChatWorkspaceTab(state, 'chat-owner', null, true)

    expect(prepared.tabId).toBe('chat-owner')
    expect(prepared.state.activeTabId).toBe('files-root')
    expect(prepared.state.tabs.find(tab => tab.id === prepared.tabId)).toMatchObject({
      kind: 'chat',
      chat: { agentRef: null, chatId: null },
    })
  })

  it('activates the exact destination in full-page mode', () => {
    const state = openFilesTab(createWorkspaceTabsState('seed-chat'), {
      id: 'files-root',
      path: null,
    })

    const prepared = prepareNewChatWorkspaceTab(state, 'chat-owner', 'agent-a')

    expect(prepared.state.activeTabId).toBe(prepared.tabId)
    expect(activeWorkspaceTab(prepared.state)?.id).toBe(prepared.tabId)
    expect(activeWorkspaceTab(prepared.state)?.chat?.agentRef).toBe('agent-a')
  })

  it('skips an implicitly targeted cross-agent occupied blank and appends when needed', () => {
    const app = openAppTab(createEmptyWorkspaceTabsState(), {
      id: 'app-tab',
      appRef: 'ns/alpha',
      title: 'Alpha',
    })
    const occupiedA = openChatTab(app, {
      id: 'blank-a',
      agentRef: 'agent-a',
      chatId: null,
    })
    const appAgain = selectWorkspaceTab(occupiedA, 'app-tab')
    const emptyB = openChatTab(appAgain, {
      id: 'blank-b',
      agentRef: 'agent-b',
      chatId: null,
    })
    const state = selectWorkspaceTab(emptyB, 'app-tab')
    const occupiedOwners = new Set([state.tabs.find(tab => tab.id === 'blank-a')?.draftOwnerId])
    const isOccupied = (ownerId: string | undefined) =>
      Boolean(ownerId && occupiedOwners.has(ownerId))

    const drawer = prepareNewChatWorkspaceTab(
      state,
      'unused-drawer-id',
      'agent-c',
      true,
      undefined,
      isOccupied
    )
    expect(drawer.tabId).toBe('blank-b')
    expect(drawer.state.activeTabId).toBe('app-tab')

    const activeBlank = openChatTab(createEmptyWorkspaceTabsState(), {
      id: 'occupied-active',
      agentRef: 'agent-a',
      chatId: null,
    })
    const fullPage = prepareNewChatWorkspaceTab(
      activeBlank,
      'fresh-chat',
      'agent-b',
      false,
      undefined,
      () => true
    )
    expect(fullPage.tabId).toBe('fresh-chat')
    expect(fullPage.state.tabs).toHaveLength(2)
    expect(fullPage.state.tabs.find(tab => tab.id === 'occupied-active')).toMatchObject({
      chat: { agentRef: 'agent-a', chatId: null },
    })

    const reconciled = reconcileWorkspaceChatTab(
      state,
      { agentRef: 'agent-c', chatId: null },
      'reconcile-new',
      ownerId => Boolean(ownerId && occupiedOwners.has(ownerId))
    )
    expect(reconciled.activeTabId).toBe('blank-b')
  })
})
