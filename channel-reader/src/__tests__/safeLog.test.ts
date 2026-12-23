import { afterEach, describe, expect, it, vi } from 'vitest'
import { LogLevel, WebClient } from '@slack/web-api'
import { Api, HttpError } from 'grammy'
import net from 'node:net'
import { format } from 'node:util'
import { logCaughtError } from '../safeLog'

const MARKER = 'xoxb-probe-marker-not-a-secret'
/** A Telegram-bot-token-shaped value built at runtime; the log must not carry it. */
const TELEGRAM_TOKEN = ['123456789', `fake${'A'.repeat(31)}`].join(':')

/** A loopback port that was bound and then released, so a request to it is refused. */
async function closedPort(): Promise<number> {
  return new Promise<number>(resolve => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const chosen = address && typeof address === 'object' ? address.port : 0
      server.close(() => resolve(chosen))
    })
  })
}

async function slackTransportError(): Promise<unknown> {
  const port = await closedPort()
  const client = new WebClient(MARKER, {
    slackApiUrl: `http://127.0.0.1:${port}/api/`,
    logLevel: LogLevel.ERROR,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
  })
  try {
    await client.chat.update({ channel: 'C1', ts: '1.1', text: 'x' })
  } catch (err) {
    return err
  }
  throw new Error('expected the closed port to fail the Slack call')
}

describe('logCaughtError', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('logs a Slack transport failure without the request headers', async () => {
    const err = await slackTransportError()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    logCaughtError('error', 'slack_connect_failed', err)
    const printed = errorSpy.mock.calls.map(call => format(...call)).join('\n')
    expect(printed).toContain('slack_webapi_request_error')
    expect(printed).not.toContain(MARKER)
    expect(printed).not.toMatch(/authorization:\s*bearer/i)
  })

  describe('the code of a wrapped failure is logged as cause', () => {
    /** Logs `err` and returns the printed text and its parsed line. */
    function logged(err: unknown): { printed: string; line: Record<string, unknown> } {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      logCaughtError('error', 'rpc_send_failed', err)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const printed = format(...errorSpy.mock.calls[0]!)
      return { printed, line: JSON.parse(printed) as Record<string, unknown> }
    }

    it('logs the network code behind fetch failed as cause', async () => {
      const port = await closedPort()
      let err: unknown
      try {
        await fetch(`http://127.0.0.1:${port}/`)
      } catch (caught) {
        err = caught
      }
      // Witness: the real fetch failure wraps a network error with a code.
      expect(err).toBeInstanceOf(TypeError)
      expect((err as Error).message).toBe('fetch failed')
      const code = (err as { cause?: { code?: unknown } }).cause?.code
      expect(typeof code).toBe('string')
      expect(code).not.toBe('')

      const { line } = logged(err)

      expect(line.name).toBe('TypeError')
      expect(line.cause).toBe(code)
    })

    it('logs the network code when the fetch failure is itself wrapped', async () => {
      const port = await closedPort()
      const failure = await fetch(`http://127.0.0.1:${port}/`).catch((caught: unknown) => caught)
      const code = (failure as { cause?: { code?: unknown } }).cause?.code
      // Witness: the real fetch failure wraps a network error with a code.
      expect(typeof code).toBe('string')

      const { line } = logged(new Error('the provider request failed', { cause: failure }))

      expect(line.cause).toBe(code)
    })

    it('logs the code behind a grammY HttpError and never its message', async () => {
      const port = await closedPort()
      const api = new Api(TELEGRAM_TOKEN, { apiRoot: `http://127.0.0.1:${port}` })
      let err: unknown
      try {
        await api.getMe()
      } catch (caught) {
        err = caught
      }
      // Witnesses: the wrapped failure has a code, and its message holds the token.
      expect(err).toBeInstanceOf(HttpError)
      const wrapped = (err as HttpError).error as { message?: unknown; code?: unknown }
      expect(String(wrapped.message)).toContain(TELEGRAM_TOKEN)
      expect(typeof wrapped.code).toBe('string')
      expect(wrapped.code).not.toBe('')

      const { printed, line } = logged(err)

      expect(line.cause).toBe(wrapped.code)
      expect(printed).not.toContain(TELEGRAM_TOKEN)
      expect(printed).not.toContain('/bot')
    })

    it('adds no cause key when the error wraps nothing', () => {
      // Witness: the same error is logged with a cause once it wraps a failure with a code.
      const wrapping = logged(
        Object.assign(new Error('plain'), { cause: { code: 'ECONNREFUSED' } })
      )
      expect(wrapping.line.cause).toBe('ECONNREFUSED')
      vi.restoreAllMocks()

      const { line } = logged(new Error('plain'))

      expect(line.message).toBe('plain')
      expect(Object.keys(line).sort()).toEqual(['code', 'level', 'message', 'msg', 'name'])
    })

    it('redacts a token-shaped cause code', () => {
      const { printed, line } = logged(
        Object.assign(new TypeError('fetch failed'), { cause: { code: MARKER } })
      )

      expect(line.name).toBe('TypeError')
      expect(line.cause).toBe('[redacted]')
      expect(printed).not.toContain(MARKER)
    })

    it('cuts a long cause code at 120 characters', () => {
      const { line } = logged(
        Object.assign(new TypeError('fetch failed'), { cause: { code: 'E'.repeat(300) } })
      )

      expect(line.name).toBe('TypeError')
      expect(line.cause).toBe('E'.repeat(120))
    })

    it('adds no cause key when the cause code is not a string', () => {
      // Witness: the same code as a string is logged as cause.
      const text = logged(Object.assign(new TypeError('fetch failed'), { cause: { code: '42' } }))
      expect(text.line.cause).toBe('42')
      vi.restoreAllMocks()

      const { line } = logged(Object.assign(new TypeError('fetch failed'), { cause: { code: 42 } }))

      expect(line.name).toBe('TypeError')
      expect(line).not.toHaveProperty('cause')
    })

    it('adds no cause key when the cause is not an object', () => {
      // Witness: the same text as the code of an object cause is logged as cause.
      const nested = logged(
        Object.assign(new TypeError('fetch failed'), { cause: { code: 'text' } })
      )
      expect(nested.line.cause).toBe('text')
      vi.restoreAllMocks()

      const { line } = logged(Object.assign(new TypeError('fetch failed'), { cause: 'text' }))

      expect(line.name).toBe('TypeError')
      expect(line).not.toHaveProperty('cause')
    })
  })
})
