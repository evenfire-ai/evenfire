import { describe, expect, it, vi } from 'vitest'
import { PassThrough, Readable } from 'node:stream'
import {
  RECOVERY_USAGE,
  RecoveryUsageError,
  parseRecoveryCall,
  readNewPassword,
} from '../src/recoverAdministratorInput.js'

const PASSWORD = 'fixture-placeholder'

/** What is wrong with the call, or null. */
function refusalOf(args: string[]): string | null {
  try {
    parseRecoveryCall(args)
    return null
  } catch (error) {
    if (!(error instanceof RecoveryUsageError)) throw error
    return error.message
  }
}

const CALL = {
  '--deployment': 'fixture-deployment',
  '--email': ' Fixture@Example.test ',
  '--reason': '  nobody can sign in ',
}
const callWith = (change: Partial<Record<keyof typeof CALL, string | undefined>> = {}) =>
  Object.entries({ ...CALL, ...change }).flatMap(([name, value]) =>
    value === undefined ? [] : [name, value]
  )

describe('the call of the recovery', () => {
  it('is an installation, an address and a reason', () => {
    const call = {
      deploymentId: 'fixture-deployment',
      email: 'Fixture@Example.test',
      reason: 'nobody can sign in',
    }
    expect(parseRecoveryCall(callWith())).toEqual({ ...call, resetPassword: false })
    expect(parseRecoveryCall([...callWith(), '--reset-password'])).toEqual({
      ...call,
      resetPassword: true,
    })
  })

  it.each([
    ['nothing', []],
    ['no installation', callWith({ '--deployment': undefined })],
    ['no address', callWith({ '--email': undefined })],
    ['no reason', callWith({ '--reason': undefined })],
    ['a blank reason', callWith({ '--reason': '  ' })],
    ['two addresses', [...callWith(), '--email', 'other@example.test']],
    ['an unknown option', [...callWith(), '--password', PASSWORD]],
    ['a password in its place', [...callWith(), '--reset-password', PASSWORD]],
    ['a password as the value of the switch', [...callWith(), `--reset-password=${PASSWORD}`]],
  ])('with %s gets the usage, and nothing of what was given', (_name, args) => {
    expect(refusalOf(args)).toBe(RECOVERY_USAGE)
  })

  it('takes a reason of 500 characters in one line', () => {
    expect(refusalOf(callWith({ '--reason': 'x'.repeat(500) }))).toBeNull()
    for (const reason of ['x'.repeat(501), 'two\nlines', 'a\u0007bell', 'an\u001b[31mescape']) {
      expect(refusalOf(callWith({ '--reason': reason }))).toMatch(/^--reason must be/)
    }
  })

  it('does not take what is no address', () => {
    for (const email of ['fixture', 'a@b', '\u212Aim@example.test', 'a@example.test b']) {
      expect(refusalOf(callWith({ '--email': email }))).toBe(
        `--email must be an address\n${RECOVERY_USAGE}`
      )
    }
  })
})

describe('the new password', () => {
  const read = (...chunks: (string | Buffer)[]) =>
    readNewPassword(Readable.from(chunks), new PassThrough())

  it('is the one line of the input', async () => {
    expect(await read(`${PASSWORD}\n`)).toBe(PASSWORD)
    expect(await read(`${PASSWORD}\r\n`)).toBe(PASSWORD)
    expect(await read('fixture-', 'placeholder')).toBe(PASSWORD)
    // Nothing is cut off: the sign-in does not either.
    expect(await read(` ${PASSWORD} \n`)).toBe(` ${PASSWORD} `)
    // A letter can come in two parts.
    const bytes = Buffer.from('pässwörter')
    expect(await read(bytes.subarray(0, 2), bytes.subarray(2))).toBe('pässwörter')
    // A pipe is not a terminal: DEL stays in the line.
    expect(await read(`${PASSWORD}\u007f\n`)).toBe(`${PASSWORD}\u007f`)
  })

  it.each([
    ['nothing', '', /between 8 and 256/],
    ['7 characters', 'x'.repeat(7), /between 8 and 256/],
    ['257 characters', 'x'.repeat(257), /between 8 and 256/],
    ['two lines', `${PASSWORD}\n${PASSWORD}\n`, /one line/],
    ['a second line that is empty', `${PASSWORD}\n\n`, /one line/],
    ['no text', Buffer.from([0x70, 0xe4, 0x73, 0x73, 0x77, 0x6f, 0x72, 0x74]), /UTF-8/],
  ])('is not %s', async (_name, input, message) => {
    const refusal = await read(input).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(RecoveryUsageError)
    expect((refusal as Error).message).toMatch(message)
    expect((refusal as Error).message).not.toContain(PASSWORD)
  })

  it('is not read to an end that does not come', async () => {
    const endless = Readable.from(
      (function* () {
        for (;;) yield 'x'.repeat(1_024)
      })()
    )
    await expect(readNewPassword(endless, new PassThrough())).rejects.toThrow(/too long/)
  })

  /** A terminal: it hands over keys and shows what the program writes. */
  function terminal() {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() })
    const messages = new PassThrough()
    return { input, messages, shown: () => String(messages.read() ?? '') }
  }

  async function typed(
    keys: string,
    term: string
  ): Promise<{ password: string; shown: string; raw: unknown[] }> {
    const previous = process.env.TERM
    process.env.TERM = term
    const { input, messages, shown } = terminal()
    try {
      const reading = readNewPassword(input, messages)
      input.write(keys)
      const password = await reading
      return {
        password,
        shown: shown(),
        raw: input.setRawMode.mock.calls,
      }
    } finally {
      if (previous === undefined) delete process.env.TERM
      else process.env.TERM = previous
    }
  }

  it('is asked for at a terminal, which does not show it', async () => {
    const { input, messages, shown } = terminal()
    const previous = process.env.TERM
    process.env.TERM = 'dumb'
    try {
      const reading = readNewPassword(input, messages)
      for (const key of `${PASSWORD}x\u007f`) input.write(key)
      input.write('\r')
      expect(await reading).toBe(PASSWORD)
      // Raw, so that the terminal itself does not show the keys, and as before afterwards.
      expect(input.setRawMode.mock.calls).toEqual([[true], [false]])
      expect(shown()).toBe('New password (8 to 256 characters, not shown while you type): \n')
      expect(shown()).not.toContain(PASSWORD)
    } finally {
      if (previous === undefined) delete process.env.TERM
      else process.env.TERM = previous
    }
  })

  it.each([
    ['DEL while TERM is dumb', `${PASSWORD}x\u007f\r`, 'dumb'],
    ['Backspace', `${PASSWORD}x\b\r`, 'xterm-256color'],
    ['DEL on an empty buffer', `\u007f${PASSWORD}\r`, 'dumb'],
    ['Backspace on an empty buffer', `\b${PASSWORD}\r`, 'dumb'],
    ['Ctrl+U', `wrong-password\u0015${PASSWORD}\r`, 'dumb'],
    ['LF', `${PASSWORD}\n`, 'dumb'],
    ['CR LF', `${PASSWORD}\r\n`, 'dumb'],
    ['paste', `${PASSWORD}\r`, 'dumb'],
  ] as const)('takes %s at a terminal', async (_name, keys, term) => {
    const result = await typed(keys, term)
    expect(result.password).toBe(PASSWORD)
    expect(result.shown).toBe('New password (8 to 256 characters, not shown while you type): \n')
    expect(result.shown).not.toContain(PASSWORD)
    expect(result.raw).toEqual([[true], [false]])
  })

  it('keeps a UTF-8 password after erase of one character', async () => {
    const previous = process.env.TERM
    process.env.TERM = 'dumb'
    const { input, messages, shown } = terminal()
    try {
      const reading = readNewPassword(input, messages)
      const bytes = Buffer.from('pässwörterx')
      input.write(bytes.subarray(0, 2))
      input.write(bytes.subarray(2))
      input.write('\u007f\r')
      expect(await reading).toBe('pässwörter')
      expect(shown()).toBe('New password (8 to 256 characters, not shown while you type): \n')
    } finally {
      if (previous === undefined) delete process.env.TERM
      else process.env.TERM = previous
    }
  })

  it('is not there when somebody stops at the terminal', async () => {
    for (const key of ['\u0003', '\u0004']) {
      const { input, messages } = terminal()
      const reading = readNewPassword(input, messages)
      input.write(key)
      await expect(reading).rejects.toThrow('no password was given')
    }
  })
})
