import { sessionUnion } from '@lib/sessionUnion'

type VmLists = {
  selectedAgent: string | null
  chatList: ReadonlyArray<{ id: string; title: string }>
  latestChatSessions: ReadonlyArray<{ agentRef: string; id: string; title: string }>
}

/**
 * Makes a hand-built view model's `sessionUnion` follow its `chatList` (the
 * selected agent's feed) and `latestChatSessions` (`all`), through the
 * controller's own producer, also when a test reassigns either list later.
 * The union is cached per input so it keeps its identity between renders.
 */
export function deriveSessionUnion(vm: VmLists): void {
  let cache: { key: unknown[]; union: unknown[] } | null = null
  Object.defineProperty(vm, 'sessionUnion', {
    configurable: true,
    enumerable: true,
    get() {
      const key = [vm.chatList, vm.latestChatSessions, vm.selectedAgent]
      if (cache && cache.key.every((part, index) => part === key[index])) return cache.union
      const union = sessionUnion(
        vm.latestChatSessions.map(row => ({ ...row })),
        [vm.chatList.map(chat => ({ ...chat, agentRef: vm.selectedAgent ?? '' }))]
      )
      cache = { key, union }
      return union
    },
  })
}
