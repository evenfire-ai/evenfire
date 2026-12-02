import { expect, it } from 'vitest'

// PR #1758 negative case, reverted in the next commit: every test passes, but
// the file leaves an unhandled rejection. Vitest exits non-zero, so
// `Build / test / typecheck (mcp-host)` must go red.
it('passes while leaving an unhandled rejection', async () => {
  void Promise.reject(new Error('PR #1758 negative case: deliberate unhandled rejection'))
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(true).toBe(true)
})
