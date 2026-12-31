import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { isPlausibleEmail } from './oidc/memberEligibility.js'

export const RECOVERY_USAGE =
  'usage: recoverAdministrator.js --deployment <id> --email <address> --reason <text> [--reset-password < password]'

/**
 * The command was called in a wrong way. The message says what was wrong, if that is
 * known, and how to call it. It never repeats what was given.
 */
export class RecoveryUsageError extends Error {
  constructor(problem?: string) {
    super(problem ? `${problem}\n${RECOVERY_USAGE}` : RECOVERY_USAGE)
    this.name = 'RecoveryUsageError'
  }
}

const MAX_REASON_LENGTH = 500
const CONTROL_CHARACTER = /\p{Cc}/u

const MIN_PASSWORD_LENGTH = 8
const MAX_PASSWORD_LENGTH = 256
/** More than the longest password needs in UTF-8, with the end of the line. */
const MAX_INPUT_BYTES = 4_096

export type RecoveryCall = {
  deploymentId: string
  email: string
  reason: string
  resetPassword: boolean
}

export function parseRecoveryCall(args: string[]): RecoveryCall {
  let given
  try {
    given = parseArgs({
      args,
      options: {
        deployment: { type: 'string', multiple: true },
        email: { type: 'string', multiple: true },
        reason: { type: 'string', multiple: true },
        'reset-password': { type: 'boolean', multiple: true },
      },
    }).values
  } catch {
    // Its message repeats what was given, and that can be a password in the wrong place.
    throw new RecoveryUsageError()
  }
  const once = (values: string[] | undefined) => {
    const value = values?.length === 1 ? values[0]!.trim() : ''
    if (!value) throw new RecoveryUsageError()
    return value
  }
  const deploymentId = once(given.deployment)
  const email = once(given.email)
  const reason = once(given.reason)
  if (!isPlausibleEmail(email)) throw new RecoveryUsageError('--email must be an address')
  if (reason.length > MAX_REASON_LENGTH || CONTROL_CHARACTER.test(reason)) {
    throw new RecoveryUsageError(
      '--reason must be 1 to 500 characters without line breaks or other control characters'
    )
  }
  return { deploymentId, email, reason, resetPassword: given['reset-password'] !== undefined }
}

type PasswordInput = NodeJS.ReadableStream & { isTTY?: boolean }

/** What is typed at a terminal, until Enter. Readline reads the keys, and shows them nowhere. */
async function readTypedLine(input: PasswordInput, messages: NodeJS.WritableStream) {
  messages.write('New password (8 to 256 characters, not shown while you type): ')
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() })
  const lines = createInterface({ input, output: nowhere, terminal: true })
  try {
    return await new Promise<string>((resolve, reject) => {
      lines.once('line', resolve)
      // Ctrl+C or Ctrl+D.
      lines.once('close', () => reject(new RecoveryUsageError('no password was given')))
    })
  } finally {
    lines.close()
    messages.write('\n')
  }
}

async function readOneLine(input: PasswordInput): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk as Buffer | string)
    size += bytes.length
    if (size > MAX_INPUT_BYTES) throw new RecoveryUsageError('the input is too long for a password')
    chunks.push(bytes)
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch {
    // Read in another way it would be a password that nobody can type.
    throw new RecoveryUsageError('the password must be UTF-8 text')
  }
  const line = text.replace(/\r?\n$/, '')
  if (/[\r\n]/.test(line)) throw new RecoveryUsageError('the input must be one line')
  return line
}

/** The new password from the standard input. Its limits are those of the first setup. */
export async function readNewPassword(
  input: PasswordInput,
  messages: NodeJS.WritableStream
): Promise<string> {
  const password = input.isTTY ? await readTypedLine(input, messages) : await readOneLine(input)
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new RecoveryUsageError('the password must be between 8 and 256 characters')
  }
  return password
}
