import { readFileSync } from 'node:fs'
import path from 'node:path'
import { assignFilesToShards } from './durationShards'

interface Spec {
  moduleId: string
}

interface SequencerContext {
  ctx: { config: { root: string; shard?: { index: number; count: number } } }
}

/**
 * Replaces Vitest's path-hash shard split, which can put the slowest files on
 * one runner, with a split balanced by measured per-file duration. A missing
 * or malformed timings file throws: a silent empty fallback would unbalance
 * the shards without any signal.
 *
 * The package passes its own Vitest `BaseSequencer`: this file lives outside
 * every package, so it cannot resolve `vitest` itself.
 */
export function durationShardSequencer<Base extends new (...args: any[]) => object>(
  BaseSequencer: Base,
  { timingsPath, firstShardExtraSeconds }: { timingsPath: string; firstShardExtraSeconds: number }
) {
  return class DurationShardSequencer extends BaseSequencer {
    async shard<T extends Spec>(files: T[]): Promise<T[]> {
      const { config } = (this as unknown as SequencerContext).ctx
      const shardConfig = config.shard
      if (!shardConfig) return files
      const { index, count } = shardConfig
      if (count > files.length) {
        throw new Error(
          `--shard <count> must be a smaller than count of test files. Resolved ${files.length} test files for --shard=${index}/${count}`
        )
      }
      const parsed = JSON.parse(readFileSync(timingsPath, 'utf8')) as {
        files?: Record<string, number>
      }
      if (!parsed.files || typeof parsed.files !== 'object') {
        throw new Error(`${timingsPath} has no "files" object`)
      }
      const relativeOf = (spec: T): string =>
        path.relative(config.root, spec.moduleId).split(path.sep).join('/')
      // The split is keyed by file path. Two specs for one path (for example the
      // same file in two Vitest projects) would collapse into one entry and the
      // other spec would run in no shard, so they throw instead.
      const byRelative = new Map<string, T>()
      for (const spec of files) {
        const relative = relativeOf(spec)
        if (byRelative.has(relative)) {
          throw new Error(
            `${relative} resolves to more than one test specification; the duration shard split needs one per file`
          )
        }
        byRelative.set(relative, spec)
      }
      const shards = assignFilesToShards(
        [...byRelative.keys()],
        parsed.files,
        count,
        firstShardExtraSeconds
      )
      const assigned = shards[index - 1]
      if (!assigned) {
        throw new Error(`--shard=${index}/${count}: the split produced ${shards.length} shards`)
      }
      return assigned.map(file => byRelative.get(file)!)
    }
  }
}
