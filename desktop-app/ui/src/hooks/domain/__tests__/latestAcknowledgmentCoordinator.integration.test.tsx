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

const trace = vi.hoisted(() => ({
  active: false,
  catalogEnqueues: 0,
  holdAcknowledgment: false,
  acknowledgmentEnqueues: 0,
  latestLayoutCommits: 0,
  suspendAcknowledgment: false,
  acknowledgmentSuspension: null as Promise<void> | null,
  projectionSuspended: false,
}))
vi.mock('react', async importOriginal => {
  const real = await importOriginal<typeof React>()
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const { resolveBug341SourceLines } = await import('./__fixtures__/bug341SourceMode')
  const source = readFileSync(
    resolve(process.cwd(), 'ui/src/hooks/domain/useChatListController.ts'),
    'utf8'
  )
  const coordinatorSource = readFileSync(
    resolve(process.cwd(), 'ui/src/hooks/domain/latestAcknowledgmentCoordinator.ts'),
    'utf8'
  )
  const lines = resolveBug341SourceLines(source)
  const applyStart = coordinatorSource.indexOf('const applyLatestAcknowledgment')
  const applyUpdaterOffset = coordinatorSource.indexOf(
    'setLatestChatState(previous => {',
    applyStart
  )
  if (applyStart < 0 || applyUpdaterOffset < 0)
    throw new Error('Expected one acknowledgment projection updater')
  const acknowledgmentApplyLine = coordinatorSource.slice(0, applyUpdaterOffset).split('\n').length
  const layoutAnchor = 'latestChatStateRef.current = latestChatState'
  const layoutOffset = source.indexOf(layoutAnchor)
  if (layoutOffset < 0 || source.indexOf(layoutAnchor, layoutOffset + layoutAnchor.length) >= 0)
    throw new Error('Expected one BUG-341 latest-state layout commit witness')
  const layoutLine = source.slice(0, layoutOffset).split('\n').length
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
          if (
            trace.holdAcknowledgment &&
            caller.includes(`latestAcknowledgmentCoordinator.ts:${acknowledgmentApplyLine}:`)
          ) {
            trace.holdAcknowledgment = false
            trace.acknowledgmentEnqueues++
            const wrappedAction =
              typeof action === 'function'
                ? (previous: unknown) => {
                    const next = (action as (value: unknown) => unknown)(previous)
                    const nextCell = next as {
                      pendingProjectionReceipts?: Array<{ agentRef: string; chatId: string }>
                      rows?: Array<{ agentRef: string; id: string; unreadTerminal?: boolean }>
                    }
                    if (
                      trace.suspendAcknowledgment &&
                      nextCell.pendingProjectionReceipts?.some(
                        receipt => receipt.agentRef === 'agent-x' && receipt.chatId === 'chat-a'
                      ) &&
                      nextCell.rows?.some(
                        row =>
                          row.agentRef === 'agent-x' &&
                          row.id === 'chat-a' &&
                          row.unreadTerminal === false
                      )
                    ) {
                      trace.projectionSuspended = true
                      throw trace.acknowledgmentSuspension
                    }
                    return next
                  }
                : action
            real.startTransition(() => original(wrappedAction))
            return
          }
          original(action)
        }
        dispatchers.set(dispatch, wrapped)
      }
      return [value, wrapped as Dispatch<SetStateAction<S>>] as const
    },
    useLayoutEffect(effect: React.EffectCallback, dependencies?: React.DependencyList) {
      const caller = new Error().stack?.split('\n')[2] ?? ''
      if (
        !caller.includes(`useChatListController.ts:${layoutLine}:`) &&
        !caller.includes(`useChatListController.ts:${layoutLine - 1}:`)
      )
        return real.useLayoutEffect(effect, dependencies)
      return real.useLayoutEffect(() => {
        trace.latestLayoutCommits++
        return effect()
      }, dependencies)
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
  onShowAllSessions: vi.fn(),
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
  trace.holdAcknowledgment = false
  trace.acknowledgmentEnqueues = 0
  trace.latestLayoutCommits = 0
  trace.suspendAcknowledgment = false
  trace.acknowledgmentSuspension = null
  trace.projectionSuspended = false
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

it('preserves an existing unread row when its clear reply follows a hidden terminal mark without a window', async () => {
  const bridge = installMockClerum()
  const X = 'agent-x'
  const Y = 'agent-y'
  const chatId = 'chat-a'
  const laterChatId = 'chat-b'
  const targetClear = deferred<void>()
  const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()
  bridge.chat.clearUnreadTerminal.mockImplementation((agent, id) => {
    if (agent !== X || id !== chatId) return defaultClear!(agent, id)
    const operation = defaultClear!(agent, id)
    return Promise.all([operation, targetClear.promise]).then(() => undefined)
  })
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, chatId)
  await bridge.chat.create(X, laterChatId)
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
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(3))
    await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await app.open(X, chatId)
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, laterChatId)
    await waitFor(() => expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, chatId))
    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, chatId))
    expect(controller.result.current.latestChatSessionsLoading).toBe(false)
    expect(
      controller.result.current.latestChatSessions.some(row => row.id === 'catalog-probe')
    ).toBe(false)

    targetClear.resolve()
    await waitFor(async () => {
      const [xIndex, yIndex] = await Promise.all([bridge.readIndex(X), bridge.readIndex(Y)])
      expect(xIndex.chats.find(chat => chat.id === chatId)?.unreadTerminal).toBe(true)
      expect(yIndex.chats.find(chat => chat.id === chatId)?.unreadTerminal).toBe(true)
    })
    sidebar.current = () => ({ ...controller.result.current, selectedAgent: X })
    app.nav.rerender(<SidebarNav {...props} onSelect={vi.fn()} />)
    expect(
      controller.result.current.latestChatSessions.find(
        row => row.agentRef === X && row.id === chatId
      )?.unreadTerminal
    ).toBe(true)
    expect(app.hasUnreadBadge(X, chatId)).toBe(true)
    expect(app.hasUnreadBadge(Y, chatId)).toBe(true)
    expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(1)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledTimes(2)
  } finally {
    targetClear.resolve()
    app.nav.unmount()
    controller.unmount()
  }
})

it('keeps a publication window stale after Host authority advances while a terminal mark is pending', async () => {
  const bridge = installMockClerum()
  const X = 'agent-x'
  const Y = 'agent-y'
  const chatId = 'chat-a'
  const laterChatId = 'chat-b'
  const catalogReply = deferred<{ items: never[] }>()
  const markReply = deferred<void>()
  const defaultMark = bridge.chat.markUnreadTerminal.getMockImplementation()
  bridge.rpc.listSessions.mockImplementation(() => catalogReply.promise)
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, chatId)
  await bridge.chat.create(X, laterChatId)
  await bridge.chat.create(Y, chatId)
  await bridge.chat.markUnreadTerminal(X, chatId)
  await bridge.chat.markUnreadTerminal(Y, chatId)
  bridge.chat.markUnreadTerminal.mockImplementation((agent, id) => {
    if (agent !== X || id !== chatId) return defaultMark!(agent, id)
    return markReply.promise.then(() => defaultMark!(agent, id))
  })
  bridge.chat.markUnreadTerminal.mockClear()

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
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(3))
    await waitFor(() => expect(bridge.rpc.listSessions).toHaveBeenCalled())
    await app.open(X, chatId)
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, laterChatId)
    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, chatId))

    const epochBeforeHold = controller.hostAuthority.getEpoch(X)
    controller.hostAuthority.hold(X, 'uncertain')
    const epochAfterHold = controller.hostAuthority.getEpoch(X)
    expect(epochAfterHold).toBeGreaterThan(epochBeforeHold)
    markReply.resolve()
    await waitFor(async () => {
      expect(
        (await bridge.readIndex(X)).chats.find(chat => chat.id === chatId)?.unreadTerminal
      ).toBe(true)
    })
    expect(controller.hostAuthority.getEpoch(X)).toBe(epochAfterHold)
    catalogReply.resolve({ items: [] })
    await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
    sidebar.current = () => ({ ...controller.result.current, selectedAgent: X })
    app.nav.rerender(<SidebarNav {...props} onSelect={vi.fn()} />)
    expect(
      controller.result.current.latestChatSessions.some(
        row => row.agentRef === X && row.id === chatId
      )
    ).toBe(false)
    expect(app.hasUnreadBadge(Y, chatId)).toBe(true)
  } finally {
    catalogReply.resolve({ items: [] })
    markReply.resolve()
    app.nav.unmount()
    controller.unmount()
  }
})

it('does not recreate a deleted Latest row when an earlier clear acknowledgment settles', async () => {
  const bridge = installMockClerum()
  const X = 'agent-x'
  const Y = 'agent-y'
  const chatId = 'chat-a'
  const targetClear = deferred<void>()
  const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()
  bridge.chat.clearUnreadTerminal.mockImplementation((agent, id) => {
    if (agent !== X || id !== chatId) return defaultClear!(agent, id)
    return Promise.all([defaultClear!(agent, id), targetClear.promise]).then(() => undefined)
  })
  await bridge.chat.create(X, chatId)
  await bridge.chat.create(Y, chatId)
  await bridge.chat.markUnreadTerminal(X, chatId)
  await bridge.chat.markUnreadTerminal(Y, chatId)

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
    await app.open(X, chatId)
    await waitFor(() => expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, chatId))

    const deletion = await controller.result.current.captureChatDeleteFence(X)
    await expect(
      controller.result.current.handleDeleteChatForAgent(X, chatId, deletion)
    ).resolves.toBe('deleted')
    await waitFor(async () => {
      expect((await bridge.readIndex(X)).chats.some(chat => chat.id === chatId)).toBe(false)
    })
    targetClear.resolve()
    await waitFor(() =>
      expect(
        controller.result.current.latestChatSessions.some(
          row => row.agentRef === X && row.id === chatId
        )
      ).toBe(false)
    )
    sidebar.current = () => ({ ...controller.result.current, selectedAgent: X })
    app.nav.rerender(<SidebarNav {...props} onSelect={vi.fn()} />)
    expect(
      app.nav.container.querySelector(
        '[data-testid="latest-session-row"][data-agent-ref="agent-x"][data-chat-id="chat-a"]'
      )
    ).toBeNull()
    expect(app.hasUnreadBadge(Y, chatId)).toBe(true)
    expect((await bridge.readIndex(Y)).chats.find(chat => chat.id === chatId)?.unreadTerminal).toBe(
      true
    )
  } finally {
    targetClear.resolve()
    app.nav.unmount()
    controller.unmount()
  }
})

it('preserves a same-key mark while the clear projection is suspended before its layout commit', async () => {
  const bridge = installMockClerum()
  const X = 'agent-x'
  const Y = 'agent-y'
  const chatId = 'chat-a'
  const laterChatId = 'chat-b'
  const targetClear = deferred<void>()
  const projectionSuspension = deferred<void>()
  const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()
  bridge.chat.clearUnreadTerminal.mockImplementation((agent, id) => {
    if (agent !== X || id !== chatId) return defaultClear!(agent, id)
    const operation = defaultClear!(agent, id)
    return Promise.all([operation, targetClear.promise]).then(() => undefined)
  })
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, chatId)
  await bridge.chat.create(X, laterChatId)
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
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(3))
    await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await app.open(X, chatId)
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, laterChatId)
    await waitFor(() => expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, chatId))

    trace.holdAcknowledgment = true
    trace.suspendAcknowledgment = true
    trace.acknowledgmentSuspension = projectionSuspension.promise
    targetClear.resolve()
    await waitFor(() => expect(trace.acknowledgmentEnqueues).toBe(1))
    await waitFor(() => expect(trace.projectionSuspended).toBe(true))
    expect(
      controller.result.current.latestChatSessions.find(
        row => row.agentRef === X && row.id === chatId
      )?.unreadTerminal
    ).toBe(true)

    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, chatId))
    await waitFor(async () => {
      expect(
        (await bridge.readIndex(X)).chats.find(chat => chat.id === chatId)?.unreadTerminal
      ).toBe(true)
    })
    expect(
      controller.result.current.latestChatSessions.find(
        row => row.agentRef === X && row.id === chatId
      )?.unreadTerminal
    ).toBe(true)
    const layoutCommitsBeforeRelease = trace.latestLayoutCommits

    trace.suspendAcknowledgment = false
    projectionSuspension.resolve()
    await waitFor(() =>
      expect(
        controller.result.current.latestChatSessions.find(
          row => row.agentRef === X && row.id === chatId
        )?.unreadTerminal
      ).toBe(true)
    )
    sidebar.current = () => ({ ...controller.result.current, selectedAgent: X })
    app.nav.rerender(<SidebarNav {...props} onSelect={vi.fn()} />)
    expect(app.hasUnreadBadge(X, chatId)).toBe(true)
    expect(app.hasUnreadBadge(Y, chatId)).toBe(true)
    expect(trace.acknowledgmentEnqueues).toBe(1)
    expect(trace.latestLayoutCommits).toBeGreaterThan(layoutCommitsBeforeRelease)
    expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(1)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledTimes(2)
  } finally {
    trace.suspendAcknowledgment = false
    projectionSuspension.resolve()
    targetClear.resolve()
    app.nav.unmount()
    controller.unmount()
  }
})

it('refreshes receipt provenance after a committed first projection and in-window mark', async () => {
  const bridge = installMockClerum()
  const X = 'agent-x'
  const Y = 'agent-y'
  const chatId = 'chat-a'
  const laterChatId = 'chat-b'
  const catalogReply = deferred<{ items: never[] }>()
  const secondClear = deferred<void>()
  const projectionSuspension = deferred<void>()
  const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()
  let targetClearCalls = 0
  bridge.rpc.listSessions.mockImplementation(() => catalogReply.promise)
  bridge.chat.clearUnreadTerminal.mockImplementation((agent, id) => {
    if (agent !== X || id !== chatId) return defaultClear!(agent, id)
    targetClearCalls++
    if (targetClearCalls > 1) return secondClear.promise.then(() => defaultClear!(agent, id))
    return defaultClear!(agent, id)
  })
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, chatId)
  await bridge.chat.create(X, laterChatId)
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
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(3))
    await waitFor(() => expect(bridge.rpc.listSessions).toHaveBeenCalled())
    await app.open(X, chatId)
    await waitFor(() =>
      expect(
        controller.result.current.latestChatSessions.find(
          row => row.agentRef === X && row.id === chatId
        )?.unreadTerminal
      ).toBe(false)
    )
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('first fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, laterChatId)
    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(
        controller.result.current.latestChatSessions.find(
          row => row.agentRef === X && row.id === chatId
        )?.unreadTerminal
      ).toBe(true)
    )
    trace.active = true
    trace.catalogEnqueues = 0
    catalogReply.resolve({ items: [] })
    await waitFor(() => expect(trace.catalogEnqueues).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
    await act(async () => {
      for (let index = 0; index < 8; index++) await Promise.resolve()
    })
    trace.active = false
    await waitFor(() => expect(targetClearCalls).toBe(1))

    await app.open(X, chatId)
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('second fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, laterChatId)
    await waitFor(() => expect(targetClearCalls).toBeGreaterThanOrEqual(2))
    trace.holdAcknowledgment = true
    trace.suspendAcknowledgment = true
    trace.acknowledgmentSuspension = projectionSuspension.promise
    secondClear.resolve()
    await waitFor(() => expect(trace.acknowledgmentEnqueues).toBe(1))
    await waitFor(() => expect(trace.projectionSuspended).toBe(true))
    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(2))
    await waitFor(async () =>
      expect(
        (await bridge.readIndex(X)).chats.find(chat => chat.id === chatId)?.unreadTerminal
      ).toBe(true)
    )
    trace.suspendAcknowledgment = false
    projectionSuspension.resolve()
    await waitFor(() =>
      expect(
        controller.result.current.latestChatSessions.find(
          row => row.agentRef === X && row.id === chatId
        )?.unreadTerminal
      ).toBe(true)
    )
    sidebar.current = () => ({ ...controller.result.current, selectedAgent: X })
    app.nav.rerender(<SidebarNav {...props} onSelect={vi.fn()} />)
    expect(app.hasUnreadBadge(X, chatId)).toBe(true)
    expect(app.hasUnreadBadge(Y, chatId)).toBe(true)
  } finally {
    trace.suspendAcknowledgment = false
    projectionSuspension.resolve()
    catalogReply.resolve({ items: [] })
    secondClear.resolve()
    app.nav.unmount()
    controller.unmount()
  }
})
