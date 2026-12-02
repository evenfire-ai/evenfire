import { describe, expect, it } from 'vitest'

// PR #1758 negative case, reverted in the next commit: one failing test in one
// control-api shard must turn only `Build / test / typecheck (control-api)` red.
describe('PR #1758 negative case', () => {
  it('fails on purpose in one control-api shard', () => {
    expect('shard failure').toBe('no failure')
  })
})
