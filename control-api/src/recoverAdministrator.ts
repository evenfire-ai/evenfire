import bcrypt from 'bcryptjs'
import type { Pool } from 'pg'
import {
  RecoveryUsageError,
  parseRecoveryCall,
  readNewPassword,
} from './recoverAdministratorInput.js'

/**
 * Makes a member an administrator again when nobody can sign in to Control UI. Whoever
 * runs the installation starts it, with the image of the release that is running and
 * the database login of the migration.
 *
 * It prints one line of JSON. The log goes to stderr. The exit codes are part of the
 * guide (docs/deploy/production.md).
 */
const EXIT = {
  done: 0,
  /** Nothing was written. The log says why. */
  failed: 1,
  usage: 2,
  /** Nothing was written. The line has the code. */
  refused: 3,
  /** The connection was lost at COMMIT. The same call again gives the answer. */
  unknown: 4,
} as const

const print = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`)

let openPool: Pool | undefined

async function run(): Promise<number> {
  const { resetPassword, ...call } = parseRecoveryCall(process.argv.slice(2))
  // Not under the lease that puts the passwords of members in line: whoever holds it can
  // be gone, and then no password sign-in works, which is a reason to be here.
  const passwordHash = resetPassword
    ? await bcrypt.hash(await readNewPassword(process.stdin, process.stderr), 12)
    : null

  // The logger and the configuration keep what they find when they are loaded, so every
  // module that loads one of them is imported after these lines.
  process.env.CONTROL_API_LOG_TO_STDERR = 'true'
  const { rootLogger } = await import('./observability/logger.js')
  const logger = rootLogger.child({ module: 'administrator-recovery' })
  let outcomeUnknown = false
  try {
    const { resolveMigrationConnectionString } = await import('./migrationConnection.js')
    process.env.CONTROL_API_PG_CONNECTION_STRING = resolveMigrationConnectionString(process.env)
    const { pool } = await import('./db.js')
    openPool = pool
    const { recoverAdministrator } = await import('./services/identity/administratorRecovery.js')
    const result = await recoverAdministrator({ ...call, passwordHash }, () => {
      outcomeUnknown = true
    })
    print(result)
    return result.outcome === 'refused' ? EXIT.refused : EXIT.done
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    // Not the error itself: PostgreSQL adds the refused row to it, and with that the
    // address and the hash of the password.
    logger.error(
      {
        event: outcomeUnknown ? 'administrator_recovery_unknown' : 'administrator_recovery_failed',
        reason: failure.message,
        code: (failure as { code?: unknown }).code,
        stack: failure.stack,
      },
      outcomeUnknown
        ? 'The connection was lost at COMMIT; run the same command again'
        : 'Nothing was changed'
    )
    if (!outcomeUnknown) return EXIT.failed
    print({ outcome: 'unknown' })
    return EXIT.unknown
  }
}

run()
  .catch((error: unknown) => {
    if (!(error instanceof RecoveryUsageError)) throw error
    process.stderr.write(`${error.message}\n`)
    return EXIT.usage
  })
  .then(code => {
    process.exitCode = code
  })
  .finally(() => openPool?.end())
