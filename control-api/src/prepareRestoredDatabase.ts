import { Pool } from 'pg'
import {
  type RestoredDatabaseCall,
  RestoredDatabaseUsageError,
  parseRestoredDatabaseCall,
} from './prepareRestoredDatabaseInput.js'

/**
 * Makes a control database safe again after a backup was restored, before anybody gets
 * access, or says whether it is from before member accounts administered. Whoever runs
 * the installation starts it, with the image of the release that is running and the
 * database login of the migration, after the migration and while nothing else is
 * connected to the database.
 *
 * It prints one line of JSON. The log goes to stderr. The exit codes are part of the
 * guide (docs/deploy/control-database-daily-backup.md).
 */
const EXIT = {
  /**
   * The only certain end. After every other one, and when the process was stopped, the
   * same call again is right.
   */
  done: 0,
  /** It failed before anything was written. The log says why. */
  failed: 1,
  usage: 2,
  /** Something is against it. The line has every reason. */
  refused: 3,
  /** The changes are written or may be, and something failed at the COMMIT or later. */
  unknown: 4,
} as const

/** Waits until the line is out, because a reader that is gone shows only then. */
const print = (line: object) =>
  new Promise<void>((resolve, reject) => {
    process.stdout.once('error', reject)
    process.stdout.write(`${JSON.stringify(line)}\n`, error => (error ? reject(error) : resolve()))
  })

let mayBeWritten = false
// Also for an error that nobody catches: Node.js would end with 1 for it.
process.on('exit', code => {
  if (mayBeWritten && code !== EXIT.done) process.exitCode = EXIT.unknown
})

async function runCall(call: RestoredDatabaseCall): Promise<number> {
  const { resolveMigrationConnectionString } = await import('./migrationConnection.js')
  const connectionString = resolveMigrationConnectionString(process.env)
  // For the modules that build the pool of the service when they are loaded. Nothing here
  // uses that pool: its connection would be somebody else who is connected.
  process.env.CONTROL_API_PG_CONNECTION_STRING = connectionString
  const { createBoundedPgPoolForConnection } = await import('./boundedPgPool.js')
  const { checkReactivation, reopenRestoredDatabase } =
    await import('./services/identity/restoredDatabase.js')
  const pool = createBoundedPgPoolForConnection(
    connectionString,
    {
      max: 1,
      idleTimeoutMillis: 120_000,
      connectionTimeoutMillis: 30_000,
      statementTimeoutMillis: 30_000,
    },
    Pool,
    '-c application_name=prepare-restored-database'
  )
  try {
    const { action, deploymentId } = call
    const result =
      action === 'reopen'
        ? await reopenRestoredDatabase(call, {
            pool,
            onMayBeWritten: () => {
              mayBeWritten = true
            },
          })
        : await checkReactivation(deploymentId, { pool })
    await print({ requestedDeploymentId: deploymentId, ...result })
    return result.outcome === 'refused' ? EXIT.refused : EXIT.done
  } finally {
    await pool.end()
  }
}

async function run(): Promise<number> {
  const call = parseRestoredDatabaseCall(process.argv.slice(2))
  // The logger and the configuration keep what they find when they are loaded, so every
  // module that loads one of them is imported after these lines.
  process.env.CONTROL_API_LOG_TO_STDERR = 'true'
  const { rootLogger } = await import('./observability/logger.js')
  const logger = rootLogger.child({ module: 'restored-database' })
  try {
    return await runCall(call)
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    // Not the error itself: PostgreSQL adds the refused row to it, and with that the
    // address and the hash of the password.
    logger.error(
      {
        event: mayBeWritten ? 'restored_database_unknown' : 'restored_database_failed',
        reason: failure.message,
        code: (failure as { code?: unknown }).code,
        stack: failure.stack,
      },
      mayBeWritten
        ? 'The changes are written or may be; run the same command again'
        : 'Nothing was changed'
    )
    if (!mayBeWritten) return EXIT.failed
    // When nobody reads this either, the exit code still says it.
    await print({ outcome: 'unknown', requestedDeploymentId: call.deploymentId }).catch(() => {})
    return EXIT.unknown
  }
}

run()
  .catch((error: unknown) => {
    if (!(error instanceof RestoredDatabaseUsageError)) throw error
    process.stderr.write(`${error.message}\n`)
    return EXIT.usage
  })
  .then(code => {
    process.exitCode = code
  })
