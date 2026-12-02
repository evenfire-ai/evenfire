import { it } from 'vitest'

// PR #1758 negative case, reverted in the next commit: kill the Vitest main
// process (this fork's parent) mid-run, before any report is written. The
// shard's upload then finds no report and `Build / test / typecheck
// (desktop-app)` must go red.
it('kills the Vitest main process', () => {
  process.kill(process.ppid, 'SIGKILL')
})
