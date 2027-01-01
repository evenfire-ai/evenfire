import type { SessionExit, SessionExitInProgress } from '../src/sessionExit.js'

/** The option of `AppService` that hears each exit, for a test with no window to replace. */
export function exitsTo(onSessionEnded: (exit: SessionExit) => void) {
  return {
    beginSessionExit: (): SessionExitInProgress => ({ ended: onSessionEnded, calledOff() {} }),
  }
}
