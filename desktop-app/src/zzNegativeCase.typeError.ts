// PR #1758 negative case, reverted in the next commit: a type error that only
// the once-per-service steps on desktop-app shard 1 (Build, tsc --noEmit) see.
// `Build / test / typecheck (desktop-app)` must go red.
export const negativeCase: number = 'PR #1758 negative case'
