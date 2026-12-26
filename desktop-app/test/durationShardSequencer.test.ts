import { describe, expect, it } from 'vitest'
import { BaseSequencer } from 'vitest/node'
import type { TestSpecification, Vitest } from 'vitest/node'
import path from 'node:path'
import { durationShardSequencer } from '../../scripts/testing/durationShardSequencer'

const ROOT = '/work/desktop-app'

// shard() reads only the shard config, the root and each spec's moduleId.
const sequencer = (index: number, count: number, firstShardExtraSeconds = 0) => {
  const DurationShardSequencer = durationShardSequencer(BaseSequencer, {
    timingsPath: path.resolve(__dirname, '../testSupport/shard-timings.json'),
    firstShardExtraSeconds,
  })
  return new DurationShardSequencer({
    config: { shard: { index, count }, root: ROOT },
  } as unknown as Vitest)
}

const spec = (relative: string): TestSpecification =>
  ({ moduleId: `${ROOT}/${relative}` }) as unknown as TestSpecification

const moduleIds = (specs: TestSpecification[]): string[] => specs.map(s => s.moduleId)

describe('DurationShardSequencer', () => {
  it('splits distinct paths so each runs in exactly one shard', async () => {
    const files = [spec('a.test.ts'), spec('b.test.ts')]
    const first = await sequencer(1, 2).shard(files)
    const second = await sequencer(2, 2).shard(files)
    expect(first).toHaveLength(1)
    expect([...moduleIds(first), ...moduleIds(second)].sort()).toEqual([
      `${ROOT}/a.test.ts`,
      `${ROOT}/b.test.ts`,
    ])
  })

  it('gives shard 1 fewer files when it has extra steps to run', async () => {
    const files = [spec('a.test.ts'), spec('b.test.ts')]
    expect(await sequencer(1, 2, 1000).shard(files)).toEqual([])
    expect(moduleIds(await sequencer(2, 2, 1000).shard(files)).sort()).toEqual(
      moduleIds(files).sort()
    )
  })

  it('throws when two specs share one relative path', async () => {
    const files = [spec('a.test.ts'), spec('a.test.ts'), spec('b.test.ts')]
    await expect(sequencer(1, 2).shard(files)).rejects.toThrow(
      'a.test.ts resolves to more than one test specification'
    )
  })

  it('throws on a shard index outside the split', async () => {
    const files = [spec('a.test.ts'), spec('b.test.ts')]
    await expect(sequencer(3, 2).shard(files)).rejects.toThrow(
      '--shard=3/2: the split produced 2 shards'
    )
  })
})
