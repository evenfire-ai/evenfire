/**
 * How long one read behind an access decision may take. It bounds each read, not
 * the decision, which chains several. Below rpc-proxy's default upstream timeout
 * (8 s), so when one read stalls and the others are fast control-api answers the
 * failure itself; with two slow ones rpc-proxy may time out first.
 */
export const ACCESS_READ_TIMEOUT_MS = 5_000

/**
 * Settles like `read`, or rejects with the signal's reason as soon as it
 * aborts. Needed on top of handing the signal to the read because a Postgres
 * query takes none.
 */
export function untilAborted<T>(signal: AbortSignal, read: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    read.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Runs one read under `ACCESS_READ_TIMEOUT_MS`; rejects with a `TimeoutError` past it. */
export function withReadDeadline<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(ACCESS_READ_TIMEOUT_MS)
  return untilAborted(signal, read(signal))
}
