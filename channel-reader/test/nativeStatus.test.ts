import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { SlackAdapter } from '../src/channels/slack'
import { slackErrorCode } from '../src/channels/slackDelivery'

const slackApi = vi.hoisted(() => {
  // Importing SlackAdapter pulls in ../src/config, which throws at module-load
  // time when CLERUM_HOST_REF is unset.
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
  return { url: '' }
})

// The real client with the options of the adapter, pointed at a local server.
vi.mock('@slack/web-api', async importOriginal => {
  const actual = await importOriginal<typeof import('@slack/web-api')>()
  class LocalWebClient extends actual.WebClient {
    constructor(token?: string, options?: ConstructorParameters<typeof actual.WebClient>[1]) {
      super(token, { ...options, slackApiUrl: slackApi.url })
    }
  }
  return { ...actual, WebClient: LocalWebClient }
})

const CHANNEL = 'C0BQ94Y3MS4'
const THREAD = '1710000000.000001'

type Answer = (res: http.ServerResponse) => void

const json =
  (body: unknown): Answer =>
  res => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

/** The arguments of each status call that reached the server. */
let statusCalls: Array<Record<string, string>>
let answerStatus: Answer
let server: http.Server
let adapter: SlackAdapter

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  statusCalls = []
  answerStatus = json({ ok: true })
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => (body += String(chunk)))
    req.on('end', () => {
      if (req.url !== '/api/assistant.threads.setStatus') {
        json({ ok: true, user: 'reader' })(res)
        return
      }
      statusCalls.push(Object.fromEntries(new URLSearchParams(body)))
      answerStatus(res)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { address, port } = server.address() as AddressInfo
  slackApi.url = `http://${address}:${port}/api/`
  adapter = new SlackAdapter()
  await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
  expect(adapter.canDeliver()).toBe(true)
})

afterEach(async () => {
  await adapter.disconnect()
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  vi.restoreAllMocks()
})

/** The error `setRunStatus` rejects with. */
async function refusedStatus(): Promise<unknown> {
  return adapter.setRunStatus(CHANNEL, THREAD, { kind: 'thinking' }).then(
    () => {
      throw new Error('expected the status call to reject')
    },
    (err: unknown) => err
  )
}

describe('SlackAdapter.setRunStatus arguments', () => {
  it('sends a fixed status and fixed phrases while the run thinks', async () => {
    await adapter.setRunStatus(CHANNEL, THREAD, { kind: 'thinking' })

    expect(statusCalls).toEqual([
      {
        channel_id: CHANNEL,
        thread_ts: THREAD,
        status: 'is thinking…',
        loading_messages: JSON.stringify(['Thinking…', 'Working on it…', 'Still working on it…']),
      },
    ])
  })

  it('sends the text of a step as the status and as its only phrase', async () => {
    await adapter.setRunStatus(CHANNEL, THREAD, { kind: 'step', text: 'Using GitHub' })

    expect(statusCalls).toEqual([
      {
        channel_id: CHANNEL,
        thread_ts: THREAD,
        status: 'Using GitHub',
        loading_messages: JSON.stringify(['Using GitHub']),
      },
    ])
  })

  it('clears with an empty status and no phrase', async () => {
    await adapter.setRunStatus(CHANNEL, THREAD, { kind: 'clear' })

    expect(statusCalls).toEqual([{ channel_id: CHANNEL, thread_ts: THREAD, status: '' }])
  })
})

describe('SlackAdapter.setRunStatus client options', () => {
  it('rejects with the code of a refusal', async () => {
    answerStatus = json({ ok: false, error: 'channel_not_found' })

    expect(slackErrorCode(await refusedStatus())).toBe('channel_not_found')
    expect(statusCalls).toHaveLength(1)
  })

  it('rejects a rate-limited call at once', async () => {
    answerStatus = res => {
      res.writeHead(429, { 'retry-after': '2' })
      res.end()
    }
    const started = Date.now()

    expect(slackErrorCode(await refusedStatus())).toBe('slack_webapi_rate_limited_error')
    expect(Date.now() - started).toBeLessThan(1_500)
    expect(statusCalls).toHaveLength(1)
  })

  it('does not try a failed call again', async () => {
    answerStatus = res => {
      res.writeHead(500)
      res.end()
    }

    // The SDK would try again after about a second.
    expect(slackErrorCode(await refusedStatus())).toBe('slack_webapi_http_error')
    expect(statusCalls).toHaveLength(1)
  })

  it('gives up after 5 s on a server that does not answer', async () => {
    answerStatus = () => undefined
    const started = Date.now()

    const err = await refusedStatus()

    expect(slackErrorCode(err)).toBe('slack_webapi_request_error')
    expect(String((err as Error).message)).toContain('timeout')
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_500)
    expect(Date.now() - started).toBeLessThan(8_000)
    expect(statusCalls).toHaveLength(1)
  }, 10_000)

  it('rejects without a call once the adapter is disconnected', async () => {
    await adapter.setRunStatus(CHANNEL, THREAD, { kind: 'clear' })
    await adapter.disconnect()

    await expect(adapter.setRunStatus(CHANNEL, THREAD, { kind: 'clear' })).rejects.toThrow(
      'slack_not_connected'
    )
    // Only the call made while connected reached the server.
    expect(statusCalls).toHaveLength(1)
  })
})
