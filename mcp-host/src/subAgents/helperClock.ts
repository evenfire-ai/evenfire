/**
 * A running-time limit for one helper that can be paused while the helper waits
 * on a person's approval card. Paused time does not count against the limit.
 * When the limit passes, `signal` aborts with a `TimeoutError` DOMException,
 * the same reason `AbortSignal.timeout` produces.
 */
export interface HelperClock {
  readonly signal: AbortSignal
  pause(): void
  resume(): void
  dispose(): void
}

export function createHelperClock(limitMs: number): HelperClock {
  const controller = new AbortController()
  let remainingMs = limitMs
  let timer: ReturnType<typeof setTimeout> | undefined
  let startedAt = 0
  let disposed = false

  const start = (): void => {
    startedAt = Date.now()
    timer = setTimeout(() => {
      timer = undefined
      remainingMs = 0
      controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
    }, remainingMs)
    ;(timer as { unref?: () => void }).unref?.()
  }

  start()

  return {
    signal: controller.signal,
    pause() {
      if (disposed || controller.signal.aborted || timer === undefined) return
      clearTimeout(timer)
      timer = undefined
      remainingMs = Math.max(0, remainingMs - (Date.now() - startedAt))
    },
    resume() {
      if (disposed || controller.signal.aborted || timer !== undefined) return
      start()
    },
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
  }
}
