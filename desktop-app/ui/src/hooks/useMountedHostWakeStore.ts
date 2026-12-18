import { useEffect, useState } from 'react'
import { type HostWakeStore, type HostWakeStoreDeps, createHostWakeStore } from '@lib/hostWakeStore'

const disposedStores = new WeakSet<HostWakeStore>()

/**
 * One wake store per mount. Unmounting disposes it (timers cancelled, late
 * answers fenced), and a remount — StrictMode replays effects on the same
 * instance — replaces the disposed store with a fresh one instead of reusing it.
 * `deps` are read once per store: pass functions that are stable for the mount.
 */
export function useMountedHostWakeStore(deps: HostWakeStoreDeps): HostWakeStore {
  const [store, setStore] = useState(() => createHostWakeStore(deps))
  useEffect(() => {
    if (disposedStores.has(store)) {
      setStore(createHostWakeStore(deps))
      return
    }
    return () => {
      disposedStores.add(store)
      store.dispose()
    }
    // `deps` is mount-stable by contract; re-creating the store on a new deps
    // object would drop every host's wake state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store])
  return store
}
