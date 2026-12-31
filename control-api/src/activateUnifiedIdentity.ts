import { Pool } from 'pg'
import {
  type ActivationCall,
  ActivationUsageError,
  parseActivationCall,
  readEvidenceFile,
} from './activateUnifiedIdentityInput.js'
import type { ActivationResult } from './services/identity/activation.js'

/**
 * Switches this installation from the old administrator accounts to member accounts, or
 * says where it stands. Whoever runs the installation starts it, with the image of the
 * release that is running, the settings of its Control API and the database login of
 * the migration, while nothing else is connected to the database.
 *
 * It prints one line of JSON, which names people by id. The log goes to stderr. It does
 * not touch the cluster: the release floor is written by whoever has called it.
 */
const EXIT = {
  /**
   * The only certain end. After every other one, and when the process was stopped,
   * `--status` says where the installation stands.
   */
  done: 0,
  /** It failed before anything was written. The log says why. */
  failed: 1,
  usage: 2,
  /** Something is against it. The line has every reason. */
  refused: 3,
  /** The switch is written or may be, and something failed at the COMMIT or later. */
  unknown: 4,
  /** Only for `--status`: what is in the database does not fit together. */
  inconsistent: 5,
} as const

/** Texts of the evidence that a person wrote. The receipt in the database keeps them. */
const NOT_PRINTED = new Set(['approvedBy', 'reference'])

/** Waits until the line is out, because only then it shows that nobody reads it. */
const print = (line: object) =>
  new Promise<void>((resolve, reject) => {
    const text = JSON.stringify(line, (key, value: unknown) =>
      NOT_PRINTED.has(key) ? undefined : value
    )
    process.stdout.once('error', reject)
    process.stdout.write(`${text}\n`, error => (error ? reject(error) : resolve()))
  })

let mayBeWritten = false
// Also for an error that nobody catches: Node.js would end with 1 for it.
process.on('exit', code => {
  if (mayBeWritten && code !== EXIT.done) process.exitCode = EXIT.unknown
})

/** What the caller needs to go on, in one place for a new and for an earlier switch. */
function lineOf(result: ActivationResult, deploymentId: string): object {
  if (result.outcome === 'refused') return { ...result, deploymentId }
  const { outcome, receipt } = result
  const switched = { mode: 'canonical', deploymentId, receiptId: receipt.receiptId, receipt }
  if (outcome !== 'ready') return { outcome, ...switched }
  // The receipt of a trial was taken back, so its id would be of nothing.
  const { receiptId: _receiptId, ...wouldBe } = result.receipt
  return { outcome, trial: result.trial, deploymentId, addresses: result.addresses, wouldBe }
}

async function runCall(call: ActivationCall, evidence: unknown): Promise<number> {
  const { resolveMigrationConnectionString } = await import('./migrationConnection.js')
  const connectionString = resolveMigrationConnectionString(process.env)
  // For the modules that build the pool of the service when they are loaded. Nothing here
  // uses that pool: its connection would be somebody else who is connected.
  process.env.CONTROL_API_PG_CONNECTION_STRING = connectionString
  const { createBoundedPgPoolForConnection } = await import('./boundedPgPool.js')
  const pool = createBoundedPgPoolForConnection(
    connectionString,
    {
      max: 1,
      idleTimeoutMillis: 120_000,
      connectionTimeoutMillis: 30_000,
      statementTimeoutMillis: 30_000,
    },
    Pool,
    '-c application_name=activate-unified-identity'
  )
  try {
    return await answer(call, evidence, pool)
  } finally {
    await pool.end()
  }
}

async function answer(call: ActivationCall, evidence: unknown, pool: Pool): Promise<number> {
  const { deploymentId, action } = call
  if (action === 'status') {
    const { withTransaction } = await import('./db.js')
    const { readActivationStatus } = await import('./services/identity/activationStatus.js')
    const status = await withTransaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      return readActivationStatus(db, deploymentId)
    }, pool)
    await print(status)
    return status.status === 'inconsistent' ? EXIT.inconsistent : EXIT.done
  }

  const { activateUnifiedIdentity } = await import('./services/identity/activation.js')
  const result = await activateUnifiedIdentity(
    { deploymentId, evidence, dryRun: action === 'dry_run' },
    {
      pool,
      onMayBeWritten: () => {
        mayBeWritten = true
      },
    }
  )
  await print(lineOf(result, deploymentId))
  return result.outcome === 'refused' ? EXIT.refused : EXIT.done
}

async function run(): Promise<number> {
  const call = parseActivationCall(process.argv.slice(2))
  const evidence =
    call.action === 'status' ? null : await readEvidenceFile(call.evidenceFile, process.stdin)

  // The logger and the configuration keep what they find when they are loaded, so every
  // module that loads one of them is imported after these lines.
  process.env.CONTROL_API_LOG_TO_STDERR = 'true'
  const { rootLogger } = await import('./observability/logger.js')
  const logger = rootLogger.child({ module: 'identity-activation' })
  try {
    return await runCall(call, evidence)
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    // Not the error itself: PostgreSQL adds the refused row to it, and with that the
    // address and the hash of the password.
    logger.error(
      {
        event: mayBeWritten ? 'identity_activation_unknown' : 'identity_activation_failed',
        reason: failure.message,
        code: (failure as { code?: unknown }).code,
        stack: failure.stack,
      },
      mayBeWritten
        ? 'The switch is written or may be; run the command with --status'
        : 'Nothing was changed'
    )
    if (!mayBeWritten) return EXIT.failed
    // When nobody reads this either, the exit code still says it.
    await print({ outcome: 'unknown', deploymentId: call.deploymentId }).catch(() => {})
    return EXIT.unknown
  }
}

run()
  .catch((error: unknown) => {
    if (!(error instanceof ActivationUsageError)) throw error
    process.stderr.write(`${error.message}\n`)
    return EXIT.usage
  })
  .then(code => {
    process.exitCode = code
  })
