/**
 * The drain gate of the session catalog (`catalogSync`): a publish backlog or
 * a running rebuild. Both are asked on every tick (the publisher also
 * publishes how long it has held), and each bounds its own hold.
 */
export interface CatalogHoldSource {
  wantsHold(now: number): boolean
}

export function catalogSyncHold(
  publisher: CatalogHoldSource | null,
  rebuilder: CatalogHoldSource | null,
  now: number
): boolean {
  const publishing = publisher?.wantsHold(now) ?? false
  const rebuilding = rebuilder?.wantsHold(now) ?? false
  return publishing || rebuilding
}
