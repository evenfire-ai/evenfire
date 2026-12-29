// @vitest-environment jsdom
import { useState } from 'react'
import { useLayoutEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  clearAllComposerDrafts,
  discardComposerDraft,
  getComposerDraft,
  getComposerDraftRevision,
  moveComposerDraftOwnerToSaved,
  resetComposerDraftStore,
  setComposerDraft,
  setResourceComposerPrefill,
  syncComposerDraftOwners,
} from '@lib/composerDraftStore'
import { prefillNewConversationWithGfsResource } from '@lib/gfsConversationPrefill'
import {
  activeWorkspaceTab,
  createWorkspaceTabsState,
  newChatTab,
  openFilesTab,
} from '@lib/workspaceTabs'
import type { WorkspaceTab } from '@lib/workspaceTabs.types'
import { resolveResource, resolvedDirectory } from '@/gfs/__fixtures__/gfsProducerFixtures'
import { useComposerDraft } from '../useComposerDraft'

const draftSurfaceHarness: {
  setDraft: ((value: string) => { accepted: boolean }) | null
} = { setDraft: null }

afterEach(() => {
  cleanup()
  resetComposerDraftStore()
  draftSurfaceHarness.setDraft = null
  vi.restoreAllMocks()
})

function DraftSurface({
  tabId,
  ownerId,
  agentRef,
  chatId = null,
  requiresWorkspaceOwner = false,
}: {
  tabId: string | null
  ownerId?: string
  agentRef: string
  chatId?: string | null
  requiresWorkspaceOwner?: boolean
}) {
  const [draft, setDraft, ownerConflictTabId] = useComposerDraft(
    chatId,
    agentRef,
    ownerId ?? tabId,
    requiresWorkspaceOwner
  )
  draftSurfaceHarness.setDraft = setDraft
  return (
    <label>
      {tabId ?? 'legacy'}
      <textarea
        aria-label={`${tabId ?? 'legacy'} composer`}
        data-chat-tab-id={tabId ?? ''}
        disabled={
          Boolean(ownerConflictTabId) || (requiresWorkspaceOwner && !chatId && !(ownerId ?? tabId))
        }
        onChange={event => setDraft(event.currentTarget.value)}
        value={draft}
      />
      {ownerConflictTabId ? <span role="alert">Another workspace tab owns this draft.</span> : null}
    </label>
  )
}

function SelectedChatHarness() {
  const [selectedTabId, setSelectedTabId] = useState('chat-b')
  const tabs = [
    { id: 'chat-a', label: 'Chat A', agentRef: 'agent-a' },
    { id: 'chat-b', label: 'Chat B', agentRef: 'agent-b' },
  ]
  const selectedTab = tabs.find(tab => tab.id === selectedTabId)!
  return (
    <section>
      <nav aria-label="Workspace chats">
        {tabs.map(tab => (
          <button
            aria-pressed={selectedTabId === tab.id}
            key={tab.id}
            onClick={() => setSelectedTabId(tab.id)}
            type="button"
          >
            {tab.label}
          </button>
        ))}
      </nav>
      <DraftSurface tabId={selectedTab.id} agentRef={selectedTab.agentRef} />
    </section>
  )
}

function ReusedBlankTabHarness() {
  const [workspace, setWorkspace] = useState(() =>
    newChatTab(createWorkspaceTabsState('reused-blank'), 'reused-blank', 'agent-a')
  )
  const activeTab = activeWorkspaceTab(workspace)
  if (activeTab?.kind !== 'chat') throw new Error('the blank workspace tab was not active')
  useLayoutEffect(() => {
    if (!activeTab.draftOwnerId) return
    syncComposerDraftOwners(
      [activeTab.draftOwnerId],
      [],
      new Map([[activeTab.draftOwnerId, activeTab.chat?.agentRef ?? null]])
    )
  }, [activeTab.chat?.agentRef, activeTab.draftOwnerId])

  return (
    <section>
      <button
        onClick={() => setWorkspace(current => newChatTab(current, 'unused-b', 'agent-b'))}
        type="button"
      >
        Agent B
      </button>
      <button
        onClick={() => setWorkspace(current => newChatTab(current, 'unused-a', 'agent-a'))}
        type="button"
      >
        Agent A
      </button>
      <output data-testid="reused-tab-id">{activeTab.id}</output>
      <DraftSurface
        tabId={activeTab.id}
        ownerId={activeTab.draftOwnerId}
        agentRef={activeTab.chat?.agentRef ?? ''}
      />
    </section>
  )
}

function SeparateSameAgentTabsHarness() {
  const [workspace, setWorkspace] = useState(() => {
    let state = newChatTab(createWorkspaceTabsState('agent-a-tab'), 'agent-a-tab', 'agent-same')
    state = openFilesTab(state, { id: 'files-between-agent-tabs' })
    state = newChatTab(state, 'agent-b-tab', 'agent-same')
    return { ...state, activeTabId: 'agent-a-tab' }
  })
  const activeTab = activeWorkspaceTab(workspace)
  if (activeTab?.kind !== 'chat') throw new Error('the same-agent workspace tab was not active')
  const firstTabId = workspace.tabs.find(tab => tab.id === 'agent-a-tab')?.id

  return (
    <section>
      <button
        onClick={() => {
          if (firstTabId) setWorkspace(current => ({ ...current, activeTabId: firstTabId }))
        }}
        type="button"
      >
        First tab
      </button>
      <button
        onClick={() => setWorkspace(current => ({ ...current, activeTabId: 'agent-b-tab' }))}
        type="button"
      >
        Second tab
      </button>
      <DraftSurface tabId={activeTab.id} agentRef={activeTab.chat?.agentRef ?? ''} />
    </section>
  )
}

describe('tab-owned GFS composer prefill', () => {
  it('rejects a saved editor callback from an earlier scope and keeps the current editor usable', () => {
    render(<DraftSurface tabId="saved-tab" agentRef="agent-a" chatId="saved-a" />)
    const oldWriter = draftSurfaceHarness.setDraft!
    act(() => expect(oldWriter('before reset').accepted).toBe(true))
    act(() => clearAllComposerDrafts())
    const currentWriter = draftSurfaceHarness.setDraft!
    expect(currentWriter).not.toBe(oldWriter)
    let staleAccepted = true
    act(() => {
      staleAccepted = oldWriter('late prior-scope input').accepted
    })
    expect(getComposerDraft('saved-a', 'agent-a')).toBe('')
    expect(staleAccepted).toBe(false)
    act(() => expect(currentWriter('current scope input').accepted).toBe(true))
    expect(getComposerDraft('saved-a', 'agent-a')).toBe('current scope input')
  })

  it('keeps one blank birth draft when New Chat retargets the same workspace tab', () => {
    render(<ReusedBlankTabHarness />)
    const originalTabId = screen.getByTestId('reused-tab-id').textContent
    const composer = () =>
      screen.getByRole('textbox', { name: 'reused-blank composer' }) as HTMLTextAreaElement

    fireEvent.change(composer(), { target: { value: 'draft for agent A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Agent B' }))
    expect(screen.getByTestId('reused-tab-id').textContent).toBe(originalTabId)
    expect(composer().value).toBe('draft for agent A')
    fireEvent.change(composer(), { target: { value: 'draft for agent B' } })

    fireEvent.click(screen.getByRole('button', { name: 'Agent A' }))
    expect(composer().value).toBe('draft for agent B')
    fireEvent.click(screen.getByRole('button', { name: 'Agent B' }))
    expect(composer().value).toBe('draft for agent B')
  })

  it('does not display a rejected write from a retired blank owner', () => {
    const ownerId = 'retired-owner'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    const { rerender } = render(
      <DraftSurface tabId="chat-a" ownerId={ownerId} agentRef="agent-a" />
    )
    const retiredWriter = draftSurfaceHarness.setDraft
    expect(retiredWriter).not.toBeNull()
    fireEvent.change(screen.getByRole('textbox', { name: 'chat-a composer' }), {
      target: { value: 'private text before retirement' },
    })
    expect(
      (screen.getByRole('textbox', { name: 'chat-a composer' }) as HTMLTextAreaElement).value
    ).toBe('private text before retirement')

    act(() => syncComposerDraftOwners([], []))
    rerender(<DraftSurface tabId="chat-a" ownerId="restored-owner" agentRef="agent-a" />)
    let result: { accepted: boolean; reason?: string } | undefined
    act(() => {
      result = retiredWriter?.('rejected stale text')
    })

    expect(result).toEqual({ accepted: false, reason: 'stale-owner', ownerTabId: null })
    expect(
      (screen.getByRole('textbox', { name: 'chat-a composer' }) as HTMLTextAreaElement).value
    ).toBe('')
    expect(getComposerDraft(null, 'agent-a', 'restored-owner')).toBe('')
  })

  it('rejects a stale saved editor after its moved chat is discarded', () => {
    const ownerId = 'moved-and-discarded-owner'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    const { rerender } = render(
      <DraftSurface tabId="source-tab" ownerId={ownerId} agentRef="agent-a" />
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'source-tab composer' }), {
      target: { value: 'original input' },
    })
    const revision = getComposerDraftRevision(null, 'agent-a', ownerId)
    act(() => {
      expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'saved-a', revision)).toBe(true)
    })
    rerender(
      <DraftSurface tabId="source-tab" ownerId={ownerId} agentRef="agent-a" chatId="saved-a" />
    )
    const staleSavedWriter = draftSurfaceHarness.setDraft
    expect(staleSavedWriter).not.toBeNull()
    expect(
      (screen.getByRole('textbox', { name: 'source-tab composer' }) as HTMLTextAreaElement).value
    ).toBe('original input')
    act(() => discardComposerDraft('agent-a', 'saved-a'))
    rerender(<DraftSurface tabId="other-tab" agentRef="agent-a" chatId="saved-b" />)
    let result: { accepted: boolean; reason?: string } | undefined
    act(() => {
      result = staleSavedWriter?.('late discarded input')
    })
    expect(getComposerDraft('saved-a', 'agent-a')).toBe('')
    expect(result).toEqual({ accepted: false, reason: 'stale-owner', ownerTabId: null })
    fireEvent.change(screen.getByRole('textbox', { name: 'other-tab composer' }), {
      target: { value: 'valid unrelated edit' },
    })
    expect(getComposerDraft('saved-b', 'agent-a')).toBe('valid unrelated edit')
  })

  it('keeps an unplaced feature blank inert without reading or writing the tabless draft', () => {
    setComposerDraft(null, 'legacy draft must stay private', 'agent-a')
    const { rerender } = render(
      <DraftSurface tabId={null} agentRef="agent-a" requiresWorkspaceOwner />
    )
    const composer = screen.getByRole('textbox', { name: 'legacy composer' }) as HTMLTextAreaElement
    const staleWriter = draftSurfaceHarness.setDraft
    expect(composer.value).toBe('')
    expect(composer.disabled).toBe(true)
    expect(staleWriter).not.toBeNull()

    let result: { accepted: boolean; reason?: string } | undefined
    act(() => {
      result = staleWriter?.('rejected ownerless text')
    })
    expect(result).toEqual({ accepted: false, reason: 'stale-owner', ownerTabId: null })
    expect(getComposerDraft(null, 'agent-a')).toBe('legacy draft must stay private')

    rerender(
      <DraftSurface
        tabId="placed-owner"
        ownerId="placed-owner"
        agentRef="agent-a"
        requiresWorkspaceOwner
      />
    )
    const placedComposer = screen.getByRole('textbox', { name: 'placed-owner composer' })
    expect((placedComposer as HTMLTextAreaElement).disabled).toBe(false)
    act(() => draftSurfaceHarness.setDraft?.('valid placed text'))
    expect(getComposerDraft(null, 'agent-a', 'placed-owner')).toBe('valid placed text')
    expect(getComposerDraft(null, 'agent-a')).toBe('legacy draft must stay private')
  })

  it('keeps separate same-agent blank tabs on their own drafts', () => {
    render(<SeparateSameAgentTabsHarness />)
    const composer = (tabId: string) =>
      screen.getByRole('textbox', { name: `${tabId} composer` }) as HTMLTextAreaElement

    fireEvent.change(composer('agent-a-tab'), { target: { value: 'draft for first tab' } })
    fireEvent.click(screen.getByRole('button', { name: 'Second tab' }))
    expect(composer('agent-b-tab').value).toBe('')
    fireEvent.change(composer('agent-b-tab'), { target: { value: 'draft for second tab' } })

    fireEvent.click(screen.getByRole('button', { name: 'First tab' }))
    expect(composer('agent-a-tab').value).toBe('draft for first tab')
    fireEvent.click(screen.getByRole('button', { name: 'Second tab' }))
    expect(composer('agent-b-tab').value).toBe('draft for second tab')
  })

  it('keeps a legacy draft independent when a same-key tab prefill arrives unchanged', () => {
    const uri = `gfs://main/${'f'.repeat(32)}`
    setComposerDraft(null, uri, 'agent-a')
    render(<DraftSurface tabId={null} agentRef="agent-a" />)

    const textarea = screen.getByRole('textbox', { name: 'legacy composer' }) as HTMLTextAreaElement
    expect(textarea.value).toBe(uri)
    expect(textarea.disabled).toBe(false)

    act(() => {
      expect(setResourceComposerPrefill('owner-tab', uri, 'agent-a')).toBe(true)
    })

    expect(textarea.disabled).toBe(false)
    expect(getComposerDraft(null, 'agent-a')).toBe(uri)
    expect(getComposerDraft(null, 'agent-a', 'owner-tab')).toBe(uri)

    fireEvent.change(textarea, { target: { value: 'legacy edit' } })
    expect(textarea.value).toBe('legacy edit')
    expect(getComposerDraft(null, 'agent-a', 'owner-tab')).toBe(uri)
  })

  it('keeps a sibling tab editable while another tab owns a resource prefill', () => {
    render(<DraftSurface tabId="other-tab" agentRef="agent-a" />)
    const uri = `gfs://main/${'e'.repeat(32)}`
    let accepted: { accepted: boolean } | undefined

    act(() => {
      expect(setResourceComposerPrefill('owner-tab', uri, 'agent-a')).toBe(true)
      accepted = draftSurfaceHarness.setDraft?.('typed during owner change')
    })

    expect(accepted?.accepted).toBe(true)
    expect(
      (screen.getByRole('textbox', { name: 'other-tab composer' }) as HTMLTextAreaElement).value
    ).toBe('typed during owner change')
    expect(
      (screen.getByRole('textbox', { name: 'other-tab composer' }) as HTMLTextAreaElement).disabled
    ).toBe(false)
    expect(getComposerDraft(null, 'agent-a', 'owner-tab')).toBe(uri)
    expect(getComposerDraft(null, 'agent-a', 'other-tab')).toBe('typed during owner change')
  })

  it('does not let another selected chat claim a pending Files resource prefill', async () => {
    const resource = await resolveResource(
      resolvedDirectory('0123456789abcdef0123456789abcdef', 'Shared folder')
    )
    const sourceTab = openFilesTab(createWorkspaceTabsState('seed-chat'), {
      id: 'files-source',
      path: resource.gfsUri,
    }).tabs.find(tab => tab.id === 'files-source') as WorkspaceTab

    expect(prefillNewConversationWithGfsResource(sourceTab, null, 'chat-a')).toBe(true)
    render(<SelectedChatHarness />)

    const chatB = screen.getByRole('button', { name: 'Chat B' })
    expect(chatB.getAttribute('aria-pressed')).toBe('true')
    expect(
      (screen.getByRole('textbox', { name: 'chat-b composer' }) as HTMLTextAreaElement).value
    ).toBe('')

    fireEvent.click(screen.getByRole('button', { name: 'Chat A' }))
    expect(screen.getByRole('button', { name: 'Chat A' }).getAttribute('aria-pressed')).toBe('true')
    await waitFor(() =>
      expect(
        (screen.getByRole('textbox', { name: 'chat-a composer' }) as HTMLTextAreaElement).value
      ).toBe(resource.gfsUri)
    )

    fireEvent.click(screen.getByRole('button', { name: 'Chat B' }))
    expect(screen.getByRole('button', { name: 'Chat B' }).getAttribute('aria-pressed')).toBe('true')
    expect(
      (screen.getByRole('textbox', { name: 'chat-b composer' }) as HTMLTextAreaElement).value
    ).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Chat A' }))
    expect(
      (screen.getByRole('textbox', { name: 'chat-a composer' }) as HTMLTextAreaElement).value
    ).toBe(resource.gfsUri)
  })

  it('notifies the exact destination composer when its resource prefill arrives later', async () => {
    const resource = await resolveResource(
      resolvedDirectory('abcdefabcdefabcdefabcdefabcdefab', 'Later folder')
    )
    const sourceTab = openFilesTab(createWorkspaceTabsState('seed-chat'), {
      id: 'files-source',
      path: resource.gfsUri,
    }).tabs.find(tab => tab.id === 'files-source') as WorkspaceTab
    const { rerender } = render(<DraftSurface tabId="chat-a" agentRef="agent-a" />)

    expect(prefillNewConversationWithGfsResource(sourceTab, 'agent-a', 'chat-a')).toBe(true)
    rerender(<DraftSurface tabId="chat-a" agentRef="agent-a" />)
    await waitFor(() =>
      expect(
        (screen.getByRole('textbox', { name: 'chat-a composer' }) as HTMLTextAreaElement).value
      ).toBe(resource.gfsUri)
    )
  })

  it('claims a pending resource prefill for the new birth when a tab id is reused', async () => {
    const resource = await resolveResource(
      resolvedDirectory('1234567890abcdef1234567890abcdef', 'Reused birth folder')
    )
    const sourceTab = openFilesTab(createWorkspaceTabsState('seed-chat'), {
      id: 'files-source',
      path: resource.gfsUri,
    }).tabs.find(tab => tab.id === 'files-source') as WorkspaceTab
    expect(prefillNewConversationWithGfsResource(sourceTab, null, 'birth-b')).toBe(true)
    const pendingRevision = getComposerDraftRevision(null, 'agent-a', 'birth-b')

    const { rerender } = render(
      <DraftSurface tabId="reused-tab-id" ownerId="birth-a" agentRef="agent-a" />
    )
    expect(
      (screen.getByRole('textbox', { name: 'reused-tab-id composer' }) as HTMLTextAreaElement).value
    ).toBe('')

    rerender(<DraftSurface tabId="reused-tab-id" ownerId="birth-b" agentRef="agent-a" />)
    await waitFor(() =>
      expect(
        (screen.getByRole('textbox', { name: 'reused-tab-id composer' }) as HTMLTextAreaElement)
          .value
      ).toBe(resource.gfsUri)
    )
    expect(getComposerDraft(null, 'agent-a', 'birth-a')).toBe('')
    expect(getComposerDraft(null, 'agent-a', 'birth-b')).toBe(resource.gfsUri)
    expect(getComposerDraftRevision(null, 'agent-a', 'birth-b')).toBeGreaterThan(pendingRevision)
  })

  it('cancels a pending prefill when its owner tab navigates to a persisted chat', async () => {
    const resource = await resolveResource(
      resolvedDirectory('fedcba9876543210fedcba9876543210', 'Superseded folder')
    )
    const sourceTab = openFilesTab(createWorkspaceTabsState('seed-chat'), {
      id: 'files-source',
      path: resource.gfsUri,
    }).tabs.find(tab => tab.id === 'files-source') as WorkspaceTab
    expect(prefillNewConversationWithGfsResource(sourceTab, null, 'chat-a')).toBe(true)

    const { rerender } = render(<DraftSurface tabId="chat-a" agentRef="" />)
    expect(
      (screen.getByRole('textbox', { name: 'chat-a composer' }) as HTMLTextAreaElement).value
    ).toBe(resource.gfsUri)

    rerender(<DraftSurface tabId="chat-a" agentRef="agent-a" chatId="persisted-chat" />)
    rerender(<DraftSurface tabId="chat-a" agentRef="agent-a" />)
    expect(
      (screen.getByRole('textbox', { name: 'chat-a composer' }) as HTMLTextAreaElement).value
    ).toBe('')
  })
})
