import { describe, expect, it } from 'vitest'

// PR #1758 case, reverted in the next commit: fails on a run's first attempt
// only. After `gh run rerun --failed`, the re-run shard passes and
// `Build / test / typecheck (control-api)` must turn green using the other
// shards' first-attempt reports.
describe('PR #1758 re-run case', () => {
  it('fails on the first run attempt only', () => {
    expect(process.env.GITHUB_RUN_ATTEMPT).not.toBe('1')
  })
})
