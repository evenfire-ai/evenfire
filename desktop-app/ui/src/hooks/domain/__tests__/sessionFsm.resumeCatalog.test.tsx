// @vitest-environment jsdom
/**
 * On `system:resume` the controller reconciles every chat that is not idle, and
 * each reconcile can wake its Host. A badge that only the session catalog set
 * was never live here, so resume leaves it alone.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext/types'
import { act, waitFor } from '@testing-library/react'
import { buildSessionCatalogPage } from '@clerum/session-catalog-contract'
import { CATALOG_USER_ID, dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { nextCatalogSequence } from '../../useChatStore'
import { seedCatalogSnapshots } from '../sessionFsm'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let clerum: MockClerum
let onResume: (() => void) | null = null

beforeEach(() => {
  clerum = installMockClerum()
  onResume = null
  ;(window.clerum as unknown as { system: unknown }).system = {
    onResume: (callback: () => void) => {
      onResume = callback
      return () => undefined
    },
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  uninstallMockClerum()
})

it('reconciles the chats this device follows, never the catalog-only badges', async () => {
  const { result } = renderController()
  await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())
  await waitFor(() => expect(onResume).not.toBeNull())
  const fsm = result.current.sessionFsmStore
  const followedKey = makeTaskKey('agent-a', 'agent-a-chat')

  const { items } = buildSessionCatalogPage(
    [
      dbRow('agent-a', 'agent-a-chat', Date.now(), { state: 'processing', activeTaskId: 'task-a' }),
      ...['agent-b', 'agent-c', 'agent-d'].map(host =>
        dbRow(host, `${host}-chat`, Date.now(), {
          state: 'awaiting_approval',
          activeTaskId: `${host}-task`,
          pendingApproval: true,
        })
      ),
    ],
    { userId: CATALOG_USER_ID, teamId: null, agent: null, limit: 4 }
  )
  act(() => {
    seedCatalogSnapshots(fsm, items, { issueSeq: 1, issuedAt: Date.now() })
    // This device follows agent-a's chat in the same phase the page reported.
    fsm.dispatch(followedKey, { type: 'STREAM_RESUMED', taskId: 'task-a' })
    fsm.dispatch(followedKey, {
      type: 'SERVER_SNAPSHOT',
      state: 'processing',
      activeTaskId: 'task-a',
    })
  })
  expect(Object.keys(fsm.getSnapshot())).toHaveLength(4)
  clerum.rpc.loadSessionMessages.mockClear()

  act(() => onResume!())

  // Every resume reconcile starts in the same tick: once agent-a's has settled,
  // any other would have reached the host too.
  await waitFor(() => expect(clerum.rpc.loadSessionMessages).toHaveBeenCalled())
  await waitFor(() => expect(fsm.getState(followedKey)?.syncing).toBe(false))
  const hosts = clerum.rpc.loadSessionMessages.mock.calls.map(call => call[0])
  expect(hosts).toEqual(['agent-a'])
})

it('skips a followed chat once a page of its task lands, but not a live approval kept by the page', async () => {
  const { result } = renderController()
  await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())
  await waitFor(() => expect(onResume).not.toBeNull())
  const fsm = result.current.sessionFsmStore
  const followed = makeTaskKey('agent-a', 'agent-a-chat')
  const approving = makeTaskKey('agent-b', 'agent-b-chat')
  const quietMs = 6 * 60_000
  const issuedAt = Date.now() + quietMs

  const { items } = buildSessionCatalogPage(
    [
      dbRow('agent-a', 'agent-a-chat', issuedAt, { state: 'processing', activeTaskId: 'task-a' }),
      dbRow('agent-b', 'agent-b-chat', issuedAt, {
        state: 'awaiting_approval',
        activeTaskId: 'task-b',
        pendingApproval: true,
      }),
    ],
    { userId: CATALOG_USER_ID, teamId: null, agent: null, limit: 2 }
  )
  act(() => {
    fsm.dispatch(followed, { type: 'TASK_CREATED', taskId: 'task-a' })
    fsm.dispatch(approving, {
      type: 'STREAM_SUSPENDED',
      taskId: 'task-b',
      approval: { requestId: 'req-b', displayName: 'shell.exec' },
    })
    // Both chats stay quiet past the outbox grace before the page lands. The
    // page is requested now: the list raised the sequence floor when it
    // entered the scope, so an older one would not seed anything.
    seedCatalogSnapshots(fsm, items, { issueSeq: nextCatalogSequence(), issuedAt })
  })
  expect(fsm.getState(followed)?.source).toBe('catalog')
  expect(fsm.getState(approving)?.source).not.toBe('catalog')
  clerum.rpc.loadSessionMessages.mockClear()

  act(() => onResume!())

  await waitFor(() => expect(clerum.rpc.loadSessionMessages).toHaveBeenCalled())
  await waitFor(() => expect(fsm.getState(approving)?.syncing).toBe(false))
  const hosts = clerum.rpc.loadSessionMessages.mock.calls.map(call => call[0])
  expect(hosts).toEqual(['agent-b'])
})
