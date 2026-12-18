import type { ProgressStreamOptions } from '../progressClient'

/**
 * Stands in for `createProgressStream` (src/progressClient.ts) in tests that
 * do not assert progress: mcp-host answers an async create with
 * `{ success: true, taskId, status: 'pending' }`
 * (mcp-host/src/messageHandler.ts), and the run then ends with a `terminal`
 * event. Here that event fires right after the reader opens the stream, so the
 * reader goes on to read the task result, as in production.
 */
export function createEndedProgressStream(options: ProgressStreamOptions): {
  close: () => void
  readonly steps: []
} {
  void Promise.resolve().then(() =>
    options.onTerminal({ taskId: options.taskId, status: 'completed' })
  )
  return { close: () => undefined, steps: [] }
}
