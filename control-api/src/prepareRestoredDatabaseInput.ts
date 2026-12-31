import { parseArgs } from 'node:util'
import { DEPLOYMENT_ID } from './deploymentId.js'

export const RESTORED_DATABASE_USAGE = `usage: prepareRestoredDatabase.js --reopen --deployment <id> --reason <text> [--list]
       prepareRestoredDatabase.js --check-reactivation --deployment <id>

--list adds the names and addresses of all administrators and members to the answer, on
the standard output and nowhere else. Without it people are named by id only.

Only exit code 0 is certain. After every other end, run the same command again as soon as
the reason is gone.`

/**
 * The command was called in a wrong way. The message says what was wrong, if that is
 * known, and how to call it. It never repeats what was given.
 */
export class RestoredDatabaseUsageError extends Error {
  constructor(problem?: string) {
    super(problem ? `${problem}\n${RESTORED_DATABASE_USAGE}` : RESTORED_DATABASE_USAGE)
    this.name = 'RestoredDatabaseUsageError'
  }
}

const MAX_REASON_LENGTH = 500
const CONTROL_CHARACTER = /\p{Cc}/u

export type RestoredDatabaseCall =
  | { action: 'reopen'; deploymentId: string; reason: string; withNames: boolean }
  | { action: 'check_reactivation'; deploymentId: string }

export function parseRestoredDatabaseCall(args: string[]): RestoredDatabaseCall {
  let given
  try {
    given = parseArgs({
      args,
      options: {
        reopen: { type: 'boolean', multiple: true },
        'check-reactivation': { type: 'boolean', multiple: true },
        deployment: { type: 'string', multiple: true },
        reason: { type: 'string', multiple: true },
        list: { type: 'boolean', multiple: true },
      },
    }).values
  } catch {
    // Its message repeats what was given.
    throw new RestoredDatabaseUsageError()
  }
  const once = (values: string[] | undefined) => {
    const value = values?.length === 1 ? values[0]!.trim() : ''
    if (!value) throw new RestoredDatabaseUsageError()
    return value
  }
  const isCheck = given['check-reactivation'] !== undefined
  if (isCheck === (given.reopen !== undefined)) throw new RestoredDatabaseUsageError()
  const deploymentId = once(given.deployment)
  if (!DEPLOYMENT_ID.test(deploymentId)) {
    throw new RestoredDatabaseUsageError(
      '--deployment must be 1 to 128 letters, digits, dots, underscores or hyphens'
    )
  }
  const withNames = given.list !== undefined
  if (isCheck) {
    if (given.reason !== undefined || withNames) throw new RestoredDatabaseUsageError()
    return { action: 'check_reactivation', deploymentId }
  }
  const reason = once(given.reason)
  if (reason.length > MAX_REASON_LENGTH || CONTROL_CHARACTER.test(reason)) {
    throw new RestoredDatabaseUsageError(
      '--reason must be 1 to 500 characters without line breaks or other control characters'
    )
  }
  return { action: 'reopen', deploymentId, reason, withNames }
}
