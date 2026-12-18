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
  /**
   * The helper's running time so far, in milliseconds: the time the clock ran,
   * without the paused time. It stops growing when the clock is paused, when
   * the limit passes and when the clock is disposed, and it never passes the
   * limit: a limit timer that fires late does not add its delay.
   */
  runningMs(): number
}

export function createHelperClock(limitMs: number): HelperClock {
  const controller = new AbortController()
  let remainingMs = limitMs
  let timer: ReturnType<typeof setTimeout> | undefined
  let startedAt = 0
  // The running time of the stretches that have ended.
  let ranMs = 0
  let disposed = false

  // Ends the stretch that started at `startedAt`: its time counts as running time.
  const endStretch = (): void => {
    const stretchMs = Date.now() - startedAt
    ranMs += stretchMs
    remainingMs = Math.max(0, remainingMs - stretchMs)
  }

  const start = (): void => {
    startedAt = Date.now()
    timer = setTimeout(() => {
      timer = undefined
      endStretch()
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
      endStretch()
    },
    resume() {
      if (disposed || controller.signal.aborted || timer !== undefined) return
      start()
    },
    dispose() {
      disposed = true
      if (timer === undefined) return
      clearTimeout(timer)
      timer = undefined
      endStretch()
    },
    runningMs() {
      const ms = timer === undefined ? ranMs : ranMs + (Date.now() - startedAt)
      return Math.min(limitMs, ms)
    },
  }
}
