import type { SessionExit } from '../../../src/sessionExit'
import type { Tone } from '../uiTypes'

type ExitStatus = { message: string; tone: Tone; toastDurationMs?: number }

/** What the sign-in screen says of the last exit. A change of environment says nothing by itself. */
export function sessionExitStatuses(exit: SessionExit): ExitStatus[] {
  const statuses: ExitStatus[] = []
  if (exit.reason === 'expired')
    statuses.push({ message: 'Your session ended. Sign in again.', tone: 'info' })
  if (exit.reason === 'password_updated')
    statuses.push({ message: 'Signed out after password update.', tone: 'info' })
  if (exit.reason === 'logout' && !exit.savedTokenLeft)
    statuses.push({ message: 'Logged out.', tone: 'success' })
  if (exit.savedTokenLeft)
    statuses.push({
      // Closing the window is not enough: this run of the app does not use that token again.
      message: `Signed out, but some local cleanup failed: the saved sign-in could not be removed, so Evenfire may sign you in again on this computer. To check, quit and reopen it while online and in “${exit.environment}”. If it signs you in, log out again.`,
      tone: 'warn',
      // Time to read what to do about it.
      toastDurationMs: 10_000,
    })
  return statuses
}
