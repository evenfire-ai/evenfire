/**
 * The renderer's hide batch size. Main refuses a larger batch instead of
 * splitting it: the renderer acknowledges each batch it sent as one unit.
 * Kept free of imports so the IPC layer can read it without the config graph.
 */
export const CATALOG_HIDE_BATCH_MAX = 100

/** Length in code points, the unit the session catalog contract bounds chat ids in. */
export function codePointLength(value: string): number {
  let count = 0
  for (const _ of value) count += 1
  return count
}
