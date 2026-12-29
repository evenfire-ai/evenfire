/**
 * Keep AbortSignal ownership in the renderer while the preload owns the GFS
 * request ID and IPC dispatch. Electron can bridge functions, but an
 * AbortSignal crossing contextBridge is only a cloned object.
 */
export type GfsAbortSubscription = (onAbort: () => void) => (() => void) | null

function createAbortError(): DOMException {
  return new DOMException('Request was stopped before it started.', 'AbortError')
}

/**
 * Adapt an internal signal-taking call to the callback-only preload contract.
 * A null registration tells preload that cancellation won before dispatch;
 * the renderer then creates its own realm's AbortError.
 */
export async function withGfsAbortSignal<T>(
  signal: AbortSignal | undefined,
  invoke: (subscribeAbort?: GfsAbortSubscription) => Promise<T>
): Promise<T> {
  if (!signal) return invoke()
  if (signal.aborted) throw createAbortError()

  let abortedBeforeInvoke = false
  const subscribeAbort: GfsAbortSubscription = onAbort => {
    if (signal.aborted) {
      abortedBeforeInvoke = true
      return null
    }

    const listener = () => onAbort()
    signal.addEventListener('abort', listener, { once: true })
    if (signal.aborted) {
      signal.removeEventListener('abort', listener)
      abortedBeforeInvoke = true
      return null
    }
    return () => signal.removeEventListener('abort', listener)
  }

  try {
    return await invoke(subscribeAbort)
  } catch (error) {
    if (abortedBeforeInvoke) throw createAbortError()
    throw error
  }
}
