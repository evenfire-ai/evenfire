import { useEffect } from 'react'

/**
 * Pages a catalog feed while its sentinel is on screen: `loadMore` whenever the
 * sentinel is visible and the feed can page. The observer does not notify again
 * while the sentinel stays visible, so the rule is re-evaluated on every change
 * of the feed (rows, chain, tail in flight, end of a rate-limit window), not
 * only on intersection: a page whose rows are all filtered out, a list shorter
 * than the viewport or a head that trims the table must keep paging.
 */
export function useCatalogAutoPaginate(
  feed: { canPaginate: boolean; loadMore: () => void } | null,
  sentinelVisible: boolean
): void {
  useEffect(() => {
    if (feed !== null && sentinelVisible && feed.canPaginate) feed.loadMore()
  }, [feed, sentinelVisible])
}
