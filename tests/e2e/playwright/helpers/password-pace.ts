/**
 * The pause between two password sign-ins of a test.
 *
 * With unified accounts control-api checks one password per 7.5 seconds in the whole
 * installation, and five a minute from one source. Wrong passwords count too
 * (PASSWORD_ADMISSION_POLICY). With 13 seconds between them a minute holds at most five.
 * The sign-in form does not send a password again after a 429, as adminLogin does.
 */
const PASSWORD_PACE_MS = 13_000

// The global setup signs in before a worker loads this, so that attempt is covered too.
let lastAttemptAt = Date.now()

/** Call it right before every password that a test sends through a form. */
export async function awaitPasswordPace(): Promise<void> {
  const waitMs = lastAttemptAt + PASSWORD_PACE_MS - Date.now()
  if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs))
  lastAttemptAt = Date.now()
}
