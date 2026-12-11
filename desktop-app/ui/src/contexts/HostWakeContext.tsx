import {
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from 'react'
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

/**
 * Calls `onAlive` on every accepted proof of life of `agentRef`. Without a
 * provider (isolated component tests) it never fires.
 */
export function useOnHostAlive(agentRef: string | null | undefined, onAlive: () => void): void {
  const store = useContext(HostWakeContext)
  const onAliveRef = useRef(onAlive)
  onAliveRef.current = onAlive
  useEffect(() => {
    if (!store || !agentRef) return
    return store.subscribeHostAlive(aliveRef => {
      if (aliveRef === agentRef) onAliveRef.current()
    })
  }, [store, agentRef])
}
