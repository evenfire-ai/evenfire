// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import fc from 'fast-check'
import { DESKTOP_ROUTES } from '../../../constants/navigation'
import {
  getComposerDraft,
  getComposerDraftRevision,
  isComposerDraftOwnerRetired,
  moveComposerDraftOwnerToSaved,
  resetComposerDraftStore,
  setComposerAttachmentOwnerOccupied,
  setComposerDraft,
} from '../../../lib/composerDraftStore'
import { resolveGfsPreview } from '../../../lib/gfsPreview'
import {
  activeWorkspaceTab,
  closeWorkspaceTab,
  createEmptyWorkspaceTabsState,
  createWorkspaceTabsState,
  openAppTab,
  openChatTab,
  openFilesTab,
  openPreviewTab,
  openSettingsTab,
  selectWorkspaceTab,
  selectWorkspaceTabAt,
} from '../../../lib/workspaceTabs'
import type { SettingsSection, WorkspaceTabsState } from '../../../lib/workspaceTabs.types'
import { useNavigationController } from '../useNavigationController'

// App activates app tabs only through its activation seam, which commits the
// tab and its launch together. The navigation controller writes the same store
// from sidebar navigation and chat selection, outside that seam, so none of its
// writers may ever move the active tab onto an app tab — whatever the store
// holds when they run.

type Seed =
  | { op: 'app'; appRef: string }
  | { op: 'chat'; agentRef: string; chatId: string | null }
  | { op: 'files'; path: string | null }
  | { op: 'settings'; section: SettingsSection }
  | { op: 'preview'; name: string }
  | { op: 'select'; index: number }
  | { op: 'close'; index: number }

type NavOp =
  | { op: 'nav'; route: (typeof DESKTOP_ROUTES)[keyof typeof DESKTOP_ROUTES] }
  | { op: 'activateChat'; agentRef: string | null; chatId: string | null }
  | { op: 'files'; path: string | null }
  | { op: 'preview'; name: string }

const agentRef = fc.constantFrom('agent-a', 'agent-b')
const chatId = fc.option(fc.constantFrom('chat-1', 'chat-2'), { nil: null })
const filesPath = fc.option(fc.constantFrom('gfs://main/a', 'gfs://main/b'), { nil: null })
const previewName = fc.constantFrom('README.md', 'notes.md')

const appSeed = fc.record({
  op: fc.constant('app' as const),
  appRef: fc.constantFrom('ns/alpha', 'ns/beta'),
})
const selectSeed = fc.record({ op: fc.constant('select' as const), index: fc.nat({ max: 8 }) })

// Chat seeds are rare on purpose: a chat ever made active becomes the chat the
// controller resumes, which hides any fallback that could pick another tab.
const seedArb: fc.Arbitrary<Seed> = fc.oneof(
  { weight: 3, arbitrary: appSeed },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('chat' as const), agentRef, chatId }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('files' as const), path: filesPath }) },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('settings' as const),
      section: fc.constantFrom<SettingsSection>('connectors', 'agents', 'plugins', 'settings'),
    }),
  },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('preview' as const), name: previewName }) },
  { weight: 2, arbitrary: selectSeed },
  {
    weight: 1,
    arbitrary: fc.record({ op: fc.constant('close' as const), index: fc.nat({ max: 8 }) }),
  }
)

// The dangerous shape: an app tab last in the strip but not active, reached by
// re-selecting an earlier tab after it was opened.
const seedsArb: fc.Arbitrary<Seed[]> = fc.oneof(
  { weight: 1, arbitrary: fc.array(seedArb, { maxLength: 8 }) },
  {
    weight: 2,
    arbitrary: fc
      .tuple(fc.array(seedArb, { maxLength: 6 }), appSeed, selectSeed)
      .map(([prefix, app, select]) => [...prefix, app, select]),
  }
)

const navOpArb: fc.Arbitrary<NavOp> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ op: 'nav' as const, route: DESKTOP_ROUTES.chat }) },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('nav' as const),
      route: fc.constantFrom(...Object.values(DESKTOP_ROUTES)),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('activateChat' as const),
      agentRef: fc.option(agentRef, { nil: null }),
      chatId,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ op: fc.constant('files' as const), path: filesPath }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ op: fc.constant('preview' as const), name: previewName }),
  }
)

function preview(name: string) {
  return resolveGfsPreview({ gfsUri: `gfs://main/${name}`, name, bytes: 10 })!
}

// Seeds use their own id prefix so they never collide with the controller's
// `ws-tab-N` sequence. Starting empty (or closing the boot chat) matters: while
// the boot chat survives it is always the chat the controller resumes.
function buildSeed(fromEmpty: boolean, seeds: Seed[]): WorkspaceTabsState {
  return seeds.reduce<WorkspaceTabsState>(
    (state, seed, index) => {
      const id = `seed-${index}`
      switch (seed.op) {
        case 'app':
          return openAppTab(state, { id, appRef: seed.appRef, title: seed.appRef })
        case 'chat':
          return openChatTab(state, { id, agentRef: seed.agentRef, chatId: seed.chatId })
        case 'files':
          return openFilesTab(state, { id, path: seed.path })
        case 'settings':
          return openSettingsTab(state, { id, section: seed.section })
        case 'preview': {
          const resource = preview(seed.name)
          return openPreviewTab(state, {
            id,
            title: resource.name,
            gfsUri: resource.gfsUri,
            fileKind: resource.kind,
            byteLength: resource.bytes,
          })
        }
        case 'select':
          return selectWorkspaceTabAt(state, seed.index)
        case 'close': {
          const target = state.tabs[seed.index]
          return target ? closeWorkspaceTab(state, target.id) : state
        }
      }
    },
    fromEmpty ? createEmptyWorkspaceTabsState() : createWorkspaceTabsState('chat-tab-1')
  )
}

describe('useNavigationController never activates an app tab', () => {
  it('does not advance navigation intent when the caller already started it', () => {
    const { result, unmount } = renderHook(() => useNavigationController())
    try {
      const intentBeforeActivation = result.current.navigationIntentSequence
      act(() => result.current.activateChatTab('agent-a', 'chat-1', undefined, true))
      expect(result.current.navigationIntentSequence).toBe(intentBeforeActivation)
      expect(activeWorkspaceTab(result.current.workspaceTabs)).toMatchObject({
        kind: 'chat',
        chat: { agentRef: 'agent-a', chatId: 'chat-1' },
      })
    } finally {
      unmount()
    }
  })

  it('reserves a live drawer blank chat without changing the active app tab', () => {
    const { result, unmount } = renderHook(() => useNavigationController())
    try {
      act(() =>
        result.current.setWorkspaceTabs(
          openAppTab(createEmptyWorkspaceTabsState(), {
            id: 'app-tab',
            appRef: 'ns/alpha',
            title: 'Alpha',
          })
        )
      )
      const activeId = result.current.workspaceTabs.activeTabId
      let first: ReturnType<typeof result.current.prepareDrawerBlankChatTab>
      act(() => {
        first = result.current.prepareDrawerBlankChatTab('agent-a')
      })
      expect(result.current.workspaceTabs.activeTabId).toBe(activeId)
      expect(activeWorkspaceTab(result.current.workspaceTabs)?.kind).toBe('app')
      expect(result.current.workspaceTabs.tabs).toContainEqual(
        expect.objectContaining({
          id: first!.tabId,
          kind: 'chat',
          draftOwnerId: first!.draftOwnerId,
          chat: { agentRef: 'agent-a', chatId: null },
        })
      )

      let second: ReturnType<typeof result.current.prepareDrawerBlankChatTab>
      act(() => {
        second = result.current.prepareDrawerBlankChatTab('agent-b')
      })
      expect(second!.tabId).toBe(first!.tabId)
      expect(second!.draftOwnerId).toBe(first!.draftOwnerId)
      expect(result.current.workspaceTabs.activeTabId).toBe(activeId)
      expect(result.current.workspaceTabs.tabs.filter(tab => tab.kind === 'chat')).toHaveLength(1)
      expect(result.current.workspaceTabs.tabs.find(tab => tab.id === first!.tabId)).toMatchObject({
        chat: { agentRef: 'agent-b', chatId: null },
        draftOwnerId: first!.draftOwnerId,
      })
    } finally {
      unmount()
    }
  })

  it('uses the addressed same-agent blank sibling as the drawer composer owner', () => {
    const { result, unmount } = renderHook(() => useNavigationController())
    try {
      const app = openAppTab(createEmptyWorkspaceTabsState(), {
        id: 'app-tab',
        appRef: 'ns/alpha',
        title: 'Alpha',
      })
      const firstBlank = openChatTab(app, {
        id: 'blank-a',
        agentRef: 'agent-a',
        chatId: null,
      })
      const appSelected = selectWorkspaceTab(firstBlank, 'app-tab')
      const secondBlank = openChatTab(appSelected, {
        id: 'blank-b',
        agentRef: 'agent-a',
        chatId: null,
      })
      const seeded = selectWorkspaceTab(secondBlank, 'app-tab')
      act(() => result.current.setWorkspaceTabs(seeded))

      let prepared: ReturnType<typeof result.current.prepareDrawerBlankChatTab>
      act(() => {
        prepared = result.current.prepareDrawerBlankChatTab('agent-b', 'blank-b')
      })

      expect(prepared!.tabId).toBe('blank-b')
      expect(prepared!.draftOwnerId).toBe(
        secondBlank.tabs.find(tab => tab.id === 'blank-b')?.draftOwnerId
      )
      expect(result.current.lastActiveChatTabId).toBe('blank-b')
      expect(activeWorkspaceTab(result.current.workspaceTabs)).toMatchObject({
        id: 'app-tab',
        kind: 'app',
      })
      expect(result.current.workspaceTabs.tabs.find(tab => tab.id === 'blank-a')).toMatchObject({
        chat: { agentRef: 'agent-a', chatId: null },
      })
      expect(result.current.workspaceTabs.tabs.find(tab => tab.id === 'blank-b')).toMatchObject({
        chat: { agentRef: 'agent-b', chatId: null },
        draftOwnerId: prepared!.draftOwnerId,
      })
    } finally {
      unmount()
    }
  })

  it('does not implicitly retarget another agent’s occupied drawer blank', () => {
    const { result, unmount } = renderHook(() => useNavigationController())
    try {
      act(() => result.current.openFilesSection(null))
      let original: ReturnType<typeof result.current.prepareDrawerBlankChatTab>
      act(() => {
        original = result.current.prepareDrawerBlankChatTab('agent-a')
      })
      expect(setComposerDraft(null, 'owned by A', 'agent-a', original!.draftOwnerId)).toBe(true)
      const activeId = result.current.workspaceTabs.activeTabId

      let next: ReturnType<typeof result.current.prepareDrawerBlankChatTab>
      act(() => {
        next = result.current.prepareDrawerBlankChatTab('agent-b')
      })
      expect(next!.draftOwnerId).not.toBe(original!.draftOwnerId)
      expect(result.current.workspaceTabs.activeTabId).toBe(activeId)
      expect(
        result.current.workspaceTabs.tabs.find(tab => tab.id === original!.tabId)
      ).toMatchObject({
        chat: { agentRef: 'agent-a', chatId: null },
      })
      expect(getComposerDraft(null, 'agent-a', original!.draftOwnerId)).toBe('owned by A')
      expect(getComposerDraft(null, 'agent-b', next!.draftOwnerId)).toBe('')
    } finally {
      unmount()
    }
  })

  it('does not reuse an unaddressed drawer blank while it owns attachments', () => {
    const { result, unmount } = renderHook(() => useNavigationController())
    try {
      act(() => result.current.openFilesSection(null))
      let original: ReturnType<typeof result.current.prepareDrawerBlankChatTab>
      act(() => {
        original = result.current.prepareDrawerBlankChatTab('agent-a')
      })
      setComposerAttachmentOwnerOccupied(original!.draftOwnerId, true)
      const activeId = result.current.workspaceTabs.activeTabId

      let next: ReturnType<typeof result.current.prepareDrawerBlankChatTab>
      act(() => {
        next = result.current.prepareDrawerBlankChatTab('agent-b')
      })

      expect(next!.draftOwnerId).not.toBe(original!.draftOwnerId)
      expect(result.current.workspaceTabs.activeTabId).toBe(activeId)
      expect(
        result.current.workspaceTabs.tabs.find(tab => tab.id === original!.tabId)
      ).toMatchObject({ chat: { agentRef: 'agent-a', chatId: null } })
    } finally {
      unmount()
    }
  })

  it('restores a retired blank slot with a fresh empty birth through Navigation', () => {
    const { result, unmount } = renderHook(() => useNavigationController())
    try {
      const original = createWorkspaceTabsState('restored-chat', 'agent-a')
      const originalOwner = original.tabs[0]!.draftOwnerId!
      act(() => result.current.setWorkspaceTabs(original))
      expect(setComposerDraft(null, 'retired private text', 'agent-a', originalOwner)).toBe(true)
      const snapshot = result.current.captureWorkspaceNavigation()
      const survivingIntent = result.current.beginUserNavigationIntent()
      let survivingRestore: number | null = null
      act(() => {
        survivingRestore = result.current.restoreWorkspaceNavigation(snapshot, survivingIntent)
      })
      expect(survivingRestore).not.toBeNull()
      const surviving = activeWorkspaceTab(result.current.workspaceTabs)
      expect(surviving?.draftOwnerId).toBe(originalOwner)
      expect(getComposerDraft(null, 'agent-a', originalOwner)).toBe('retired private text')

      const expectedIntent = result.current.beginUserNavigationIntent()

      act(() => result.current.setWorkspaceTabs(createEmptyWorkspaceTabsState()))
      expect(isComposerDraftOwnerRetired(originalOwner)).toBe(true)
      let retiredRestore: number | null = null
      act(() => {
        retiredRestore = result.current.restoreWorkspaceNavigation(snapshot, expectedIntent)
      })
      expect(retiredRestore).not.toBeNull()

      const restored = activeWorkspaceTab(result.current.workspaceTabs)
      if (restored?.kind !== 'chat' || !restored.draftOwnerId) {
        throw new Error('Navigation did not restore the blank chat slot')
      }
      expect(restored.id).toBe('restored-chat')
      expect(restored.draftOwnerId).not.toBe(originalOwner)
      expect(isComposerDraftOwnerRetired(originalOwner)).toBe(true)
      expect(getComposerDraft(null, 'agent-a', restored.draftOwnerId)).toBe('')
      expect(setComposerDraft(null, 'late retired input', 'agent-a', originalOwner)).toBe(false)
      expect(setComposerDraft(null, 'fresh restored input', 'agent-a', restored.draftOwnerId)).toBe(
        true
      )
      expect(getComposerDraft(null, 'agent-a', restored.draftOwnerId)).toBe('fresh restored input')
    } finally {
      unmount()
    }
  })

  it('gives a retired blank owner a fresh birth through the conditional tab transition too', () => {
    const { result, unmount } = renderHook(() => useNavigationController())
    try {
      const original = createWorkspaceTabsState('transition-chat', 'agent-a')
      const originalOwner = original.tabs[0]!.draftOwnerId!
      act(() => result.current.setWorkspaceTabs(original))
      act(() => result.current.setWorkspaceTabs(createEmptyWorkspaceTabsState()))
      expect(isComposerDraftOwnerRetired(originalOwner)).toBe(true)

      let transition: ReturnType<typeof result.current.transitionWorkspaceTabs> | undefined
      act(() => {
        transition = result.current.transitionWorkspaceTabs(() => original)
      })
      expect(transition?.kind).toBe('committed')
      const committed = result.current.workspaceTabs.tabs.find(tab => tab.id === 'transition-chat')
      if (committed?.kind !== 'chat' || !committed.draftOwnerId) {
        throw new Error('the transition did not commit the blank chat slot')
      }
      expect(transition?.after).toBe(result.current.workspaceTabs)
      expect(committed.draftOwnerId).not.toBe(originalOwner)
      expect(setComposerDraft(null, 'late retired input', 'agent-a', originalOwner)).toBe(false)
      expect(setComposerDraft(null, 'fresh input', 'agent-a', committed.draftOwnerId)).toBe(true)
      expect(getComposerDraft(null, 'agent-a', committed.draftOwnerId)).toBe('fresh input')
    } finally {
      unmount()
    }
  })

  it('does not restore a drawer pointer to a fresh birth under the same tab ID', () => {
    const { result, unmount } = renderHook(() => useNavigationController())
    try {
      const withFiles = openFilesTab(createWorkspaceTabsState('sibling-chat', 'agent-a'), {
        id: 'files',
        path: null,
      })
      const withSaved = openChatTab(withFiles, {
        id: 'saved-tab',
        agentRef: 'agent-a',
        chatId: 'saved-chat',
      })
      const siblings = openChatTab(selectWorkspaceTab(withSaved, 'files'), {
        id: 'restored-chat',
        agentRef: 'agent-a',
        chatId: null,
      })
      const original = selectWorkspaceTab(siblings, 'files')
      const owner = original.tabs.find(tab => tab.id === 'restored-chat')!.draftOwnerId!
      const siblingOwner = original.tabs.find(tab => tab.id === 'sibling-chat')!.draftOwnerId!
      act(() => {
        result.current.setWorkspaceTabs(original)
        expect(result.current.rememberDrawerChatTab('restored-chat')).toBe(true)
      })
      expect(setComposerDraft(null, 'sibling text', 'agent-a', siblingOwner)).toBe(true)
      expect(setComposerDraft('saved-chat', 'saved text', 'agent-a')).toBe(true)
      const snapshot = result.current.captureWorkspaceNavigation()
      expect(snapshot.lastActiveChatTabId).toBe('restored-chat')
      const survivingIntent = result.current.beginUserNavigationIntent()
      act(() =>
        expect(result.current.restoreWorkspaceNavigation(snapshot, survivingIntent)).not.toBeNull()
      )
      expect(result.current.lastActiveChatTabId).toBe('restored-chat')
      const intent = result.current.beginUserNavigationIntent()
      act(() =>
        result.current.setWorkspaceTabs(state => ({
          ...state,
          tabs: state.tabs.filter(tab => tab.id !== 'restored-chat'),
        }))
      )
      expect(isComposerDraftOwnerRetired(owner)).toBe(true)
      act(() => expect(result.current.restoreWorkspaceNavigation(snapshot, intent)).not.toBeNull())
      expect(
        result.current.workspaceTabs.tabs.find(tab => tab.id === 'restored-chat')?.draftOwnerId
      ).not.toBe(owner)
      let prepared: ReturnType<typeof result.current.prepareDrawerBlankChatTab>
      act(() => {
        prepared = result.current.prepareDrawerBlankChatTab(
          'agent-a',
          result.current.lastActiveChatTabId ?? undefined
        )
      })
      expect(prepared!.draftOwnerId).toBe(siblingOwner)
      expect(getComposerDraft(null, 'agent-a', siblingOwner)).toBe('sibling text')
      expect(getComposerDraft('saved-chat', 'agent-a')).toBe('saved text')
      expect(
        result.current.workspaceTabs.tabs.find(tab => tab.id === 'saved-tab')?.chat?.chatId
      ).toBe('saved-chat')
      expect(result.current.workspaceTabs.activeTabId).toBe('files')
    } finally {
      unmount()
    }
  })

  it.each(['full-page', 'drawer'] as const)(
    'publishes a first-send saved binding synchronously on the %s',
    surface => {
      const { result, unmount } = renderHook(() => useNavigationController())
      try {
        act(() => result.current.activateChatTab('agent-a', null))
        const origin = activeWorkspaceTab(result.current.getWorkspaceTabs())
        if (!origin?.draftOwnerId) throw new Error('Missing blank owner')
        const owner = origin.draftOwnerId
        expect(setComposerDraft(null, 'exact first-send text', 'agent-a', owner)).toBe(true)
        if (surface === 'drawer') act(() => result.current.openFilesSection(null))
        const previousActive = result.current.getWorkspaceTabs().activeTabId
        const revision = getComposerDraftRevision(null, 'agent-a', owner)
        act(() => {
          expect(moveComposerDraftOwnerToSaved(owner, 'agent-a', 'saved-first', revision)).toBe(
            true
          )
          expect(result.current.publishFirstSendChat(owner, 'agent-a', 'saved-first')).toBe(true)
          const live = result.current.getWorkspaceTabs()
          expect(live.tabs.filter(tab => tab.chat?.chatId === 'saved-first')).toHaveLength(1)
          expect(getComposerDraft('saved-first', 'agent-a')).toBe('exact first-send text')
          if (surface === 'drawer') {
            expect(live.activeTabId).toBe(previousActive)
            const leftover = live.tabs.find(tab => tab.id === origin.id)
            expect(leftover?.draftOwnerId).toBeTruthy()
            expect(leftover?.draftOwnerId).not.toBe(owner)
            expect(getComposerDraft(null, 'agent-a', leftover?.draftOwnerId)).toBe('')
          } else {
            expect(live.activeTabId).toBe(origin.id)
            expect(activeWorkspaceTab(live)?.chat?.chatId).toBe('saved-first')
          }
          expect(result.current.publishFirstSendChat(owner, 'agent-a', 'other-chat')).toBe(false)
        })
        expect(result.current.lastActiveChatTabId).toBe(
          result.current.getWorkspaceTabs().tabs.find(tab => tab.chat?.chatId === 'saved-first')?.id
        )
      } finally {
        unmount()
        resetComposerDraftStore()
      }
    }
  )

  it('keeps every navigation writer off app tabs, from any store state', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          { weight: 3, arbitrary: fc.constant(true) },
          { weight: 1, arbitrary: fc.constant(false) }
        ),
        seedsArb,
        fc.array(navOpArb, { minLength: 1, maxLength: 8 }),
        (fromEmpty, seeds, ops) => {
          const { result, unmount } = renderHook(() => useNavigationController())
          try {
            act(() => result.current.setWorkspaceTabs(buildSeed(fromEmpty, seeds)))
            for (const op of ops) {
              const before = result.current.workspaceTabs.activeTabId
              act(() => {
                if (op.op === 'nav') result.current.handleNavSelect(op.route)
                else if (op.op === 'activateChat')
                  result.current.activateChatTab(op.agentRef, op.chatId)
                else if (op.op === 'files') result.current.openFilesSection(op.path)
                else result.current.openPreviewSection(preview(op.name))
              })
              const after = result.current.workspaceTabs
              if (after.activeTabId !== before) {
                expect(activeWorkspaceTab(after)?.kind).not.toBe('app')
              }
            }
          } finally {
            unmount()
          }
        }
      ),
      {
        numRuns: 300,
        // No chat ever active, a non-chat tab active and an app tab last:
        // navigating to chat has no chat to resume or fall back to.
        examples: [
          [
            true,
            [
              { op: 'files', path: null },
              { op: 'app', appRef: 'ns/alpha' },
              { op: 'select', index: 0 },
            ],
            [{ op: 'nav', route: DESKTOP_ROUTES.chat }],
          ],
        ],
      }
    )
  })
})
