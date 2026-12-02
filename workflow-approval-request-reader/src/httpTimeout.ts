export async function fetchWithTimeout(
  input: string | URL | Request,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Like `fetchWithTimeout`, but the timeout also bounds `read`, the read of the response
 * body: the abort signal stays armed until `read` settles, so a peer that sends headers
 * and then stalls the body is cut off at `timeoutMs` too. `read` receives the signal so
 * that a caller tolerating a malformed body can still let an abort through.
 */
export async function fetchAndReadWithTimeout<T>(
  input: string | URL | Request,
  init: RequestInit,
  timeoutMs: number,
  read: (response: Response, signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(input, { ...init, signal: controller.signal })
    return await read(response, controller.signal)
  } finally {
    clearTimeout(timeout)
  }
}

export function timeoutErrorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown_error'
}
