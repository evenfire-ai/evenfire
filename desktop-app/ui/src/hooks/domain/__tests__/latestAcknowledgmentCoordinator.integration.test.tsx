// @vitest-environment jsdom
import React, { type Dispatch, type SetStateAction } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import fc from 'fast-check'
import { SidebarNav } from '@components/SidebarNav'
import type { SidebarNavProps } from '@components/SidebarNav/types'
import { readBug341Fixture } from './__fixtures__/bug341TestSupport'
import { renderController } from './__fixtures__/controllerHarness'
import {
  renderLatestAcknowledgmentApp,
  resolveBug341SourceLines,
} from './__fixtures__/latestAcknowledgmentTestHarness'
import { installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

const terminal = readBug341Fixture(
  'bug341TaskProgressCompleted.json',
  'BUG341_COMPLETION_OUTPUT'
) as unknown

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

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

it('attributes a real terminal mark only to its exact owner and conversation', async () => {
  const bridge = installMockClerum()
  const X = 'agent-x'
  const Y = 'agent-y'
  const chatId = 'chat-a'
  const scheduler = fc.sample(fc.scheduler(), { seed: 341601, numRuns: 1 })[0]!
  function scheduledGate<T>(name: string, result: Promise<T>) {
    let release!: () => void
    const start = new Promise<void>(resolve => {
      release = resolve
    })
    return { promise: start.then(() => scheduler.schedule(result, name)), release }
  }
  const catalogReply = deferred<{ items: never[] }>()
  const targetClearReply = deferred<void>()
  const catalog = scheduledGate('catalog', catalogReply.promise)
  const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()
  const targetClear = scheduledGate(
    'clear-target',
    targetClearReply.promise.then(() => defaultClear!('agent-y', 'chat-a'))
  )
  bridge.rpc.listSessions.mockImplementation(() => catalog.promise)
  bridge.chat.clearUnreadTerminal.mockImplementation((agent, id) => {
    if (agent === Y && id === chatId) return targetClear.promise
    return defaultClear!(agent, id)
  })
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, chatId)
  await bridge.chat.create(Y, chatId)
  await bridge.chat.markUnreadTerminal(X, chatId)
  await bridge.chat.markUnreadTerminal(Y, chatId)
  bridge.chat.markUnreadTerminal.mockClear()
  bridge.chat.clearUnreadTerminal.mockClear()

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
    app.paint()
    expect(app.hasUnreadBadge(X, chatId)).toBe(true)
    expect(app.hasUnreadBadge(Y, chatId)).toBe(true)

    const model = {
      openedMarkOwner: false,
      openedOtherOwner: false,
      marked: false,
      catalogSettled: false,
      cleared: false,
    }
    type Model = typeof model
    type StepName = keyof Model
    type Driver = Record<StepName, () => Promise<void>>
    class Step implements fc.AsyncCommand<Model, Driver> {
      constructor(private readonly name: StepName) {}
      check(state: Readonly<Model>) {
        if (state[this.name]) return false
        if (this.name === 'openedOtherOwner') return state.openedMarkOwner
        if (this.name === 'marked') return state.openedOtherOwner
        if (this.name === 'catalogSettled') return state.marked
        if (this.name === 'cleared') return state.catalogSettled
        return true
      }
      async run(state: Model, real: Driver) {
        await real[this.name]()
        state[this.name] = true
      }
      toString() {
        return this.name
      }
    }
    const driver: Driver = {
      openedMarkOwner: async () => {
        await app.open(X, chatId)
        await act(async () => {
          await controller.result.current.handleSendAgentMessage('fixture request')
        })
        await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
      },
      openedOtherOwner: async () => {
        await app.open(Y, chatId)
        await waitFor(() => expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(Y, chatId))
      },
      marked: async () => {
        await act(async () => {
          bridge.emitTaskProgress('fixture-completion', terminal)
        })
        await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, chatId))
        await waitFor(() =>
          expect(
            controller.result.current.latestChatSessions.find(
              row => row.agentRef === X && row.id === chatId
            )?.unreadTerminal
          ).toBe(true)
        )
      },
      catalogSettled: async () => {
        catalogReply.resolve({ items: [] })
        catalog.release()
        await scheduler.waitAll()
        await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
      },
      cleared: async () => {
        targetClearReply.resolve()
        targetClear.release()
        await scheduler.waitAll()
        await waitFor(async () =>
          expect(
            (await bridge.readIndex(Y)).chats.find(chat => chat.id === chatId)?.unreadTerminal
          ).toBe(false)
        )
      },
    }
    const steps = (Object.keys(model) as StepName[]).map(name => fc.constant(new Step(name)))
    const generated = fc.sample(fc.commands(steps, { maxCommands: 4 }), {
      seed: 341602,
      numRuns: 1,
    })[0]!
    await fc.asyncModelRun(() => ({ model, real: driver }), generated)
    for (const name of Object.keys(model) as StepName[]) {
      const remaining = new Step(name)
      if (remaining.check(model)) await remaining.run(model, driver)
    }
    expect(model).toEqual({
      openedMarkOwner: true,
      openedOtherOwner: true,
      marked: true,
      catalogSettled: true,
      cleared: true,
    })
    await waitFor(async () => {
      const [xIndex, yIndex] = await Promise.all([bridge.readIndex(X), bridge.readIndex(Y)])
      expect(xIndex.chats.find(chat => chat.id === chatId)?.unreadTerminal).toBe(true)
      expect(yIndex.chats.find(chat => chat.id === chatId)?.unreadTerminal).toBe(false)
    })
    sidebar.current = () => ({ ...controller.result.current, selectedAgent: X })
    expect(
      controller.result.current.latestChatSessions.find(
        row => row.agentRef === Y && row.id === chatId
      )?.unreadTerminal
    ).toBe(false)
    app.nav.rerender(<SidebarNav {...props} onSelect={vi.fn()} />)
    expect(app.hasUnreadBadge(X, chatId)).toBe(true)
    expect(app.hasUnreadBadge(Y, chatId)).toBe(false)
    expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(1)
    expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, chatId)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledTimes(2)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, chatId)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(Y, chatId)
  } finally {
    catalogReply.resolve({ items: [] })
    catalog.release()
    targetClearReply.resolve()
    targetClear.release()
    app.nav.unmount()
    controller.unmount()
  }
})
