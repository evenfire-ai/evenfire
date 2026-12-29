import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  activeWorkspaceTab,
  closeWorkspaceTab,
  createEmptyWorkspaceTabsState,
  openAppTab,
  openChatTab,
  openFilesTab,
  openSessionsTab,
  openSettingsTab,
  reorderWorkspaceTab,
  selectWorkspaceTabAt,
} from '../workspaceTabs'
import type { WorkspaceTabsState } from '../workspaceTabs.types'

/**
 * Properties of the single All sessions tab. Workspace states are not written by
 * hand: each one is the result of a random sequence of the real store actions,
 * so every shape the strip can reach (other kinds, closes, reorders, an existing
 * sessions tab anywhere in the order) is covered.
 */

const AGENTS = ['agent-a', 'agent-b', 'agent-c'] as const
const filterArb = fc.constantFrom<string | null>(null, ...AGENTS)

type StoreAction =
  | { type: 'chat'; agent: string; chat: string | null }
  | { type: 'app'; app: string }
  | { type: 'files'; path: string | null }
  | { type: 'settings'; section: 'agents' | 'settings' }
  | { type: 'sessions'; agentFilter: string | null }
  | { type: 'select'; index: number }
  | { type: 'close'; index: number }
  | { type: 'reorder'; index: number; to: number }

const actionArb: fc.Arbitrary<StoreAction> = fc.oneof(
  fc.record({
    type: fc.constant('chat' as const),
    agent: fc.constantFrom(...AGENTS),
    chat: fc.constantFrom<string | null>(null, 'x', 'y'),
  }),
  fc.record({ type: fc.constant('app' as const), app: fc.constantFrom('app-1', 'app-2') }),
  fc.record({
    type: fc.constant('files' as const),
    path: fc.constantFrom<string | null>(null, 'gfs://d/1'),
  }),
  fc.record({
    type: fc.constant('settings' as const),
    section: fc.constantFrom<'agents' | 'settings'>('agents', 'settings'),
  }),
  fc.record({ type: fc.constant('sessions' as const), agentFilter: filterArb }),
  fc.record({ type: fc.constant('select' as const), index: fc.nat(8) }),
  fc.record({ type: fc.constant('close' as const), index: fc.nat(8) }),
  fc.record({ type: fc.constant('reorder' as const), index: fc.nat(8), to: fc.nat(8) })
)

function apply(state: WorkspaceTabsState, action: StoreAction, id: string): WorkspaceTabsState {
  switch (action.type) {
    case 'chat':
      return openChatTab(state, { id, agentRef: action.agent, chatId: action.chat })
    case 'app':
      return openAppTab(state, { id, appRef: action.app })
    case 'files':
      return openFilesTab(state, { id, path: action.path })
    case 'settings':
      return openSettingsTab(state, { id, section: action.section })
    case 'sessions':
      return openSessionsTab(state, { id, agentFilter: action.agentFilter })
    case 'select':
      return selectWorkspaceTabAt(state, action.index)
    case 'close': {
      const target = state.tabs[action.index]
      return target ? closeWorkspaceTab(state, target.id) : state
    }
    case 'reorder': {
      const target = state.tabs[action.index]
      return target ? reorderWorkspaceTab(state, target.id, action.to) : state
    }
  }
}

function build(actions: StoreAction[]) {
  let sequence = 0
  const nextId = () => `tab-${sequence++}`
  const states: WorkspaceTabsState[] = []
  let state = createEmptyWorkspaceTabsState()
  for (const action of actions) {
    state = apply(state, action, nextId())
    states.push(state)
  }
  return { state, states, nextId }
}

const sessionsTabs = (state: WorkspaceTabsState) =>
  state.tabs.filter(tab => tab.kind === 'sessions')

describe('openSessionsTab (U-1)', () => {
  it('never leaves more than one sessions tab, whatever sequence reached the state', () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 30 }), actions => {
        for (const state of build(actions).states) {
          expect(sessionsTabs(state).length).toBeLessThanOrEqual(1)
        }
      }),
      { numRuns: 2000 }
    )
  })

  it('is idempotent: opening the same filter twice equals opening it once', () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 30 }), filterArb, (actions, agentFilter) => {
        const { state, nextId } = build(actions)
        const once = openSessionsTab(state, { id: nextId(), agentFilter })
        const twice = openSessionsTab(once, { id: nextId(), agentFilter })
        expect(twice).toBe(once)
      }),
      { numRuns: 2000 }
    )
  })

  it('activates the single sessions tab with the requested filter and keeps every other tab in place', () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 30 }), filterArb, (actions, agentFilter) => {
        const { state, nextId } = build(actions)
        const existing = sessionsTabs(state)[0]
        const next = openSessionsTab(state, { id: nextId(), agentFilter })

        const [sessions, ...others] = sessionsTabs(next)
        expect(others).toEqual([])
        expect(activeWorkspaceTab(next)).toBe(sessions)
        expect(sessions!.sessions).toEqual({ agentFilter })
        expect(sessions!.title).toBe('All sessions')

        // Order and identity: an existing sessions tab keeps its slot and id; a
        // new one is appended. Every other tab is the same object, same order.
        const idsBefore = state.tabs.map(tab => tab.id)
        const idsAfter = next.tabs.map(tab => tab.id)
        expect(idsAfter).toEqual(existing ? idsBefore : [...idsBefore, sessions!.id])
        expect(next.tabs.filter(tab => tab.kind !== 'sessions')).toEqual(
          state.tabs.filter(tab => tab.kind !== 'sessions')
        )
        next.tabs
          .filter(tab => tab.kind !== 'sessions')
          .forEach((tab, index) =>
            expect(tab).toBe(state.tabs.filter(other => other.kind !== 'sessions')[index])
          )
      }),
      { numRuns: 2000 }
    )
  })
})
