import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { assignFilesToShards } from '../testSupport/durationShards'

const makeFiles = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `src/f${String(i).padStart(2, '0')}.test.ts`)

describe('assignFilesToShards', () => {
  it('every file lands in exactly one shard', () => {
    const files = makeFiles(10)
    const out = assignFilesToShards(files, {}, 3)
    expect(out).toHaveLength(3)
    const flat = out.flat()
    expect(new Set(flat).size).toBe(flat.length)
    expect([...flat].sort()).toEqual([...files].sort())
  })

  it('the slowest files are spread first', () => {
    const out = assignFilesToShards(['a', 'b', 'c', 'd'], { a: 100, b: 90, c: 1, d: 1 }, 2)
    const shardOf = (f: string) => out.findIndex(s => s.includes(f))
    expect(shardOf('a')).not.toBe(shardOf('b'))
  })

  it('files missing from the timings get the median weight', () => {
    const files = ['a', 'b', 'c', 'd', 'e']
    const out = assignFilesToShards(files, { a: 10, b: 20, c: 30 }, 2)
    const flat = out.flat()
    expect(flat).toHaveLength(5)
    expect(new Set(flat).size).toBe(5)
    // Median weight is 20, so d and e weigh 20: c(30)+e(20) vs b+d+a (20+20+10).
    expect(out.map(shard => [...shard].sort())).toEqual([
      ['c', 'e'],
      ['a', 'b', 'd'],
    ])
  })

  it('no positive timings still spreads files across shards', () => {
    const files = makeFiles(6)
    const allZero = Object.fromEntries(files.map(f => [f, 0]))
    for (const timings of [{}, allZero]) {
      // Every file weighs 1, so the files are dealt round-robin in path order.
      expect(assignFilesToShards(files, timings, 3)).toEqual([
        [files[0], files[3]],
        [files[1], files[4]],
        [files[2], files[5]],
      ])
    }
  })

  it('same inputs, same assignment', () => {
    const files = makeFiles(12)
    const timings = Object.fromEntries(files.map((f, i) => [f, (i * 7) % 5]))
    const first = assignFilesToShards(files, timings, 4)
    expect(assignFilesToShards(files, timings, 4)).toEqual(first)
    expect(assignFilesToShards([...files].reverse(), timings, 4)).toEqual(first)
  })

  it('a timings entry for a deleted file changes nothing about coverage', () => {
    const files = ['a.test.ts', 'b.test.ts', 'c.test.ts']
    const out = assignFilesToShards(files, { 'gone.test.ts': 999, 'a.test.ts': 5 }, 2)
    expect([...out.flat()].sort()).toEqual(files)
  })

  it('count 1 returns all files', () => {
    const files = makeFiles(4)
    expect(assignFilesToShards(files, {}, 1)).toEqual([[...files].sort()])
  })

  it('bootstrap timings balance the real suite', () => {
    const parsed = JSON.parse(
      readFileSync(path.resolve(__dirname, '../testSupport/shard-timings.json'), 'utf8')
    ) as { files: Record<string, number> }
    const files = Object.keys(parsed.files)
    const out = assignFilesToShards(files, parsed.files, 4)
    const sums = out.map(s => s.reduce((t, f) => t + parsed.files[f]!, 0))
    expect(Math.max(...sums)).toBeLessThanOrEqual(Math.min(...sums) * 1.1)
  })
})
