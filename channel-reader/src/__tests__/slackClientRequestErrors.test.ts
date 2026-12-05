/**
 * CR-01: every Slack client of the adapter is built with `SLACK_WEB_CLIENT_OPTIONS`,
 * so a request error (`slack_webapi_request_error`) carries no `original`.
 *
 * The SDK is the real `WebClient`. The subclass below keeps the options the
 * adapter passes and changes only the API URL (a local listener) and the retry
 * policy. `retries: 0` keeps the main client's default policy (ten retries in
 * about thirty minutes) out of the test; retries do not change `original`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import util from 'node:util'
import { SlackAdapter } from '../channels/slack'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const target = vi.hoisted(() => ({ url: '' }))

vi.mock('@slack/web-api', async importOriginal => {
  const actual = await importOriginal<typeof import('@slack/web-api')>()
  class RoutedWebClient extends actual.WebClient {
    constructor(token?: string, options: Record<string, unknown> = {}) {
      super(token, { ...options, slackApiUrl: target.url, retryConfig: { retries: 0 } })
    }
  }
  return { ...actual, WebClient: RoutedWebClient }
})

const SLACK_FIXTURE_TOKEN = 'xoxb-fixture-cr01-token'

function apiUrl(server: net.Server | http.Server): string {
  const { address, port } = server.address() as AddressInfo
  return `http://${address}:${port}/api/`
}

function listen(server: net.Server | http.Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
}

function close(server: net.Server | http.Server): Promise<void> {
  return new Promise<void>(resolve => server.close(() => resolve()))
}

function expectFixtureValuesAbsent(text: string): void {
  expect(text).not.toContain(SLACK_FIXTURE_TOKEN)
  expect(text).not.toContain('Bearer')
}

afterEach(() => {
  vi.restoreAllMocks()
  target.url = ''
})

describe('CR-01 · Slack client options and error logging', () => {
  it('CR01-T1 · a connect request error carries no original and logs once', async () => {
    // A port that refuses connections: listen, read the address, close.
    const refusing = net.createServer()
    await listen(refusing)
    target.url = apiUrl(refusing)
    await close(refusing)

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_FIXTURE_TOKEN })

    // Liveness: the connect catch ran and logged the SDK request error once,
    // as one structured line (logCaughtError in src/safeLog.ts).
    expect(errorSpy).toHaveBeenCalledTimes(1)
    const args = errorSpy.mock.calls[0]!
    expect(args).toHaveLength(1)
    const line = JSON.parse(String(args[0])) as Record<string, unknown>
    expect(line.msg).toBe('slack_connect_failed')
    expect(line.code).toBe('slack_webapi_request_error')
    expect(line).not.toHaveProperty('original')
    expectFixtureValuesAbsent(util.format(...args))
    for (const arg of args) expectFixtureValuesAbsent(util.inspect(arg, { depth: null }))
  })

  it('CR01-T2 · a rethrown send request error carries no original', async () => {
    let postMessageRequests = 0
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/auth.test') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, user: 'bot', user_id: 'U_BOT', team_id: 'T1' }))
        return
      }
      if (req.url === '/api/chat.postMessage') {
        postMessageRequests += 1
        req.socket.destroy()
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'unknown_method' }))
    })
    await listen(server)
    try {
      target.url = apiUrl(server)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(console, 'log').mockImplementation(() => {})
      const adapter = new SlackAdapter(null)
      await adapter.connect({ slackBotToken: SLACK_FIXTURE_TOKEN })
      expect(errorSpy).not.toHaveBeenCalled()

      const err = (await adapter.sendMessage('C0CR01', 'hi').catch((e: unknown) => e)) as Error & {
        code?: unknown
      }

      // Liveness: the send reached the API once and the adapter logged the failure once.
      expect(postMessageRequests).toBe(1)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const args = errorSpy.mock.calls[0]!
      expect(args).toHaveLength(1)
      const line = JSON.parse(String(args[0])) as Record<string, unknown>
      expect(line.msg).toBe('slack_api_error')
      expect(line.op).toBe('chat.postMessage')
      expect(line.code).toBe('slack_webapi_request_error')

      expect(err).toBeInstanceOf(Error)
      expect(err.code).toBe('slack_webapi_request_error')
      expect(err).not.toHaveProperty('original')
      // What a caller that logs the rethrown error prints.
      expectFixtureValuesAbsent(util.inspect(err, { depth: null }))
      expectFixtureValuesAbsent(util.format(...args))
      for (const arg of args) expectFixtureValuesAbsent(util.inspect(arg, { depth: null }))
    } finally {
      server.closeAllConnections()
      await close(server)
    }
  })
})
