import { describe, expect, it } from 'vitest'
import { createWorkspaceTabsState, openEditorTab, selectWorkspaceTab } from '../workspaceTabs'

const first = { id: 'editor-1', workspaceIncarnation: 'workspace-1', entryIncarnation: 'entry-1' }

describe('openEditorTab', () => {
  it('adds only opaque identity with a generic title while preserving other tabs', () => {
    const initial = createWorkspaceTabsState('chat-1')
    const withMetadata = { ...first, name: 'private.md', text: 'private draft' }
    const next = openEditorTab(initial, withMetadata)
    expect(next.tabs[0]).toBe(initial.tabs[0])
    expect(next.tabs[1]).toEqual({
      id: 'editor-1',
      kind: 'editor',
      title: 'Editor',
      editor: { workspaceIncarnation: 'workspace-1', entryIncarnation: 'entry-1' },
    })
    expect(next.activeTabId).toBe('editor-1')
  })
  it('reuses exact workspace and entry identities without changing active state by reference', () => {
    const initial = openEditorTab(createWorkspaceTabsState('chat-1'), first)
    expect(openEditorTab(initial, { ...first, id: 'unused' })).toBe(initial)
    const inactive = selectWorkspaceTab(initial, 'chat-1')
    const selected = openEditorTab(inactive, { ...first, id: 'unused' })
    expect(selected.activeTabId).toBe('editor-1')
    expect(selected.tabs).toBe(inactive.tabs)
  })
  it('keeps different workspace or entry incarnations separate', () => {
    const a = openEditorTab(createWorkspaceTabsState('chat-1'), first)
    const b = openEditorTab(a, {
      id: 'editor-2',
      workspaceIncarnation: 'workspace-1',
      entryIncarnation: 'entry-2',
    })
    const c = openEditorTab(b, {
      id: 'editor-3',
      workspaceIncarnation: 'workspace-2',
      entryIncarnation: 'entry-1',
    })
    expect(c.tabs.map(tab => tab.id)).toEqual(['chat-1', 'editor-1', 'editor-2', 'editor-3'])
    expect(c.activeTabId).toBe('editor-3')
  })
  it('does not create ambiguous identities for empty or already-used tab IDs', () => {
    const initial = createWorkspaceTabsState('chat-1')
    expect(openEditorTab(initial, { ...first, id: 'chat-1' })).toBe(initial)
    expect(openEditorTab(initial, { ...first, id: '' })).toBe(initial)
    expect(openEditorTab(initial, { ...first, workspaceIncarnation: '' })).toBe(initial)
    expect(openEditorTab(initial, { ...first, entryIncarnation: '' })).toBe(initial)
  })
})
