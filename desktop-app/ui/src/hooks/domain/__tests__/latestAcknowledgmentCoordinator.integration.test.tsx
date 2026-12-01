// @vitest-environment jsdom
import React, { type Dispatch, type SetStateAction } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, waitFor } from '@testing-library/react'
import { SidebarNav } from '@components/SidebarNav'
import type { SidebarNavProps } from '@components/SidebarNav/types'
import { renderController } from './__fixtures__/controllerHarness'
import {
  renderLatestAcknowledgmentApp,
  resolveBug341SourceLines,
} from './__fixtures__/latestAcknowledgmentTestHarness'
import { installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

const trace = vi.hoisted(() => ({ active: false, catalogEnqueues: 0 }))
vi.mock('react', async importOriginal => {
  const real = await importOriginal<typeof React>()
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const { resolveBug341SourceLines } = await import('./__fixtures__/bug341SourceMode')
  const source = readFileSync(
    resolve(process.cwd(), 'ui/src/hooks/domain/useChatListController.ts'),
    'utf8'
  )
  const lines = resolveBug341SourceLines(source)
  const dispatchers = new WeakMap<Function, Dispatch<SetStateAction<unknown>>>()
  return {
    ...real,
    useState<S>(initial: S | (() => S)) {
      const [value, dispatch] = real.useState(initial)
      const location = new Error().stack?.split('\n')[2] ?? ''
      const stateLine = Number(location.split('useChatListController.ts:')[1]?.split(':')[0])
      if (!lines.state.includes(stateLine)) return [value, dispatch] as const
      let wrapped = dispatchers.get(dispatch)
      if (!wrapped) {
        const original = dispatch as Dispatch<SetStateAction<unknown>>
        wrapped = action => {
          const caller = new Error().stack?.split('\n')[2] ?? ''
          const callerLine = Number(caller.split('useChatListController.ts:')[1]?.split(':')[0])
          if (trace.active && callerLine === lines.catalog) trace.catalogEnqueues++
          original(action)
        }
        dispatchers.set(dispatch, wrapped)
      }
      return [value, wrapped as Dispatch<SetStateAction<S>>] as const
    },
  }
})

const sidebar = vi.hoisted(() => ({ current: () => ({}) as Record<string, unknown> }))
vi.mock('@contexts/AuthContext', () => ({
  useAuthContext: () => ({ busy: false, me: { name: 'Tester' }, handleLogout: vi.fn() }),
}))
vi.mock('@contexts/ChatListContext', () => ({ useChatListContext: () => sidebar.current() }))
vi.mock('@contexts/AgentChatActionsContext', () => ({
  useAgentChatActionsContext: () => sidebar.current(),
}))
vi.mock('@contexts/NavigationContext', () => ({ useNavigationContext: () => sidebar.current() }))
vi.mock('@components/SidebarNav/FileExplorerTree', () => ({ FileExplorerTree: () => null }))

const props: SidebarNavProps = {
  navItem: 'chat',
  collapsed: false,
  compactMode: false,
  compactMenuOpen: false,
  onCompactMenuOpenChange: vi.fn(),
  onCollapsedChange: vi.fn(),
  onNewChat: vi.fn(),
  onOpenSandboxUiApp: vi.fn(),
  onSelect: vi.fn(),
  onOpenFilesSection: vi.fn(),
  onOpenPreviewSection: vi.fn(),
  pushToast: vi.fn(),
  availableSandboxUiApps: [],
  activeSandboxUiApp: null,
}

afterEach(() => {
  cleanup()
  trace.active = false
  trace.catalogEnqueues = 0
  uninstallMockClerum()
})

it('resolves explicit source and mutation overrides without automatic fallback', () => {
  const source = [
    'const [latestChatState, setLatestChatState] = useState({})',
    'const [latestChatSessionsLoading, setLatestChatSessionsLoading] = useState(false)',
    'const enqueueLatestPublication = useCallback(() => {',
    'setLatestChatState(previous => {',
    '  return previous',
    '})',
    '  const cleanupLatestAcknowledgment = useCallback(() => {})',
    'window.asyncSettled = true',
    'setLatestChatSessionsLoading(false)',
  ].join('\n')
  expect(
    resolveBug341SourceLines(source, {
      BUG341_STATE_LINES: '41,42',
      BUG341_SETTLE_LINE: '43',
      BUG341_CATALOG_LINE: '44',
    })
  ).toEqual({ state: [41, 42], settle: 43, catalog: 44 })
  expect(() =>
    resolveBug341SourceLines(source, {
      BUG341_STATE_LINES: '0,42',
      BUG341_SETTLE_LINE: '43',
      BUG341_CATALOG_LINE: '44',
    })
  ).toThrow('Invalid BUG-341 source line override BUG341_STATE_LINES')
})

it('opens a rendered Latest row through the real controller and preserves the colliding owner row', async () => {
  const bridge = installMockClerum()
  const X = 'agent-x'
  const Y = 'agent-y'
  const chatId = 'chat-a'
  await bridge.chat.create(X, chatId)
  await bridge.chat.create(Y, chatId)
  await bridge.chat.markUnreadTerminal(X, chatId)
  await bridge.chat.markUnreadTerminal(Y, chatId)
  trace.active = true
  const controller = renderController({ selectedAgent: X, agentNames: [X, Y] })
  const app = renderLatestAcknowledgmentApp(
    () => controller.result.current,
    X,
    read => {
      sidebar.current = read
    },
    props
  )
  try {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(2))
    await waitFor(() => expect(trace.catalogEnqueues).toBeGreaterThan(0))
    trace.active = false
    app.paint()
    expect(app.hasUnreadBadge(X, chatId)).toBe(true)
    expect(app.hasUnreadBadge(Y, chatId)).toBe(true)

    await app.open(X, chatId)
    await waitFor(async () => {
      const index = await bridge.readIndex(Y)
      expect(index.chats.find(chat => chat.id === chatId)?.unreadTerminal).toBe(true)
    })
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, chatId)
    app.paint()
    expect(app.hasUnreadBadge(Y, chatId)).toBe(true)
  } finally {
    app.nav.unmount()
    controller.unmount()
  }
})
