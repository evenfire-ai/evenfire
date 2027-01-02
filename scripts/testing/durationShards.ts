/**
 * Duration-aware split of test files across shards: greedy longest-first
 * assignment to the least loaded shard. Pure and deterministic, so every CI
 * runner computes the same split from the same inputs.
 */

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/**
 * @param files root-relative POSIX paths
 * @param timings seconds per root-relative path; entries for files that are
 *   not in `files` are ignored
 * @param count number of shards
 * @param firstShardExtraSeconds seconds shard 1 spends on steps no other shard
 *   runs (build, typecheck); it starts with that load. Ignored without timings.
 * @returns `count` arrays; every input file appears in exactly one
 */
export function assignFilesToShards(
  files: readonly string[],
  timings: Readonly<Record<string, number>>,
  count: number,
  firstShardExtraSeconds: number
): string[][] {
  const positive = Object.values(timings).some(seconds => seconds > 0)
  // Unlisted files weigh the median. With no positive timing, every file weighs 1 (round-robin).
  const fallback = median(Object.values(timings))
  const weight = (file: string): number => (positive ? (timings[file] ?? fallback) : 1)
  const ordered = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0))
  const loads: number[] = new Array<number>(count).fill(0)
  if (positive) loads[0] = firstShardExtraSeconds
  const out: string[][] = Array.from({ length: count }, () => [])
  for (const file of ordered) {
    let target = 0
    for (let i = 1; i < count; i += 1) {
      if (loads[i]! < loads[target]!) target = i
    }
    out[target]!.push(file)
    loads[target]! += weight(file)
  }
  return out
}
