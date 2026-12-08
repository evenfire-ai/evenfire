import { expect, it, vi } from 'vitest'
import { isCurrentEditorTab } from './currentEditorTab'

it('rejects navigation that changes during the callback-capable visibility read', () => {
  type FixtureTab = {
    id: string
    kind: string
    editor?: { workspaceIncarnation: string; entryIncarnation: string }
  }
  type FixtureState = { activeTabId: string | null; tabs: readonly FixtureTab[] }
  const target: FixtureTab = {
    id: 'editor-tab',
    kind: 'editor',
    editor: { workspaceIncarnation: 'workspace', entryIncarnation: 'entry' },
  }
  const initial: FixtureState = { activeTabId: target.id, tabs: [target] }
  let snapshot: FixtureState = initial
  let intent = 4
  const isTargetActive = vi.fn((value: FixtureState) => {
    const active = value.tabs.find(tab => tab.id === value.activeTabId)
    return active?.kind === 'editor' && active.editor?.entryIncarnation === 'entry'
  })
  const result = isCurrentEditorTab({
    readSnapshot: () => snapshot,
    isTargetActive,
    navigationIntent: intent,
    isNavigationIntentCurrent: sequence => sequence === intent,
    isRouteCurrent: () => true,
    isBindingCurrent: () => true,
    isVisible: () => {
      snapshot = {
        activeTabId: 'other-tab',
        tabs: [...initial.tabs, { id: 'other-tab', kind: 'files' }],
      }
      intent += 1
      return true
    },
  })
  expect(result).toBe(false)
  expect(isTargetActive).toHaveBeenCalledOnce()
})

it('accepts the exact still-current editor presentation after visibility is checked', () => {
  const target = {
    id: 'editor-tab',
    kind: 'editor',
    editor: { workspaceIncarnation: 'workspace', entryIncarnation: 'entry' },
  }
  const snapshot = { activeTabId: target.id, tabs: [target] }
  expect(
    isCurrentEditorTab({
      readSnapshot: () => snapshot,
      isTargetActive: state =>
        state.tabs.some(
          tab =>
            tab.id === state.activeTabId &&
            tab.kind === 'editor' &&
            tab.editor?.entryIncarnation === 'entry'
        ),
      navigationIntent: 1,
      isNavigationIntentCurrent: sequence => sequence === 1,
      isRouteCurrent: () => true,
      isBindingCurrent: () => true,
      isVisible: () => true,
    })
  ).toBe(true)
})
