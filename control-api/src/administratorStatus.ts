import {
  StatusUsageError,
  parseStatusQuestion,
  readQuestionLine,
} from './administratorStatusInput.js'

/**
 * Says whether people administer now, for whoever runs the installation. It runs in a
 * control-api container that is serving, with its settings, and so with the restricted
 * database login. It only reads.
 *
 * The question comes on stdin and not as arguments, because a cluster can record the
 * arguments of an exec, and an address does not belong there.
 *
 * It prints one line of JSON. The log goes to stderr. The exit codes are part of the
 * guide (docs/deploy/production.md).
 */
const EXIT = {
  answered: 0,
  /** The log says why. */
  failed: 1,
  usage: 2,
  /** The line has the code. */
  refused: 3,
} as const

async function run(): Promise<number> {
  if (process.argv.length > 2) throw new StatusUsageError('the command takes no arguments')
  const question = parseStatusQuestion(await readQuestionLine(process.stdin))

  // The logger and the configuration keep what they find when they are loaded, so every
  // module that loads one of them is imported after this line.
  process.env.CONTROL_API_LOG_TO_STDERR = 'true'
  const { rootLogger } = await import('./observability/logger.js')
  const logger = rootLogger.child({ module: 'administrator-status' })
  try {
    const { readAdministratorStatus } = await import('./services/identity/administratorStatus.js')
    const status = await readAdministratorStatus(question, answer => {
      process.stdout.write(`${JSON.stringify(answer)}\n`)
    })
    return status.outcome === 'refused' ? EXIT.refused : EXIT.answered
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    // Not the error itself: PostgreSQL can add a row to it, and with that an address.
    logger.error(
      {
        event: 'administrator_status_failed',
        reason: failure.message,
        code: (failure as { code?: unknown }).code,
        stack: failure.stack,
      },
      'The status could not be read'
    )
    return EXIT.failed
  }
}

run()
  .catch((error: unknown) => {
    if (!(error instanceof StatusUsageError)) throw error
    process.stderr.write(`${error.message}\n`)
    return EXIT.usage
  })
  .then(code => {
    process.exitCode = code
  })
