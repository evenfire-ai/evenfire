import { useEffect, useState } from 'react'
import { type CatalogFeeds, createCatalogFeeds } from './catalogFeeds'
import type { CatalogFeedsDeps } from './catalogFeeds.types'

const disposedEngines = new WeakSet<CatalogFeeds>()

/**
 * One catalog feeds engine per mount. Unmounting disposes it, and disposal is
 * terminal: a remount (StrictMode replays effects on the same instance) gets a
 * fresh engine instead of a disposed one that would ignore every call.
 * `deps` are read once per engine: pass functions that are stable for the mount.
 */
export function useMountedCatalogFeeds(deps: CatalogFeedsDeps): CatalogFeeds {
  const [feeds, setFeeds] = useState(() => createCatalogFeeds(deps))
  useEffect(() => {
    if (disposedEngines.has(feeds)) {
      setFeeds(createCatalogFeeds(deps))
      return
    }
    return () => {
      disposedEngines.add(feeds)
      feeds.dispose()
    }
    // `deps` is mount-stable by contract; a new engine per deps object would
    // drop every feed and its requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feeds])
  return feeds
}
