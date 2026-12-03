import { expect, it } from 'vitest'

// PR #1758 case, reverted in the next commit: a test file the timings file does
// not know, while the timings file also names a deleted file and lacks an
// existing one. desktop-app must stay green with every file run exactly once.
it('runs although the timings file does not list it', () => {
  expect(true).toBe(true)
})
