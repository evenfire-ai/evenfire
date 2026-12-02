import { BaseSequencer } from 'vitest/node'
import type { TestSpecification } from 'vitest/node'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { assignFilesToShards } from './durationShards'

const timingsPath = path.resolve(__dirname, 'shard-timings.json')

/**
 * Replaces Vitest's path-hash shard split, which can put the slowest files on
 * one runner, with a split balanced by measured per-file duration. A missing
 * or malformed timings file throws: a silent empty fallback would unbalance
 * the shards without any signal.
 */
export class DurationShardSequencer extends BaseSequencer {
  async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shardConfig = this.ctx.config.shard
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
    const root = this.ctx.config.root
    const relativeOf = (spec: TestSpecification): string =>
      path.relative(root, spec.moduleId).split(path.sep).join('/')
    const byRelative = new Map(files.map(spec => [relativeOf(spec), spec]))
    const assigned =
      assignFilesToShards([...byRelative.keys()], parsed.files, count)[index - 1] ?? []
    return assigned.map(file => byRelative.get(file)!)
  }
}
