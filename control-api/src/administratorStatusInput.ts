import { normalizeIdempotencyKey } from './idempotencyKey.js'
import { MAX_EMAIL_LENGTH } from './oidc/memberEligibility.js'

export const STATUS_USAGE =
  'usage: administratorStatus.js, without arguments, and on stdin one line of JSON: {"users":["<uuid>"],"emails":["<address>"],"invitations":["<uuid>"],"requests":[{"by":"<uuid>","key":"<idempotency key>"}]}, 0 to 20 entries altogether'

/**
 * The command was called in a wrong way. The message says what was wrong and how to
 * call it. It never repeats what was given, because that can be an address.
 */
export class StatusUsageError extends Error {
  constructor(problem: string) {
    super(`${problem}\n${STATUS_USAGE}`)
    this.name = 'StatusUsageError'
  }
}

/** A request that an administrator has sent, named by its idempotency key. */
export type AskedRequest = { by: string; key: string }

export type StatusQuestion = {
  users: string[]
  emails: string[]
  invitations: string[]
  requests: AskedRequest[]
}

const MAX_ENTRIES = 20
// 20 keys of 256 characters, each written as six, need half of this.
const MAX_INPUT_BYTES = 65_536
const WAIT_MS = 10_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const isId = (value: string) => UUID.test(value)
// Only what can be no address at all. Whether somebody has it is for the lookup to say.
const isAddress = (value: string) => {
  const address = value.trim()
  return address !== '' && address.length <= MAX_EMAIL_LENGTH && !/\p{Cc}/u.test(address)
}

const FIELDS = { users: isId, emails: isAddress, invitations: isId }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// The server reads the bytes of a header as Latin-1. So it can have stored another text
// for a key outside ASCII, and the answer would be a wrong "none".
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/

function parseRequest(entry: unknown): AskedRequest | null {
  if (!isObject(entry) || Object.keys(entry).sort().join() !== 'by,key') return null
  const { by, key } = entry
  if (typeof by !== 'string' || !isId(by) || typeof key !== 'string') return null
  if (!PRINTABLE_ASCII.test(key)) return null
  const stored = normalizeIdempotencyKey(key)
  return stored === null ? null : { by, key: stored }
}

export function parseStatusQuestion(line: string): StatusQuestion {
  let given: unknown
  try {
    given = JSON.parse(line)
  } catch {
    // Its message repeats the input.
    throw new StatusUsageError('the line is not JSON')
  }
  if (!isObject(given)) {
    throw new StatusUsageError('the line must be a JSON object')
  }
  if (!Object.keys(given).every(name => name === 'requests' || Object.hasOwn(FIELDS, name))) {
    throw new StatusUsageError('the object has an unknown field')
  }
  const listOf = (name: keyof typeof FIELDS): string[] => {
    if (!Object.hasOwn(given, name)) return []
    const list = given[name]
    if (
      !Array.isArray(list) ||
      !list.every(entry => typeof entry === 'string' && FIELDS[name](entry))
    ) {
      throw new StatusUsageError(
        `"${name}" must be a list of ${name === 'emails' ? 'addresses' : 'ids'}`
      )
    }
    return list as string[]
  }
  const requestsOf = (): AskedRequest[] => {
    if (!Object.hasOwn(given, 'requests')) return []
    const list = given.requests
    const requests = Array.isArray(list) ? list.map(parseRequest) : [null]
    if (requests.includes(null)) {
      throw new StatusUsageError(
        '"requests" must be a list of {"by":"<uuid>","key":"<key>"}; a key outside printable ASCII cannot be asked about'
      )
    }
    return requests as AskedRequest[]
  }
  const question = {
    users: listOf('users'),
    emails: listOf('emails'),
    invitations: listOf('invitations'),
    requests: requestsOf(),
  }
  const entries = Object.values(question).reduce((sum, list) => sum + list.length, 0)
  if (entries > MAX_ENTRIES) {
    throw new StatusUsageError('the lists must have at most 20 entries altogether')
  }
  return question
}

function decode(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r$/, '')
  } catch {
    throw new StatusUsageError('the line must be UTF-8 text')
  }
}

/**
 * The first line of the input. It does not wait for the end of the input: whoever
 * starts the command through an exec stream may never close it. The input is closed
 * afterwards, so that it does not keep the process running.
 */
export function readQuestionLine(input: NodeJS.ReadableStream & { destroy(): unknown }) {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const finish = (line: () => string) => {
      clearTimeout(timer)
      input.removeAllListeners('data')
      input.removeAllListeners('end')
      input.destroy()
      try {
        resolve(line())
      } catch (error) {
        reject(error)
      }
    }
    const fail = (error: unknown) =>
      finish(() => {
        throw error
      })
    const timer = setTimeout(
      () => fail(new StatusUsageError('no line was given within 10 seconds')),
      WAIT_MS
    )
    input.on('data', chunk => {
      const bytes = Buffer.from(chunk as Buffer | string)
      const end = bytes.indexOf(0x0a)
      chunks.push(end < 0 ? bytes : bytes.subarray(0, end))
      size += chunks.at(-1)!.length
      if (size > MAX_INPUT_BYTES) return fail(new StatusUsageError('the line is too long'))
      if (end >= 0) finish(() => decode(Buffer.concat(chunks)))
    })
    input.on('end', () => finish(() => decode(Buffer.concat(chunks))))
    input.on('error', fail)
  })
}
