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

type PasswordInput = NodeJS.ReadableStream & {
  isTTY?: boolean
  setRawMode?: (mode: boolean) => unknown
}

const KEY_CTRL_C = 0x03
const KEY_CTRL_D = 0x04
const KEY_BACKSPACE = 0x08
const KEY_LF = 0x0a
const KEY_CR = 0x0d
const KEY_CTRL_U = 0x15
const KEY_ESC = 0x1b
const KEY_DEL = 0x7f

type EscapeState = 'none' | 'esc' | 'csi' | 'ss3'

function eraseLastCodePoint(text: string): string {
  const points = [...text]
  points.pop()
  return points.join('')
}

function decodeUtf8(bytes: number[]): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes))
  } catch {
    // Read in another way it would be a password that nobody can type.
    throw new RecoveryUsageError('the password must be UTF-8 text')
  }
}

function utf8SequenceLength(lead: number): number {
  if (lead < 0x80) return 1
  if (lead >= 0xc2 && lead <= 0xdf) return 2
  if (lead >= 0xe0 && lead <= 0xef) return 3
  if (lead >= 0xf0 && lead <= 0xf4) return 4
  return 0
}

/**
 * What is typed at a terminal, until Enter. The keys stay in this process: DEL and
 * Backspace erase, and nothing of the password is written back.
 */
async function readTypedLine(input: PasswordInput, messages: NodeJS.WritableStream) {
  messages.write('New password (8 to 256 characters, not shown while you type): ')
  const canSetRawMode = typeof input.setRawMode === 'function'
  if (canSetRawMode) input.setRawMode!(true)
  try {
    return await readMaskedLine(input)
  } finally {
    if (canSetRawMode) input.setRawMode!(false)
    messages.write('\n')
  }
}

async function readMaskedLine(input: PasswordInput): Promise<string> {
  let password = ''
  let pending: number[] = []
  let escape: EscapeState = 'none'

  const appendBytes = (bytes: number[]) => {
    password += decodeUtf8(bytes)
    if (Buffer.byteLength(password) > MAX_INPUT_BYTES) {
      throw new RecoveryUsageError('the input is too long for a password')
    }
  }

  for await (const chunk of input) {
    const bytes = Buffer.from(chunk as Buffer | string)
    for (const byte of bytes) {
      if (escape === 'esc') {
        if (byte === 0x5b) escape = 'csi'
        else if (byte === 0x4f) escape = 'ss3'
        else escape = 'none'
        continue
      }
      if (escape === 'ss3') {
        escape = 'none'
        continue
      }
      if (escape === 'csi') {
        if (byte >= 0x40 && byte <= 0x7e) escape = 'none'
        continue
      }
      if (byte === KEY_ESC) {
        if (pending.length > 0) throw new RecoveryUsageError('the password must be UTF-8 text')
        escape = 'esc'
        continue
      }
      if (byte === KEY_CTRL_C || byte === KEY_CTRL_D) {
        throw new RecoveryUsageError('no password was given')
      }
      if (byte === KEY_CR || byte === KEY_LF) {
        if (pending.length > 0) throw new RecoveryUsageError('the password must be UTF-8 text')
        return password
      }
      if (byte === KEY_DEL || byte === KEY_BACKSPACE) {
        if (pending.length > 0) throw new RecoveryUsageError('the password must be UTF-8 text')
        password = eraseLastCodePoint(password)
        continue
      }
      if (byte === KEY_CTRL_U) {
        pending = []
        password = ''
        continue
      }
      if (byte < 0x20) continue
      pending.push(byte)
      const needed = utf8SequenceLength(pending[0]!)
      if (needed === 0) throw new RecoveryUsageError('the password must be UTF-8 text')
      if (pending.length < needed) continue
      if (pending.length > needed) throw new RecoveryUsageError('the password must be UTF-8 text')
      appendBytes(pending)
      pending = []
    }
  }
  throw new RecoveryUsageError('no password was given')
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
