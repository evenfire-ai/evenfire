/**
 * The message copy of `POST /v1/runtime/provider-messages/authorize`, from the HTTP
 * route to the resolve request that control-api receives. The route, the handler and
 * the resolve client are the production ones; a local HTTP server stands for
 * control-api and answers that the sender is not linked.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { inspect } from 'node:util'
import { logger } from '../../logger'
import { handleProviderMessageAuthorization } from '../../main'
import { RPCServer } from '../../server'

// mcp-host reads its configuration at module load. The Host has the name in the fixture.
vi.hoisted(() => {
  process.env.CLERUM_ENABLE_AUTH = 'false'
  process.env.CLERUM_HOST_NAME = 'test-host'
})

const FIXTURE_NAME = 'refusedMessageAuthorizeBody.json'
const FIXTURE_TEXT = readFileSync(
  path.resolve(__dirname, '../../__tests__/fixtures', FIXTURE_NAME),
  'utf8'
)
/** The body channel-reader sends for a Slack message; its own test compares it with the real one. */
const AUTHORIZE_BODY = JSON.parse(FIXTURE_TEXT) as {
  providerIdentity: {
    medium: string
    providerUserId: string
    providerWorkspaceId: string
    providerChannelId: string
    providerEventId: string
    providerTarget: Record<string, string>
  }
  message: { id: string; text: string }
}

const RESOLVE_PATH = '/api/v1/workflow-approval-mediums/resolve'
const NOT_LINKED_ANSWER =
  '{"authorized":false,"reason":"unresolved","noticeReason":"no_match"}' as const
const ENV_KEYS = [
  'MCP_HOST_GATEWAY_URL',
  'MCP_HOST_WORKFLOW_CONTROL_TOKEN',
  'MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE',
  'MCP_HOST_RUNTIME_AUTH_STATE_DIR',
  'MCP_HOST_RUNTIME_ACCESS_TOKEN',
  'MCP_HOST_RUNTIME_REFRESH_TOKEN',
]

describe('the message copy of a provider message authorization', () => {
  let controlApi: http.Server
  let host: RPCServer
  let hostUrl: string
  let stateDir: string
  /** Every request control-api received, whatever its path. */
  const received: Array<{ path?: string; body: Record<string, unknown> }> = []
  const savedEnv: Record<string, string | undefined> = {}

  beforeAll(async () => {
    controlApi = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        received.push({
          path: req.url,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        })
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'medium_account_not_found' }))
      })
    })
    await new Promise<void>(done => controlApi.listen(0, '127.0.0.1', done))
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-authorize-message-copy-'))
    host = new RPCServer(0)
    host.onProviderMessageAuthorization(handleProviderMessageAuthorization)
    await host.start()
    const listening = (host as unknown as { server: { address: () => AddressInfo } }).server
    hostUrl = `http://127.0.0.1:${listening.address().port}`
  })

  afterAll(async () => {
    await host.stop()
    await new Promise<void>(done => controlApi.close(() => done()))
    await fs.rm(stateDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    const { port } = controlApi.address() as AddressInfo
    process.env.MCP_HOST_GATEWAY_URL = `http://127.0.0.1:${port}`
    process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN = 'fixture-workflow-control-token'
    process.env.MCP_HOST_RUNTIME_AUTH_STATE_DIR = stateDir
    delete process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE
    delete process.env.MCP_HOST_RUNTIME_ACCESS_TOKEN
    delete process.env.MCP_HOST_RUNTIME_REFRESH_TOKEN
    received.length = 0
  })

  afterEach(() => {
    vi.restoreAllMocks()
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  async function authorize(body: unknown): Promise<{ status: number; body: string }> {
    const { providerIdentity } = AUTHORIZE_BODY
    const response = await fetch(`${hostUrl}/v1/runtime/provider-messages/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-clerum-edge-caller': 'channel-reader',
        'x-clerum-edge-host-ref': providerIdentity.providerTarget.hostRef,
        'x-clerum-edge-channel-type': providerIdentity.medium,
        'x-clerum-edge-channel-id': providerIdentity.providerChannelId,
        'x-clerum-edge-sender': providerIdentity.providerUserId,
      },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.text() }
  }

  const withMessage = (message: unknown) => ({
    providerIdentity: AUTHORIZE_BODY.providerIdentity,
    message,
  })

  it('reads the same fixture as channel-reader', () => {
    const channelReaderCopy = readFileSync(
      path.resolve(__dirname, '../../../../channel-reader/src/__tests__/fixtures', FIXTURE_NAME),
      'utf8'
    )

    expect(FIXTURE_TEXT).toBe(channelReaderCopy)
  })

  it('passes the copy of a real channel-reader body to resolve, next to the identity', async () => {
    await expect(authorize(AUTHORIZE_BODY)).resolves.toEqual({
      status: 200,
      body: NOT_LINKED_ANSWER,
    })

    const { medium, providerUserId, providerWorkspaceId, providerChannelId, providerTarget } =
      AUTHORIZE_BODY.providerIdentity
    expect(received).toEqual([
      {
        path: RESOLVE_PATH,
        body: {
          providerIdentity: {
            medium,
            providerUserId,
            providerWorkspaceId,
            providerChannelId,
            providerTarget,
          },
          message: AUTHORIZE_BODY.message,
        },
      },
    ])
  })

  it('sends no message to resolve when the request has none, as an older channel-reader does', async () => {
    await expect(authorize({ providerIdentity: AUTHORIZE_BODY.providerIdentity })).resolves.toEqual(
      { status: 200, body: NOT_LINKED_ANSWER }
    )

    expect(received).toHaveLength(1)
    expect(Object.keys(received[0]!.body)).toEqual(['providerIdentity'])
  })

  it.each([
    { name: 'an empty text', message: { id: '1', text: '' } },
    { name: 'an id of 256 units', message: { id: 'i'.repeat(256), text: 'question' } },
    { name: 'a text of 300 units', message: { id: '1', text: 't'.repeat(300) } },
    { name: 'half a surrogate pair', message: { id: '1', text: `${'t'.repeat(298)}\uD83D…` } },
  ])('accepts $name', async ({ message }) => {
    await expect(authorize(withMessage(message))).resolves.toEqual({
      status: 200,
      body: NOT_LINKED_ANSWER,
    })

    expect(received).toHaveLength(1)
    expect(received[0]!.body.message).toEqual(message)
  })

  it('passes on only the id and the text', async () => {
    await authorize(withMessage({ id: '1', text: 'question', attachments: ['fixture.txt'] }))

    expect(received).toHaveLength(1)
    expect(received[0]!.body.message).toEqual({ id: '1', text: 'question' })
  })

  it.each([
    { name: 'null', message: null },
    { name: 'a string', message: 'question' },
    { name: 'an array', message: ['1', 'question'] },
    { name: 'no id', message: { text: 'question' } },
    { name: 'an empty id', message: { id: '', text: 'question' } },
    { name: 'a numeric id', message: { id: 1, text: 'question' } },
    { name: 'an id of 257 units', message: { id: 'i'.repeat(257), text: 'question' } },
    { name: 'no text', message: { id: '1' } },
    { name: 'a text that is no string', message: { id: '1', text: 5 } },
    { name: 'a text of 301 units', message: { id: '1', text: 't'.repeat(301) } },
  ])('refuses a message with $name and asks control-api nothing', async ({ message }) => {
    await expect(authorize(withMessage(message))).resolves.toEqual({
      status: 400,
      body: '{"error":"message must have an id of 1 to 256 characters and a text of at most 300"}',
    })
    expect(received).toEqual([])

    // Witness: the same request with a valid copy reaches control-api.
    await authorize(AUTHORIZE_BODY)
    expect(received).toHaveLength(1)
  })

  it('logs the refusal without the text', async () => {
    const logged: string[] = []
    const record = (...args: unknown[]): void => {
      logged.push(inspect(args, { depth: Infinity, showHidden: true }))
    }
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(logger, level).mockImplementation(record as never)
      vi.spyOn(console, level).mockImplementation(record)
    }
    vi.spyOn(console, 'log').mockImplementation(record)
    const text = 'words-only-the-operator-reads'

    await authorize(withMessage({ id: '1', text }))

    expect(received).toHaveLength(1)
    expect(received[0]!.body.message).toEqual({ id: '1', text })
    expect(
      logged.filter(line => line.includes('Provider message authorization failed closed'))
    ).toHaveLength(1)
    expect(logged.filter(line => line.includes(text))).toEqual([])
  })
})
