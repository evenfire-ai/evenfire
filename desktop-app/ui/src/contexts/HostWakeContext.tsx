import { type ReactNode, createContext, useContext, useSyncExternalStore } from 'react'
import type { HostWakePhase, HostWakeStore } from '@lib/hostWakeStore'

const HostWakeContext = createContext<HostWakeStore | null>(null)

export function HostWakeProvider({
  store,
  children,
}: {
  store: HostWakeStore
  children: ReactNode
}) {
  return <HostWakeContext.Provider value={store}>{children}</HostWakeContext.Provider>
}

const subscribeNothing = () => () => undefined

/**
 * The wake phase of one host, re-read on every store write. Without a provider
 * (isolated component tests) every host reads as `idle`.
 */
export function useHostWakePhase(agentRef: string | null | undefined): HostWakePhase {
  const store = useContext(HostWakeContext)
  return useSyncExternalStore(store?.subscribe ?? subscribeNothing, () =>
    store && agentRef ? store.hostWakePhase(agentRef) : 'idle'
  )
}
