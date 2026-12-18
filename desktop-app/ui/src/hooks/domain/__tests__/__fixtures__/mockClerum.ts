import { type Mock, inject, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { ChatStore } from '../../../../../../src/chatStore'
import type {
  ChatDeleteFence,
  ChatIndex,
  ChatMessage,
  ReplaceChatMessagesOptions,
  WakeHostResult,
} from '../../../../../../src/types'
import { WAKE_ANSWER_NOT_STATELESS } from './ipcErrors'
import type {} from './mockClerumStoreRoot'

/**
 * D.0 characterization fixture — installs a fake `window.clerum` bridge.
 *
 * Deviation from D0 plan §5.2: instead of `vi.mock('../../useChatStore')`, we
 * inject `window.clerum.{chat,rpc}` directly (the established repo pattern, see
 * `useAppController.test.tsx`). `useChatStore` is a thin wrapper over
 * `window.clerum.chat.*` / `window.clerum.rpc.*`, so this exercises the real
 * hook code path and keeps the suite consistent with the rest of the repo.
 *
 * R1-M11: the transcript writes and reads (`create`, `delete`, `loadMessages`,
 * `appendMessages`, `upsertMessages`, `removeMessages`) delegate to a real
 * `ChatStore` on a per-install directory under the run's temporary root, so
 * suites observe the
 * merge, delete tombstone and paging behavior the IPC handlers run in
 * production. They stay `vi.fn` wrappers, so call assertions and per-test
 * overrides keep working. `uninstallMockClerum` removes the bridge; the global
 * setup in `mockClerumStoreRoot.ts` removes the store directories after the
 * run, allowing in-flight writes to finish before cleanup.
 */

type Handler = (event: unknown) => void
// `ReturnType<typeof vi.fn>` resolves to `Mock<Procedure | Constructable>`, and
// that union does not satisfy `(...args: any) => any`. Callers here write
// `Awaited<ReturnType<typeof clerum.rpc.loadSessionMessages>>` to name a bridge
// result type, which needs a member that is a call signature and nothing else.
type Fn = Mock<(...args: any[]) => any>

interface ChatMock {
  list: Fn
  create: Fn
  rename: Fn
  getBindingGeneration: Fn
  captureDeleteFence: Fn
  delete: Fn
  loadMessages: Fn
  appendMessages: Fn
  upsertMessages: Fn
  removeMessages: Fn
  replaceMessages: Fn
  markUnreadTerminal: Fn
  clearUnreadTerminal: Fn
  getLastActive: Fn
  setLastActive: Fn
  getIndex: Fn
  reconcileServerSessions: Fn
  dismissOnboarding: Fn
}

interface RpcMock {
  invokeHostMessage: Fn
  setHostModel: Fn
  getTaskResult: Fn
  listSessions: Fn
  loadSessionMessages: Fn
  renameSession: Fn
  getContextBreakdown: Fn
  cancelTask: Fn
  subscribeHostActivity: Fn
  subscribeTaskProgress: Fn
  subscribeHostStatus: Fn
  wakeHost: Fn
  invalidateWake: Fn
  getHostStatus: Fn
}

export interface MockClerum {
  chat: ChatMock
  rpc: RpcMock
  /** Fire a task-progress SSE event to the handler registered for `taskId`. */
  emitTaskProgress: (taskId: string, event: unknown) => void
  /** Fire a host-activity SSE event to the handler registered for `hostRef`. */
  emitActivity: (hostRef: string, event: unknown) => void
  /** True once a progress handler exists for `taskId`. */
  hasProgressHandler: (taskId: string) => boolean
  /** True once an activity handler exists for `hostRef`. */
  hasActivityHandler: (hostRef: string) => boolean
  /** What the real store holds for one chat, read straight from it. */
  persistedMessages: (agentRef: string, chatId: string) => Promise<Array<Record<string, unknown>>>
  /** The index a real ChatStore read produces for one agent. */
  readIndex: (agentRef: string) => Promise<ChatIndex>
  /** Persist selection through the same producer used by chat:setLastActive. */
  persistLastActive: (agentRef: string, chatId: string) => Promise<void>
  /**
   * The real store's replaceMessages. The bridge's own `chat.replaceMessages`
   * is a no-op; a test that needs a reconcile's write points it here.
   */
  replaceStoredMessages: (
    agentRef: string,
    chatId: string,
    messages: ChatMessage[],
    options?: ReplaceChatMessagesOptions
  ) => Promise<void>
}

export function installMockClerum(): MockClerum {
  const progressHandlers = new Map<string, Handler>()
  const activityHandlers = new Map<string, Handler>()
  const root = inject('mockClerumStoreRoot')
  if (!root) {
    throw new Error(
      'mockClerum needs the mockClerumStoreRoot global setup; add it to the vitest globalSetup list'
    )
  }
  const storeDir = mkdtempSync(join(root, 'store-'))
  const store = new ChatStore(storeDir)

  const chat = {
    list: vi.fn(async () => []),
    create: vi.fn((agentRef: string, chatId: string) => store.createChat(agentRef, chatId)),
    rename: vi.fn(async () => undefined),
    getBindingGeneration: vi.fn(async () => 1),
    captureDeleteFence: vi.fn(async (authorityScope: unknown) => ({
      version: 1,
      authorityScope,
      bindingGeneration: 1,
      sessionGeneration: 1,
    })),
    // `chat:delete` hands the fence's scope to the store once main has matched
    // it against the current authority; the store holds that same scope.
    delete: vi.fn((agentRef: string, chatId: string, fence: ChatDeleteFence) => {
      store.setAuthorityScope(fence.authorityScope)
      return store.deleteChat(agentRef, chatId, fence.authorityScope)
    }),
    loadMessages: vi.fn((agentRef: string, chatId: string, limit?: number, offset?: number) =>
      store.loadMessages(agentRef, chatId, limit, offset)
    ),
    appendMessages: vi.fn((agentRef: string, chatId: string, messages: ChatMessage[]) =>
      store.appendMessages(agentRef, chatId, messages)
    ),
    upsertMessages: vi.fn((agentRef: string, chatId: string, messages: ChatMessage[]) =>
      store.upsertMessages(agentRef, chatId, messages)
    ),
    removeMessages: vi.fn((agentRef: string, chatId: string, messageIds: string[]) =>
      store.removeMessages(agentRef, chatId, messageIds)
    ),
    replaceMessages: vi.fn(async () => undefined),
    markUnreadTerminal: vi.fn((agentRef: string, chatId: string) =>
      store.markUnreadTerminal(agentRef, chatId)
    ),
    clearUnreadTerminal: vi.fn((agentRef: string, chatId: string) =>
      store.clearUnreadTerminal(agentRef, chatId)
    ),
    getLastActive: vi.fn(async () => null),
    setLastActive: vi.fn(async () => undefined),
    getIndex: vi.fn((agentRef: string) => store.getIndex(agentRef)),
    reconcileServerSessions: vi.fn(async () => 0),
    dismissOnboarding: vi.fn(async () => undefined),
  }

  const rpc = {
    invokeHostMessage: vi.fn(async () => ({ taskId: 'task-default' })),
    // Accepts every write with the `SetHostModelResult` shape the bridge returns.
    setHostModel: vi.fn(async (_hostRef: string, _chatId: string, model: string) => ({
      effective: 'next-task' as const,
      provider: 'mock',
      model,
      modelSelectionRevision: 1,
    })),
    getTaskResult: vi.fn(async () => ({ response: 'ok' })),
    listSessions: vi.fn(async () => ({ items: [] })),
    loadSessionMessages: vi.fn(async () => ({ agent: '', chatId: '', turns: [] })),
    renameSession: vi.fn(
      async (_hostRef: string, _agent: string, _chatId: string, title: string) => ({
        title,
      })
    ),
    getContextBreakdown: vi.fn(async () => ({ breakdown: null })),
    cancelTask: vi.fn(async () => undefined),
    // An always-on host by default: opening a chat asks for a wake, and this
    // answer arms nothing, so suites that do not exercise the wake keep their
    // pre-wake behaviour. Wake suites override it.
    wakeHost: vi.fn(async (): Promise<WakeHostResult> => WAKE_ANSWER_NOT_STATELESS),
    invalidateWake: vi.fn(async () => undefined),
    // A reachable host: the wake-free status probe answers 200.
    getHostStatus: vi.fn(async () => ({ hostRef: '', state: 'ready' })),
    subscribeHostActivity: vi.fn(
      async (hostRef: string, _hostRefs: string[] | undefined, onEvent: Handler) => {
        activityHandlers.set(hostRef, onEvent)
        return async () => {
          activityHandlers.delete(hostRef)
        }
      }
    ),
    subscribeTaskProgress: vi.fn(async (_hostRef: string, taskId: string, onEvent: Handler) => {
      progressHandlers.set(taskId, onEvent)
      return async () => {
        progressHandlers.delete(taskId)
      }
    }),
    subscribeHostStatus: vi.fn(async () => async () => undefined),
  }

  const clerum = {
    chat,
    rpc,
    emitTaskProgress(taskId: string, event: unknown) {
      const handler = progressHandlers.get(taskId)
      if (!handler) throw new Error(`No task-progress handler registered for taskId="${taskId}"`)
      handler(event)
    },
    emitActivity(hostRef: string, event: unknown) {
      const handler = activityHandlers.get(hostRef)
      if (!handler) throw new Error(`No host-activity handler registered for hostRef="${hostRef}"`)
      handler(event)
    },
    hasProgressHandler: (taskId: string) => progressHandlers.has(taskId),
    hasActivityHandler: (hostRef: string) => activityHandlers.has(hostRef),
    persistedMessages: async (agentRef: string, chatId: string) =>
      (await store.loadMessages(agentRef, chatId)) as unknown as Array<Record<string, unknown>>,
    readIndex: (agentRef: string) => store.getIndex(agentRef),
    persistLastActive: (agentRef: string, chatId: string) =>
      store.setLastActiveChatId(agentRef, chatId),
    replaceStoredMessages: (
      agentRef: string,
      chatId: string,
      messages: ChatMessage[],
      options?: ReplaceChatMessagesOptions
    ) => store.replaceMessages(agentRef, chatId, messages, options),
  }

  Object.defineProperty(window, 'clerum', {
    configurable: true,
    writable: true,
    value: clerum,
  })

  return clerum as unknown as MockClerum
}

export function uninstallMockClerum(): void {
  delete (window as { clerum?: unknown }).clerum
}
