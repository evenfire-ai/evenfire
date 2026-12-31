import { AsyncLocalStorage } from 'node:async_hooks'

// Writes to Kubernetes for an administrator with a member account have a time limit.
// kubernetesClient.ts applies it.

/**
 * Kubernetes did not answer a write in time. It may have happened all the same, so
 * nothing sends it again and nothing treats it as a write that failed.
 */
export class KubernetesWriteUnknownError extends Error {
  readonly status = 504
  readonly code = 'kubernetes_write_unknown'

  constructor() {
    super('kubernetes_write_unknown')
    this.name = 'KubernetesWriteUnknownError'
  }
}

/** Gives the limit in milliseconds for a write that is sent now, or nothing. */
type WriteLimit = () => number | undefined

const current = new AsyncLocalStorage<WriteLimit>()

/**
 * Runs the handler of an administrator's route. `limit` is asked at each write,
 * because some routes look for their session themselves.
 */
export function withAdminWriteLimit<T>(limit: WriteLimit, work: () => T): T {
  return current.run(limit, work)
}

/**
 * All writes in `work` share `longest` milliseconds, counted from the last `restart`,
 * and each one keeps the limit from outside. Without that limit there stays none.
 */
export function withSharedAdminWriteLimit<T>(
  longest: () => number,
  work: (restart: () => void) => T
): T {
  const outer = current.getStore()
  let since = performance.now()
  const restart = () => {
    since = performance.now()
  }
  return current.run(
    () => {
      const ms = outer?.()
      if (ms === undefined) return undefined
      return Math.min(ms, Math.floor(since + longest() - performance.now()))
    },
    () => work(restart)
  )
}

/**
 * Aborts when a write that is sent now has to give up. Aborted from the start: the
 * writes before it have used up the time. Nothing: there is no limit.
 */
export function adminWriteDeadline(): AbortSignal | undefined {
  const ms = current.getStore()?.()
  if (ms === undefined) return undefined
  return ms > 0 ? AbortSignal.timeout(ms) : AbortSignal.abort()
}
