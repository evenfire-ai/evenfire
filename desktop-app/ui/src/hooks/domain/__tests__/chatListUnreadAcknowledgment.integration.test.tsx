// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import fc from 'fast-check'
import { SidebarNav } from '@components/SidebarNav'
import type { SidebarNavProps } from '@components/SidebarNav/types'
import type { ChatIndex } from '../../../../../src/types'
import { readBug341Fixture } from './__fixtures__/bug341TestSupport'
import { renderController } from './__fixtures__/controllerHarness'
import { renderLatestAcknowledgmentApp } from './__fixtures__/latestAcknowledgmentTestHarness'
import { installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

/**
 * The unread badge of Latest through the real controller, the real feeds
 * engine and a real `ChatStore`: opening a chat, a hidden terminal and the
 * IPC writes of the flag, in the orders that race. Every scenario also pins the
 * IPC calls: one mark per hidden terminal, one clear per opening plus one more
 * when the state machine had flagged the chat.
 */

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

const X = 'agent-x'
const Y = 'agent-y'
const CHAT = 'chat-a'
const LATER = 'chat-b'

afterEach(() => {
  cleanup()
  uninstallMockClerum()
})

type Controller = ReturnType<typeof renderController>

const latestUnread = (controller: Controller, agentRef: string, chatId: string) =>
  controller.result.current.latestChatSessions.find(
    row => row.agentRef === agentRef && row.id === chatId
  )?.unreadTerminal === true

async function diskUnread(
  bridge: ReturnType<typeof installMockClerum>,
  agentRef: string,
  chatId: string
) {
  return (
    (await bridge.readIndex(agentRef)).chats.find(chat => chat.id === chatId)?.unreadTerminal ===
    true
  )
}

/** Releases every catalog page held so far. */
function releaseCatalog(bridge: ReturnType<typeof installMockClerum>) {
  bridge.catalogServer.holdCalls(false)
  for (const call of bridge.catalogServer.pending()) call.release()
}

function mount(bridge: ReturnType<typeof installMockClerum>) {
  const controller = renderController({ selectedAgent: X, agentNames: [X, Y] })
  const app = renderLatestAcknowledgmentApp(
    () => controller.result.current,
    X,
    read => {
      sidebar.current = read
    },
    props
  )
  const repaint = () => {
    sidebar.current = () => ({ ...controller.result.current, selectedAgent: X })
    app.nav.rerender(<SidebarNav {...props} onSelect={vi.fn()} />)
  }
  void bridge
  return { controller, app, repaint }
}

it('opens a rendered Latest row and leaves the other agent row with the same chat id unread', async () => {
  const bridge = installMockClerum()
  await bridge.chat.create(X, CHAT)
  await bridge.chat.create(Y, CHAT)
  await bridge.chat.markUnreadTerminal(X, CHAT)
  await bridge.chat.markUnreadTerminal(Y, CHAT)
  bridge.chat.clearUnreadTerminal.mockClear()
  const { controller, app } = mount(bridge)
  try {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(2))
    await waitFor(() => expect(latestUnread(controller, Y, CHAT)).toBe(true))
    app.paint()
    expect(app.hasUnreadBadge(X, CHAT)).toBe(true)
    expect(app.hasUnreadBadge(Y, CHAT)).toBe(true)

    await app.open(X, CHAT)
    await waitFor(async () => expect(await diskUnread(bridge, X, CHAT)).toBe(false))
    expect(await diskUnread(bridge, Y, CHAT)).toBe(true)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, CHAT)
    expect(bridge.chat.clearUnreadTerminal).not.toHaveBeenCalledWith(Y, CHAT)
    app.paint()
    expect(app.hasUnreadBadge(X, CHAT)).toBe(false)
    expect(app.hasUnreadBadge(Y, CHAT)).toBe(true)
  } finally {
    app.nav.unmount()
    controller.unmount()
  }
})

it('attributes a real terminal mark only to its exact agent and chat, in every order', async () => {
  const bridge = installMockClerum()
  const scheduler = fc.sample(fc.scheduler(), { seed: 341601, numRuns: 1 })[0]!
  function scheduledGate<T>(name: string, result: Promise<T>) {
    let release!: () => void
    const start = new Promise<void>(resolve => {
      release = resolve
    })
    return { promise: start.then(() => scheduler.schedule(result, name)), release }
  }
  const targetClearReply = deferred<void>()
  const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()!
  const targetClear = scheduledGate(
    'clear-target',
    targetClearReply.promise.then(() => defaultClear(Y, CHAT))
  )
  bridge.catalogServer.holdCalls(true)
  bridge.chat.clearUnreadTerminal.mockImplementation((agent: string, id: string) => {
    if (agent === Y && id === CHAT) return targetClear.promise
    return defaultClear(agent, id)
  })
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, CHAT)
  await bridge.chat.create(Y, CHAT)
  await bridge.chat.markUnreadTerminal(X, CHAT)
  await bridge.chat.markUnreadTerminal(Y, CHAT)
  bridge.chat.markUnreadTerminal.mockClear()
  bridge.chat.clearUnreadTerminal.mockClear()

  const { controller, app, repaint } = mount(bridge)
  try {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(2))
    await waitFor(() => expect(latestUnread(controller, Y, CHAT)).toBe(true))
    app.paint()
    expect(app.hasUnreadBadge(X, CHAT)).toBe(true)
    expect(app.hasUnreadBadge(Y, CHAT)).toBe(true)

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
        await app.open(X, CHAT)
        await act(async () => {
          await controller.result.current.handleSendAgentMessage('fixture request')
        })
        await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
      },
      openedOtherOwner: async () => {
        await app.open(Y, CHAT)
        await waitFor(() => expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(Y, CHAT))
      },
      marked: async () => {
        await act(async () => {
          bridge.emitTaskProgress('fixture-completion', terminal)
        })
        await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, CHAT))
        await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(true))
      },
      catalogSettled: async () => {
        releaseCatalog(bridge)
        await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
      },
      cleared: async () => {
        targetClearReply.resolve()
        targetClear.release()
        await scheduler.waitAll()
        await waitFor(async () => expect(await diskUnread(bridge, Y, CHAT)).toBe(false))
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
    expect(Object.values(model).every(Boolean)).toBe(true)

    expect(await diskUnread(bridge, X, CHAT)).toBe(true)
    expect(await diskUnread(bridge, Y, CHAT)).toBe(false)
    await waitFor(() => expect(latestUnread(controller, Y, CHAT)).toBe(false))
    expect(latestUnread(controller, X, CHAT)).toBe(true)
    repaint()
    expect(app.hasUnreadBadge(X, CHAT)).toBe(true)
    expect(app.hasUnreadBadge(Y, CHAT)).toBe(false)
    expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(1)
    expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, CHAT)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledTimes(2)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, CHAT)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(Y, CHAT)
  } finally {
    releaseCatalog(bridge)
    targetClearReply.resolve()
    targetClear.release()
    app.nav.unmount()
    controller.unmount()
  }
})

it('keeps the badge of a hidden terminal that lands while the clear of the opening is unanswered', async () => {
  const bridge = installMockClerum()
  const targetClear = deferred<void>()
  const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()!
  bridge.chat.clearUnreadTerminal.mockImplementation((agent: string, id: string) => {
    if (agent !== X || id !== CHAT) return defaultClear(agent, id)
    const operation = defaultClear(agent, id)
    return Promise.all([operation, targetClear.promise]).then(() => undefined)
  })
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, CHAT)
  await bridge.chat.create(X, LATER)
  await bridge.chat.create(Y, CHAT)
  await bridge.chat.markUnreadTerminal(X, CHAT)
  await bridge.chat.markUnreadTerminal(Y, CHAT)
  bridge.chat.markUnreadTerminal.mockClear()
  bridge.chat.clearUnreadTerminal.mockClear()

  const { controller, app, repaint } = mount(bridge)
  try {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(3))
    await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
    await app.open(X, CHAT)
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, LATER)
    await waitFor(() => expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, CHAT))
    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, CHAT))

    targetClear.resolve()
    await waitFor(async () => {
      expect(await diskUnread(bridge, X, CHAT)).toBe(true)
      expect(await diskUnread(bridge, Y, CHAT)).toBe(true)
    })
    repaint()
    expect(latestUnread(controller, X, CHAT)).toBe(true)
    expect(app.hasUnreadBadge(X, CHAT)).toBe(true)
    expect(app.hasUnreadBadge(Y, CHAT)).toBe(true)
    expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(1)
    expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledTimes(2)
  } finally {
    targetClear.resolve()
    app.nav.unmount()
    controller.unmount()
  }
})

it('keeps the badge of a terminal on a chat opened twice, the second clear unanswered', async () => {
  const bridge = installMockClerum()
  const secondClear = deferred<void>()
  const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()!
  let targetClearCalls = 0
  bridge.catalogServer.holdCalls(true)
  bridge.chat.clearUnreadTerminal.mockImplementation((agent: string, id: string) => {
    if (agent !== X || id !== CHAT) return defaultClear(agent, id)
    targetClearCalls++
    if (targetClearCalls > 1) return secondClear.promise.then(() => defaultClear(agent, id))
    return defaultClear(agent, id)
  })
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, CHAT)
  await bridge.chat.create(X, LATER)
  await bridge.chat.create(Y, CHAT)
  await bridge.chat.markUnreadTerminal(X, CHAT)
  await bridge.chat.markUnreadTerminal(Y, CHAT)
  bridge.chat.markUnreadTerminal.mockClear()
  bridge.chat.clearUnreadTerminal.mockClear()

  const { controller, app, repaint } = mount(bridge)
  try {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(3))
    await waitFor(() => expect(bridge.catalog.listSessions).toHaveBeenCalled())
    await app.open(X, CHAT)
    await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(false))
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('first fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, LATER)
    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(true))
    releaseCatalog(bridge)
    await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
    expect(targetClearCalls).toBe(1)

    // The state machine flagged the chat: this opening clears twice.
    await app.open(X, CHAT)
    await waitFor(() => expect(targetClearCalls).toBe(3))
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('second fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, LATER)
    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(2))
    secondClear.resolve()
    await waitFor(async () => expect(await diskUnread(bridge, X, CHAT)).toBe(true))
    await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(true))
    repaint()
    expect(app.hasUnreadBadge(X, CHAT)).toBe(true)
    expect(app.hasUnreadBadge(Y, CHAT)).toBe(true)
    expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(2)
    expect(targetClearCalls).toBe(3)
  } finally {
    releaseCatalog(bridge)
    secondClear.resolve()
    app.nav.unmount()
    controller.unmount()
  }
})

it('hides the row of a host put on hold while its terminal mark is unanswered', async () => {
  const bridge = installMockClerum()
  const markReply = deferred<void>()
  const defaultMark = bridge.chat.markUnreadTerminal.getMockImplementation()!
  bridge.catalogServer.holdCalls(true)
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, CHAT)
  await bridge.chat.create(X, LATER)
  await bridge.chat.create(Y, CHAT)
  await bridge.chat.markUnreadTerminal(X, CHAT)
  await bridge.chat.markUnreadTerminal(Y, CHAT)
  bridge.chat.markUnreadTerminal.mockImplementation((agent: string, id: string) => {
    if (agent !== X || id !== CHAT) return defaultMark(agent, id)
    return markReply.promise.then(() => defaultMark(agent, id))
  })
  bridge.chat.markUnreadTerminal.mockClear()

  const { controller, app, repaint } = mount(bridge)
  try {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(3))
    await waitFor(() => expect(bridge.catalog.listSessions).toHaveBeenCalled())
    await app.open(X, CHAT)
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, LATER)
    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, CHAT))

    const epochBeforeHold = controller.hostAuthority.getEpoch(X)
    await act(async () => {
      await controller.hostAuthority.hold(X, 'uncertain')
    })
    expect(controller.hostAuthority.getEpoch(X)).toBeGreaterThan(epochBeforeHold)
    markReply.resolve()
    await waitFor(async () => expect(await diskUnread(bridge, X, CHAT)).toBe(true))
    releaseCatalog(bridge)
    await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
    repaint()
    expect(
      controller.result.current.latestChatSessions.some(
        row => row.agentRef === X && row.id === CHAT
      )
    ).toBe(false)
    expect(app.hasUnreadBadge(Y, CHAT)).toBe(true)
  } finally {
    releaseCatalog(bridge)
    markReply.resolve()
    app.nav.unmount()
    controller.unmount()
  }
})

it('does not bring back a deleted Latest row when the clear of its opening settles late', async () => {
  const bridge = installMockClerum()
  const targetClear = deferred<void>()
  const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()!
  bridge.chat.clearUnreadTerminal.mockImplementation((agent: string, id: string) => {
    if (agent !== X || id !== CHAT) return defaultClear(agent, id)
    return Promise.all([defaultClear(agent, id), targetClear.promise]).then(() => undefined)
  })
  await bridge.chat.create(X, CHAT)
  await bridge.chat.create(Y, CHAT)
  await bridge.chat.markUnreadTerminal(X, CHAT)
  await bridge.chat.markUnreadTerminal(Y, CHAT)

  const { controller, app, repaint } = mount(bridge)
  try {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(2))
    await app.open(X, CHAT)
    await waitFor(() => expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, CHAT))

    const deletion = await controller.result.current.captureChatDeleteFence(X)
    await expect(
      controller.result.current.handleDeleteChatForAgent(X, CHAT, deletion)
    ).resolves.toBe('deleted')
    await waitFor(async () => {
      expect((await bridge.readIndex(X)).chats.some(chat => chat.id === CHAT)).toBe(false)
    })
    targetClear.resolve()
    await waitFor(() =>
      expect(
        controller.result.current.latestChatSessions.some(
          row => row.agentRef === X && row.id === CHAT
        )
      ).toBe(false)
    )
    repaint()
    expect(
      app.nav.container.querySelector(
        '[data-testid="latest-session-row"][data-agent-ref="agent-x"][data-chat-id="chat-a"]'
      )
    ).toBeNull()
    expect(app.hasUnreadBadge(Y, CHAT)).toBe(true)
    expect(await diskUnread(bridge, Y, CHAT)).toBe(true)
  } finally {
    targetClear.resolve()
    app.nav.unmount()
    controller.unmount()
  }
})

it('opening from Latest a chat of another agent wins over that agent list read sampled before the clear', async () => {
  const bridge = installMockClerum()
  await bridge.chat.create(X, CHAT)
  await bridge.chat.create(Y, CHAT)
  await bridge.chat.markUnreadTerminal(Y, CHAT)
  bridge.chat.clearUnreadTerminal.mockClear()
  const defaultGetIndex = bridge.chat.getIndex.getMockImplementation()!
  const held: { read: { sample: Promise<ChatIndex>; release: () => void } | null } = {
    read: null,
  }
  let armed = false
  bridge.chat.getIndex.mockImplementation((agentRef: string) => {
    if (!armed || agentRef !== Y) return defaultGetIndex(agentRef)
    armed = false
    // The facade's read samples the index now and answers later.
    const sample = defaultGetIndex(agentRef) as Promise<ChatIndex>
    const answer = deferred<void>()
    held.read = { sample, release: () => answer.resolve() }
    return answer.promise.then(() => sample)
  })

  const { controller, app, repaint } = mount(bridge)
  try {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(2))
    await waitFor(() => expect(latestUnread(controller, Y, CHAT)).toBe(true))

    armed = true
    controller.rerender({ selectedAgent: Y })
    await waitFor(() => expect(held.read).not.toBeNull())
    expect((await held.read!.sample).chats.find(chat => chat.id === CHAT)?.unreadTerminal).toBe(
      true
    )
    await app.open(Y, CHAT)
    await waitFor(() => expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(Y, CHAT))
    await waitFor(async () => expect(await diskUnread(bridge, Y, CHAT)).toBe(false))
    await act(async () => {
      held.read!.release()
    })
    await waitFor(() => expect(bridge.chat.getIndex.mock.results.length).toBeGreaterThan(0))
    await act(async () => {
      await Promise.resolve()
    })

    expect(latestUnread(controller, Y, CHAT)).toBe(false)
    repaint()
    expect(app.hasUnreadBadge(Y, CHAT)).toBe(false)
  } finally {
    held.read?.release()
    app.nav.unmount()
    controller.unmount()
  }
})

for (const order of ['first-then-second', 'second-then-first'] as const) {
  it(`an opening of a flagged chat whose two clears main rejects before writing (${order}) keeps the badge`, async () => {
    const bridge = installMockClerum()
    const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()!
    const rejections: Array<(error: Error) => void> = []
    let rejectTarget = false
    bridge.chat.clearUnreadTerminal.mockImplementation((agent: string, id: string) => {
      if (!rejectTarget || agent !== X || id !== CHAT) return defaultClear(agent, id)
      return new Promise<void>((_, reject) => {
        rejections.push(reject)
      })
    })
    bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
    await bridge.chat.create(X, CHAT)
    await bridge.chat.create(X, LATER)
    await bridge.chat.create(Y, CHAT)

    const { controller, app, repaint } = mount(bridge)
    try {
      await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(3))
      await app.open(X, CHAT)
      await act(async () => {
        await controller.result.current.handleSendAgentMessage('fixture request')
      })
      await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
      await app.open(X, LATER)
      await act(async () => {
        bridge.emitTaskProgress('fixture-completion', terminal)
      })
      await waitFor(async () => expect(await diskUnread(bridge, X, CHAT)).toBe(true))
      await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(true))
      bridge.chat.clearUnreadTerminal.mockClear()

      // The store is unbound: main rejects both clears before writing.
      rejectTarget = true
      await app.open(X, CHAT)
      await waitFor(() => expect(rejections).toHaveLength(2))
      expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledTimes(2)
      expect(latestUnread(controller, X, CHAT)).toBe(false)
      const rejectionOrder = order === 'first-then-second' ? [0, 1] : [1, 0]
      for (const which of rejectionOrder) {
        await act(async () => {
          rejections[which]!(new Error('Not authenticated'))
        })
      }

      await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(true))
      expect(await diskUnread(bridge, X, CHAT)).toBe(true)
      repaint()
      expect(app.hasUnreadBadge(X, CHAT)).toBe(true)
    } finally {
      for (const reject of rejections) reject(new Error('teardown'))
      app.nav.unmount()
      controller.unmount()
    }
  })
}

it("a list read retried after a rejection takes the disk's terminal written in between", async () => {
  const bridge = installMockClerum()
  bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
  await bridge.chat.create(X, CHAT)
  await bridge.chat.create(X, LATER)
  await bridge.chat.create(Y, CHAT)
  const defaultGetIndex = bridge.chat.getIndex.getMockImplementation()!
  const reads = { rejectNextOfX: false, ofXSinceArmed: 0 }
  bridge.chat.getIndex.mockImplementation((agentRef: string) => {
    if (agentRef === X) reads.ofXSinceArmed++
    if (agentRef === X && reads.rejectNextOfX) {
      reads.rejectNextOfX = false
      // A rebind of the store in main: the first attempt is refused.
      return Promise.reject(new Error('Not authenticated'))
    }
    return defaultGetIndex(agentRef)
  })

  const { controller, app } = mount(bridge)
  try {
    await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(3))
    await app.open(X, CHAT)
    await act(async () => {
      await controller.result.current.handleSendAgentMessage('fixture request')
    })
    await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
    await app.open(X, LATER)
    controller.rerender({ selectedAgent: Y })
    await waitFor(() => expect(bridge.chat.getIndex).toHaveBeenCalledWith(Y))
    await waitFor(() => expect(controller.result.current.chatListLoading).toBe(false))

    reads.rejectNextOfX = true
    reads.ofXSinceArmed = 0
    controller.rerender({ selectedAgent: X })
    await waitFor(() => expect(reads.rejectNextOfX).toBe(false))
    // The terminal lands during the retry's backoff.
    await act(async () => {
      bridge.emitTaskProgress('fixture-completion', terminal)
    })
    await waitFor(async () => expect(await diskUnread(bridge, X, CHAT)).toBe(true))
    await waitFor(() => expect(reads.ofXSinceArmed).toBeGreaterThanOrEqual(2))
    const onDisk = (await bridge.readIndex(X)).chats.find(chat => chat.id === CHAT)
    expect(onDisk?.lastTerminalAt).toBeTruthy()

    await waitFor(() =>
      expect(
        controller.result.current.latestChatSessions.find(
          row => row.agentRef === X && row.id === CHAT
        )?.lastTerminalAt
      ).toBe(onDisk?.lastTerminalAt)
    )
    expect(latestUnread(controller, X, CHAT)).toBe(true)
    expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledTimes(1)
  } finally {
    app.nav.unmount()
    controller.unmount()
  }
})

/**
 * The list follows each disk write of the flag through the promise the
 * controller hands to the engine: a write main refuses brings the disk's flag
 * back, but only once no other write of the flag is unanswered. Each handoff
 * has a scenario that turns red when it hands the engine anything but the real
 * write: the mark and the cold-start clear when refused, each clear of a
 * flagged chat while it is the one still unanswered.
 */
describe('a refused write of the flag brings back what the disk holds', () => {
  it('the mark of a hidden terminal', async () => {
    const bridge = installMockClerum()
    const refuseMark = deferred<void>()
    const defaultMark = bridge.chat.markUnreadTerminal.getMockImplementation()!
    bridge.chat.markUnreadTerminal.mockImplementation((agent: string, id: string) => {
      if (agent !== X || id !== CHAT) return defaultMark(agent, id)
      // Main refuses before writing: the store was unbound in between.
      return refuseMark.promise.then(() => Promise.reject(new Error('Not authenticated')))
    })
    bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
    await bridge.chat.create(X, CHAT)
    await bridge.chat.create(X, LATER)

    const { controller, app, repaint } = mount(bridge)
    try {
      await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(2))
      await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
      await app.open(X, CHAT)
      await act(async () => {
        await controller.result.current.handleSendAgentMessage('fixture request')
      })
      await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
      await app.open(X, LATER)
      await act(async () => {
        bridge.emitTaskProgress('fixture-completion', terminal)
      })
      await waitFor(() => expect(bridge.chat.markUnreadTerminal).toHaveBeenCalledWith(X, CHAT))
      await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(true))

      await act(async () => {
        refuseMark.resolve()
      })
      await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(false))
      expect(await diskUnread(bridge, X, CHAT)).toBe(false)
      repaint()
      expect(app.hasUnreadBadge(X, CHAT)).toBe(false)
    } finally {
      refuseMark.resolve()
      app.nav.unmount()
      controller.unmount()
    }
  })

  it('the clear of an opening on a cold start (only the unconditional clear runs)', async () => {
    const bridge = installMockClerum()
    const refuseClear = deferred<void>()
    const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()!
    await bridge.chat.create(X, CHAT)
    await bridge.chat.markUnreadTerminal(X, CHAT)
    bridge.chat.clearUnreadTerminal.mockImplementation((agent: string, id: string) => {
      if (agent !== X || id !== CHAT) return defaultClear(agent, id)
      return refuseClear.promise.then(() => Promise.reject(new Error('Not authenticated')))
    })

    const { controller, app, repaint } = mount(bridge)
    try {
      await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(true))
      await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
      await app.open(X, CHAT)
      await waitFor(() => expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledWith(X, CHAT))
      // A fresh state machine has not flagged the chat: one clear, no effect.
      expect(bridge.chat.clearUnreadTerminal).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(false))

      await act(async () => {
        refuseClear.resolve()
      })
      await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(true))
      expect(await diskUnread(bridge, X, CHAT)).toBe(true)
      repaint()
      expect(app.hasUnreadBadge(X, CHAT)).toBe(true)
    } finally {
      refuseClear.resolve()
      app.nav.unmount()
      controller.unmount()
    }
  })

  for (const refused of ['state-machine', 'unconditional'] as const) {
    it(`an opening of a flagged chat: main refuses the ${refused} clear while the other one writes late`, async () => {
      const bridge = installMockClerum()
      const defaultClear = bridge.chat.clearUnreadTerminal.getMockImplementation()!
      const lateWrite = deferred<void>()
      const refuse = deferred<void>()
      let armed = false
      let targetCalls = 0
      bridge.chat.clearUnreadTerminal.mockImplementation((agent: string, id: string) => {
        if (!armed || agent !== X || id !== CHAT) return defaultClear(agent, id)
        targetCalls++
        // The opening dispatches CHAT_OPENED (whose effect clears) first, then
        // the unconditional clear.
        const isRefused = (targetCalls === 1) === (refused === 'state-machine')
        if (isRefused) {
          return refuse.promise.then(() => Promise.reject(new Error('Not authenticated')))
        }
        return lateWrite.promise.then(() => defaultClear(agent, id))
      })
      bridge.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'fixture-completion' })
      await bridge.chat.create(X, CHAT)
      await bridge.chat.create(X, LATER)

      const { controller, app, repaint } = mount(bridge)
      try {
        await waitFor(() => expect(controller.result.current.latestChatSessions).toHaveLength(2))
        await waitFor(() => expect(controller.result.current.latestChatSessionsLoading).toBe(false))
        await app.open(X, CHAT)
        await act(async () => {
          await controller.result.current.handleSendAgentMessage('fixture request')
        })
        await waitFor(() => expect(bridge.hasProgressHandler('fixture-completion')).toBe(true))
        await app.open(X, LATER)
        await act(async () => {
          bridge.emitTaskProgress('fixture-completion', terminal)
        })
        await waitFor(async () => expect(await diskUnread(bridge, X, CHAT)).toBe(true))
        await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(true))

        armed = true
        await app.open(X, CHAT)
        await waitFor(() => expect(targetCalls).toBe(2))
        await waitFor(() => expect(latestUnread(controller, X, CHAT)).toBe(false))
        // Main refuses one clear while the other has not written yet.
        await act(async () => {
          refuse.resolve()
          await new Promise(resolve => setTimeout(resolve, 50))
        })
        await act(async () => {
          lateWrite.resolve()
        })
        await waitFor(async () => expect(await diskUnread(bridge, X, CHAT)).toBe(false))
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 50))
        })

        expect(latestUnread(controller, X, CHAT)).toBe(false)
        repaint()
        expect(app.hasUnreadBadge(X, CHAT)).toBe(false)
      } finally {
        refuse.resolve()
        lateWrite.resolve()
        app.nav.unmount()
        controller.unmount()
      }
    })
  }
})
