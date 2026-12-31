import { afterEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import {
  STATUS_USAGE,
  StatusUsageError,
  parseStatusQuestion,
  readQuestionLine,
} from '../src/administratorStatusInput.js'

const ID = '7f1d2c9a-0b3e-4a51-9c4d-2b8e6f0a1d37'
const ADDRESS = 'fixture-zanzibar@example.test'
const NOTHING = { users: [], emails: [], invitations: [], requests: [] }

afterEach(() => vi.useRealTimers())

describe('the question of administratorStatus', () => {
  const parse = (value: unknown) => parseStatusQuestion(JSON.stringify(value))

  it('has three lists, each of which may be missing', () => {
    expect(parse({ users: [ID] })).toEqual({ ...NOTHING, users: [ID] })
    expect(parse({ emails: [` ${ADDRESS.toUpperCase()} `] })).toEqual({
      ...NOTHING,
      emails: [` ${ADDRESS.toUpperCase()} `],
    })
    expect(parse({ invitations: [ID.toUpperCase()], users: [] })).toEqual({
      ...NOTHING,
      invitations: [ID.toUpperCase()],
    })
  })

  it('takes whatever can be an address, also with letters outside ASCII', () => {
    const emails = [
      'fixture-zänzibar@example.test',
      'fixture-zanzibar',
      ` ${'a'.repeat(315)}.test `,
    ]
    expect(parse({ emails })).toEqual({ ...NOTHING, emails })
  })

  it('may be empty, to ask about the installation only', () => {
    expect(parse({})).toEqual(NOTHING)
    expect(parse(NOTHING)).toEqual(NOTHING)
  })

  it('takes requests of administrators, with the key as the server reads it', () => {
    expect(parse({ requests: [{ by: ID, key: ' fixture key ' }] })).toEqual({
      ...NOTHING,
      requests: [{ by: ID, key: 'fixture key' }],
    })
  })

  it('takes a key of 256 characters of printable ASCII', () => {
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i)).join('')
    const key = `k${printable.repeat(3)}`.slice(0, 255) + 'k'
    expect(key).toHaveLength(256)
    expect(parse({ requests: [{ by: ID, key }] }).requests).toEqual([{ by: ID, key }])
  })

  it.each([
    ['a letter outside ASCII', 'zanzibar-k\u00e9y'],
    ['a sign outside Latin-1', 'zanzibar-\u20ac'],
    ['a space outside ASCII at its end', 'zanzibar\u00a0'],
  ])('refuses a key with %s, which cannot be asked about', (_name, key) => {
    let message = ''
    try {
      parse({ requests: [{ by: ID, key }] })
    } catch (error) {
      expect(error).toBeInstanceOf(StatusUsageError)
      message = (error as Error).message
    }
    expect(message).toContain('a key outside printable ASCII cannot be asked about')
    expect(message).not.toContain('zanzibar')
  })

  it('counts the requests among the 20 entries', () => {
    const requests = Array(10).fill({ by: ID, key: 'fixture-key' })
    const users = Array(10).fill(ID)
    expect(parse({ users, requests }).requests).toHaveLength(10)
    expect(() => parse({ users, requests, invitations: [ID] })).toThrow(StatusUsageError)
  })

  it('has room for a line with 20 of the longest keys', async () => {
    // Each character of the key written as six, which JSON allows.
    const entry = `{"by":"${ID}","key":"${'\\u006b'.repeat(256)}"}`
    const input = new PassThrough()
    const line = readQuestionLine(input)
    input.write(`{"requests":[${Array(20).fill(entry).join(',')}]}\n`)
    expect(parseStatusQuestion(await line).requests).toHaveLength(20)
  })

  it('takes 20 entries altogether and no more', () => {
    const twenty = { users: Array(10).fill(ID), emails: Array(10).fill(ADDRESS) }
    expect(parse(twenty).users).toHaveLength(10)
    expect(() => parse({ ...twenty, invitations: [ID] })).toThrow(StatusUsageError)
  })

  it.each<[string, string]>([
    // The message of JSON.parse would have the start of this.
    ['a bare address', 'zanzibar@example.test'],
    ['no JSON', `{"emails":["${ADDRESS}"`],
    ['a list', JSON.stringify([ADDRESS])],
    ['null', 'null'],
    ['a text', JSON.stringify(ADDRESS)],
    ['an unknown field', JSON.stringify({ users: [ID], [ADDRESS]: [] })],
    ['__proto__ as a field', `{"users":["${ID}"],"__proto__":[]}`],
    ['a list that is no list', JSON.stringify({ users: ID })],
    ['a list that is null', JSON.stringify({ users: null, emails: [ADDRESS] })],
    ['an entry that is no text', JSON.stringify({ emails: [1] })],
    ['a user id that is none', JSON.stringify({ users: [ADDRESS] })],
    ['an invitation id that is none', JSON.stringify({ invitations: [`${ID}0`] })],
    ['an empty address', JSON.stringify({ emails: [''] })],
    ['requests that are no list', JSON.stringify({ requests: { by: ID, key: 'zanzibar' } })],
    ['a request that is no object', JSON.stringify({ requests: ['zanzibar'] })],
    ['a request that is null', JSON.stringify({ requests: [null] })],
    ['a request without a key', JSON.stringify({ requests: [{ by: ID }] })],
    ['a request without an administrator', JSON.stringify({ requests: [{ key: 'zanzibar' }] })],
    [
      'a request with an unknown field',
      JSON.stringify({ requests: [{ by: ID, key: 'zanzibar', email: 'zanzibar@example.test' }] }),
    ],
    ['a request by no id', JSON.stringify({ requests: [{ by: 'zanzibar', key: 'zanzibar' }] })],
    ['a key that is no text', JSON.stringify({ requests: [{ by: ID, key: 7 }] })],
    ['a key of spaces', JSON.stringify({ requests: [{ by: ID, key: '  ' }] })],
    [
      'a key that is too long',
      JSON.stringify({ requests: [{ by: ID, key: `zanzibar${'k'.repeat(249)}` }] }),
    ],
    [
      'a key with a control character',
      JSON.stringify({ requests: [{ by: ID, key: 'zanzibar\u0007' }] }),
    ],
    ['an address of spaces', JSON.stringify({ emails: [' \t '] })],
    [
      'an address with a control character',
      JSON.stringify({ emails: ['zanzibar\u0000@example.test'] }),
    ],
    [
      'an address that is too long',
      JSON.stringify({ emails: [`zanzibar@${'a'.repeat(307)}.test`] }),
    ],
  ])('refuses %s, and repeats none of it', (_name, line) => {
    let thrown: unknown
    try {
      parseStatusQuestion(line)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(StatusUsageError)
    const text = `${(thrown as Error).message} ${(thrown as Error).stack} ${JSON.stringify(thrown)}`
    expect((thrown as Error).message).toContain(STATUS_USAGE)
    expect(text.toLowerCase()).not.toContain('zanzibar')
    expect((thrown as Error).cause).toBeUndefined()
  })
})

describe('the line that administratorStatus reads', () => {
  it('ends at the first newline, while the input stays open', async () => {
    const input = new PassThrough()
    const line = readQuestionLine(input)
    input.write('{"users"')
    input.write(':[]}\r\nand what comes later\n')
    await expect(line).resolves.toBe('{"users":[]}')
    expect(input.destroyed).toBe(true)
  })

  it('ends at the end of the input, if no newline came', async () => {
    const input = new PassThrough()
    const line = readQuestionLine(input)
    input.end('{}')
    await expect(line).resolves.toBe('{}')
  })

  it('is waited for 10 seconds', async () => {
    vi.useFakeTimers()
    const input = new PassThrough()
    let settled = false
    const line = readQuestionLine(input).finally(() => (settled = true))
    const refused = expect(line).rejects.toThrow(StatusUsageError)
    input.write('{"users":[]')
    await vi.advanceTimersByTimeAsync(9_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await refused
    expect(input.destroyed).toBe(true)
  })

  it('has a limit of length', async () => {
    const input = new PassThrough()
    const line = readQuestionLine(input)
    input.write(' '.repeat(65_537))
    await expect(line).rejects.toThrow('the line is too long')
  })

  it('is UTF-8', async () => {
    const input = new PassThrough()
    const line = readQuestionLine(input)
    input.write(Buffer.from([0x22, 0xff, 0x22, 0x0a]))
    await expect(line).rejects.toThrow('the line must be UTF-8 text')
  })
})
