// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { closeWorkspaceTab, openFilesTab } from '../../../lib/workspaceTabs'
import { useNavigationController } from '../useNavigationController'

describe('navigation synchronous workspace transition', () => {
  it('returns the committed snapshot before React renders', () => {
    const { result } = renderHook(() => useNavigationController())
    const nav = result.current
    const rendered = nav.workspaceTabs
    act(() => {
      nav.setWorkspaceTabs(state => openFilesTab(state, { id: 'files-a', path: null }))
      expect(result.current.workspaceTabs).toBe(rendered)
      expect(nav.getWorkspaceTabsSnapshot().activeTabId).toBe('files-a')
      expect(nav.getWorkspaceTabsSnapshot().tabs.find(tab => tab.id === 'files-a')?.kind).toBe(
        'files'
      )
    })
    expect(result.current.workspaceTabs).toBe(nav.getWorkspaceTabsSnapshot())
  })

  it('does not overwrite a nested committed transition with the outer stale snapshot', () => {
    const { result } = renderHook(() => useNavigationController())
    const nav = result.current
    act(() => {
      const outer = nav.transitionWorkspaceTabs(state => {
        const nested = nav.transitionWorkspaceTabs(current =>
          openFilesTab(current, { id: 'files-a', path: null })
        )
        expect(nested.after.activeTabId).toBe('files-a')
        return closeWorkspaceTab(state, 'chat-tab-1')
      })
      expect(nav.getWorkspaceTabsSnapshot().activeTabId).toBe('files-a')
      expect(nav.getWorkspaceTabsSnapshot().tabs.map(tab => tab.id)).toEqual([
        'chat-tab-1',
        'files-a',
      ])
      expect(outer.kind).toBe('superseded')
      expect(outer.after).toBe(nav.getWorkspaceTabsSnapshot())
    })
  })

  it('detects a nested legacy setter even if it restores the original snapshot', () => {
    const { result } = renderHook(() => useNavigationController())
    const nav = result.current
    act(() => {
      const initial = nav.getWorkspaceTabsSnapshot()
      const outer = nav.transitionWorkspaceTabs(state => {
        nav.setWorkspaceTabs(current => openFilesTab(current, { id: 'files-a', path: null }))
        nav.setWorkspaceTabs(initial)
        return closeWorkspaceTab(state, 'chat-tab-1')
      })
      expect(outer.kind).toBe('superseded')
      expect(nav.getWorkspaceTabsSnapshot()).toBe(initial)
    })
  })

  it('returns the actual selected neighbor when closing the active tab', () => {
    const { result } = renderHook(() => useNavigationController())
    const nav = result.current
    act(() => {
      nav.setWorkspaceTabs(state => openFilesTab(state, { id: 'files-a', path: null }))
      const transition = nav.transitionWorkspaceTabs(state => closeWorkspaceTab(state, 'files-a'))
      expect(transition.before.activeTabId).toBe('files-a')
      expect(transition.after.activeTabId).toBe('chat-tab-1')
      expect(transition.after.tabs.find(tab => tab.id === transition.after.activeTabId)?.kind).toBe(
        'chat'
      )
      expect(nav.getWorkspaceTabsSnapshot()).toBe(transition.after)
    })
  })

  it('returns exact before and after identities for active, inactive and no-op removal', () => {
    const { result } = renderHook(() => useNavigationController())
    const nav = result.current
    act(() => {
      nav.setWorkspaceTabs(state => openFilesTab(state, { id: 'files-a', path: null }))
      const inactive = nav.transitionWorkspaceTabs(state => closeWorkspaceTab(state, 'chat-tab-1'))
      expect(inactive.before.tabs.find(tab => tab.id === 'chat-tab-1')?.kind).toBe('chat')
      expect(inactive.before.activeTabId).toBe('files-a')
      expect(inactive.after.tabs.some(tab => tab.id === 'chat-tab-1')).toBe(false)
      expect(inactive.after.activeTabId).toBe('files-a')
      const active = nav.transitionWorkspaceTabs(state => closeWorkspaceTab(state, 'files-a'))
      expect(active.before.tabs.find(tab => tab.id === 'files-a')?.kind).toBe('files')
      expect(active.before.activeTabId).toBe('files-a')
      expect(active.after.tabs).toEqual([])
      expect(active.after.activeTabId).toBeNull()
      const noOp = nav.transitionWorkspaceTabs(state => closeWorkspaceTab(state, 'files-a'))
      expect(noOp.after).toBe(noOp.before)
      expect(noOp.before).toBe(active.after)
      expect(nav.getWorkspaceTabsSnapshot()).toBe(active.after)
    })
  })
})
