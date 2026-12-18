// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { ChatComposerStateProvider } from '@contexts/ChatComposerStateContext'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import fc from 'fast-check'
import type { Command } from 'fast-check'
import { useComposerDraft } from '@hooks/useComposerDraft'
import {
  getComposerDraftRevision,
  resetComposerDraftStore,
  syncComposerDraftOwners,
} from '@lib/composerDraftStore'
import {
  activeWorkspaceTab,
  createWorkspaceTabsState,
  newChatTab,
  openFilesTab,
} from '@lib/workspaceTabs'

function ComposerProbe({ workspaceTabId, agentRef }: { workspaceTabId: string; agentRef: string }) {
  const [draft, setDraft, ownerConflictTabId] = useComposerDraft(null, agentRef)
  return (
    <>
      <label>
        Draft for {workspaceTabId}
        <textarea
          aria-label={`Draft for ${workspaceTabId}`}
          onChange={event => setDraft(event.currentTarget.value)}
          value={draft}
        />
      </label>
      <output data-testid="draft-owner-conflict">{ownerConflictTabId ?? 'none'}</output>
    </>
  )
}

function composerTree(workspaceTabId: string, draftOwnerId: string, agentRef: string) {
  return (
    <ChatComposerStateProvider
      value={{
        activeChatId: null,
        workspaceChatTabId: workspaceTabId,
        composerDraftOwnerId: draftOwnerId,
        composerImageAttachments: [],
        composerFileAttachments: [],
        composerFileRefusals: [],
        composerReferenceAttachments: [],
        agentSending: false,
        agentError: null,
        failedAgentSend: null,
        activeMessageCount: 0,
        composerFocusRequestId: 0,
        requestComposerFocus: () => undefined,
      }}
    >
      <ComposerProbe workspaceTabId={workspaceTabId} agentRef={agentRef} />
    </ChatComposerStateProvider>
  )
}

function renderComposer(workspaceTabId: string, draftOwnerId: string, agentRef: string) {
  return render(composerTree(workspaceTabId, draftOwnerId, agentRef))
}

type DraftModel = { agentRef: 'agent-a' | 'agent-b'; text: string; revision: number }
type DraftReal = {
  ownerId: string
  tabId: string
  agentRef: DraftModel['agentRef']
  view: ReturnType<typeof renderComposer>
}

function expectDraftModelMatches(model: DraftModel, real: DraftReal): void {
  const input = screen.getByRole('textbox', { name: `Draft for ${real.tabId}` })
  expect((input as HTMLTextAreaElement).value).toBe(model.text)
  expect(getComposerDraftRevision(null, real.agentRef, real.ownerId)).toBe(model.revision)
}

class RetargetCommand implements Command<DraftModel, DraftReal> {
  constructor(private readonly target: DraftModel['agentRef']) {}

  check(): boolean {
    return true
  }

  run(model: DraftModel, real: DraftReal): void {
    model.agentRef = this.target
    real.agentRef = this.target
    syncComposerDraftOwners([real.ownerId], [], new Map([[real.ownerId, this.target]]))
    real.view.rerender(composerTree(real.tabId, real.ownerId, this.target))
    expectDraftModelMatches(model, real)
  }

  toString(): string {
    return `retarget(${this.target})`
  }
}

class EditCommand implements Command<DraftModel, DraftReal> {
  constructor(private readonly value: string) {}

  check(): boolean {
    return true
  }

  run(model: DraftModel, real: DraftReal): void {
    if (model.text !== this.value) model.revision += 1
    model.text = this.value
    fireEvent.change(screen.getByRole('textbox', { name: `Draft for ${real.tabId}` }), {
      target: { value: this.value },
    })
    expectDraftModelMatches(model, real)
  }

  toString(): string {
    return `edit(${JSON.stringify(this.value)})`
  }
}

class ObserveCommand implements Command<DraftModel, DraftReal> {
  check(): boolean {
    return true
  }

  run(model: DraftModel, real: DraftReal): void {
    expectDraftModelMatches(model, real)
  }

  toString(): string {
    return 'observe-visible-text-and-revision'
  }
}

const draftCommands: fc.Arbitrary<Command<DraftModel, DraftReal>> = fc.oneof(
  fc.constantFrom('agent-a', 'agent-b').map(agent => new RetargetCommand(agent)),
  fc.string({ maxLength: 24 }).map(value => new EditCommand(value)),
  fc.constant(new ObserveCommand())
)

describe('owner-directed same-agent New Chat draft ownership oracle', () => {
  afterEach(() => {
    cleanup()
    resetComposerDraftStore()
  })

  it('creates two same-agent New Chat tabs and preserves independently typed drafts on switch', () => {
    let workspace = newChatTab(createWorkspaceTabsState('chat-a'), 'chat-a', 'agent-same')
    workspace = openFilesTab(workspace, { id: 'files-between' })
    workspace = newChatTab(workspace, 'chat-b', 'agent-same')

    const tabA = workspace.tabs.find(tab => tab.id === 'chat-a')
    const tabB = activeWorkspaceTab(workspace)
    expect(tabA?.kind).toBe('chat')
    expect(tabB?.kind).toBe('chat')
    if (tabA?.kind !== 'chat' || tabB?.kind !== 'chat') {
      throw new Error('workspace producer did not create two chat tabs')
    }
    const ownerA = tabA.draftOwnerId!
    const ownerB = tabB.draftOwnerId!
    syncComposerDraftOwners(
      [ownerA, ownerB],
      [],
      new Map([
        [ownerA, 'agent-same'],
        [ownerB, 'agent-same'],
      ])
    )
    expect(tabA.chat).toEqual({ agentRef: 'agent-same', chatId: null })
    expect(tabB.chat).toEqual({ agentRef: 'agent-same', chatId: null })

    const first = renderComposer(tabA.id, ownerA, 'agent-same')
    fireEvent.change(screen.getByRole('textbox', { name: 'Draft for chat-a' }), {
      target: { value: 'draft owned by A' },
    })
    expect(
      (screen.getByRole('textbox', { name: 'Draft for chat-a' }) as HTMLTextAreaElement).value
    ).toBe('draft owned by A')
    first.unmount()

    const second = renderComposer(tabB.id, ownerB, 'agent-same')
    const draftB = screen.getByRole('textbox', { name: 'Draft for chat-b' })
    expect((draftB as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(draftB, { target: { value: 'draft owned by B' } })
    expect((draftB as HTMLTextAreaElement).value).toBe('draft owned by B')
    second.unmount()

    const restoredB = renderComposer(tabB.id, ownerB, 'agent-same')
    expect(
      (screen.getByRole('textbox', { name: 'Draft for chat-b' }) as HTMLTextAreaElement).value
    ).toBe('draft owned by B')
    restoredB.unmount()

    renderComposer(tabA.id, ownerA, 'agent-same')
    expect(
      (screen.getByRole('textbox', { name: 'Draft for chat-a' }) as HTMLTextAreaElement).value
    ).toBe('draft owned by A')
  })

  it('keeps one blank birth cell and its revision across A to B to A retargeting', () => {
    const workspace = createWorkspaceTabsState('chat-a', 'agent-a')
    const tab = workspace.tabs[0]!
    const ownerId = tab.draftOwnerId!
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    const mounted = renderComposer(tab.id, ownerId, 'agent-a')
    const input = screen.getByRole('textbox', { name: `Draft for ${tab.id}` })
    const exactEditorText = '  text with an @mention  '
    fireEvent.change(input, { target: { value: exactEditorText } })
    const firstRevision = getComposerDraftRevision(null, 'agent-a', ownerId)
    expect((input as HTMLTextAreaElement).value).toBe(exactEditorText)

    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-b']]))
    mounted.rerender(
      <ChatComposerStateProvider
        value={{
          activeChatId: null,
          workspaceChatTabId: tab.id,
          composerDraftOwnerId: ownerId,
          composerImageAttachments: [],
          composerFileAttachments: [],
          composerFileRefusals: [],
          composerReferenceAttachments: [],
          agentSending: false,
          agentError: null,
          failedAgentSend: null,
          activeMessageCount: 0,
          composerFocusRequestId: 0,
          requestComposerFocus: () => undefined,
        }}
      >
        <ComposerProbe workspaceTabId={tab.id} agentRef="agent-b" />
      </ChatComposerStateProvider>
    )
    expect(
      (screen.getByRole('textbox', { name: `Draft for ${tab.id}` }) as HTMLTextAreaElement).value
    ).toBe(exactEditorText)
    expect(getComposerDraftRevision(null, 'agent-b', ownerId)).toBe(firstRevision)

    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    mounted.rerender(
      <ChatComposerStateProvider
        value={{
          activeChatId: null,
          workspaceChatTabId: tab.id,
          composerDraftOwnerId: ownerId,
          composerImageAttachments: [],
          composerFileAttachments: [],
          composerFileRefusals: [],
          composerReferenceAttachments: [],
          agentSending: false,
          agentError: null,
          failedAgentSend: null,
          activeMessageCount: 0,
          composerFocusRequestId: 0,
          requestComposerFocus: () => undefined,
        }}
      >
        <ComposerProbe workspaceTabId={tab.id} agentRef="agent-a" />
      </ChatComposerStateProvider>
    )
    expect(
      (screen.getByRole('textbox', { name: `Draft for ${tab.id}` }) as HTMLTextAreaElement).value
    ).toBe(exactEditorText)
    expect(getComposerDraftRevision(null, 'agent-a', ownerId)).toBe(firstRevision)
  })

  it('matches generated edit and retarget schedules against an independent mounted-hook model', () => {
    fc.assert(
      fc.property(fc.commands([draftCommands], { maxCommands: 30 }), commands => {
        resetComposerDraftStore()
        const workspace = createWorkspaceTabsState('chat-a', 'agent-a')
        const tab = workspace.tabs[0]!
        const ownerId = tab.draftOwnerId!
        syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
        const real: DraftReal = {
          ownerId,
          tabId: tab.id,
          agentRef: 'agent-a',
          view: renderComposer(tab.id, ownerId, 'agent-a'),
        }
        const model: DraftModel = { agentRef: 'agent-a', text: '', revision: 0 }
        try {
          fc.modelRun(() => ({ model, real }), commands)
        } finally {
          real.view.unmount()
        }
      }),
      { numRuns: 50 }
    )
  })

  it('retains typed text when generated scheduled edits interleave with an agent retarget', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler({ act: async callback => await act(callback) }),
        async scheduler => {
          resetComposerDraftStore()
          const workspace = createWorkspaceTabsState('chat-scheduled', 'agent-a')
          const tab = workspace.tabs[0]!
          const ownerId = tab.draftOwnerId!
          syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
          const real: DraftReal = {
            ownerId,
            tabId: tab.id,
            agentRef: 'agent-a',
            view: renderComposer(tab.id, ownerId, 'agent-a'),
          }
          const edit = scheduler
            .schedule(Promise.resolve('scheduled text with an @mention'), 'edit')
            .then(value =>
              act(() => {
                fireEvent.change(screen.getByRole('textbox', { name: `Draft for ${tab.id}` }), {
                  target: { value },
                })
              })
            )
          const retarget = scheduler
            .schedule(Promise.resolve('agent-b' as const), 'retarget')
            .then(agentRef =>
              act(() => {
                real.agentRef = agentRef
                syncComposerDraftOwners([ownerId], [], new Map([[ownerId, agentRef]]))
                real.view.rerender(composerTree(tab.id, ownerId, agentRef))
              })
            )
          try {
            await scheduler.waitAll()
            await Promise.all([edit, retarget])
            expect(
              (screen.getByRole('textbox', { name: `Draft for ${tab.id}` }) as HTMLTextAreaElement)
                .value
            ).toBe('scheduled text with an @mention')
            expect(getComposerDraftRevision(null, 'agent-b', ownerId)).toBe(1)
            expect(scheduler.report()).toHaveLength(2)
            expect(scheduler.report().every(entry => entry.status === 'resolved')).toBe(true)
          } finally {
            real.view.unmount()
          }
        }
      ),
      { numRuns: 30 }
    )
  })
})
