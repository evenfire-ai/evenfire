/**
 * The revoke filter main.ts builds for a Teams sender at message admission
 * (`handleIncomingMessage`) carries the tenant-wide directory id, lower-cased,
 * so a revoke from one bot ends the same person's records on another bot of
 * the tenant (B-06).
 *
 * The handler is driven through main.ts's RPC server with the seams the
 * session-release model uses. The control-api resolve answer is read from
 * tests/contracts/control-api-resolve-response-bodies.json and served by a
 * local HTTP server at the resolve client's base URL, as in the round-trip test.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AgentStateMachine } from '../agent/stateMachine'
import { config } from '../config'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { mainRpcTestSeams } from '../main'
import { MessageQueue } from '../queue/messageQueue'
import type { ProviderIdentity } from '../server/types'

interface RecordedResolveAnswer {
  case: string
  status: number
  body: Record<string, unknown>
}

const RECORDED_ANSWERS = (
  JSON.parse(
    readFileSync(
      path.resolve(__dirname, '../../../tests/contracts/control-api-resolve-response-bodies.json'),
      'utf8'
    )
  ) as { cases: RecordedResolveAnswer[] }
).cases

function recordedAnswer(name: string): RecordedResolveAnswer {
  const found = RECORDED_ANSWERS.find(entry => entry.case === name)
  if (!found) throw new Error(`No recorded resolve answer named "${name}"`)
  return found
}

const RESOLVE_PATH = '/api/v1/workflow-approval-mediums/resolve'
const CONTROL_TOKEN = 'fixture-workflow-control-token'
const TENANT = 'teams-tenant-fixture-1'
// The default `aadObjectId` of workflow-approval-request-reader/test/fixtures/teamsActivity.ts.
const DIRECTORY_USER_ID = 'A1B2C3D4-e5f6-4a7b-8C9D-0e1f2a3b4c5d'
const SENDER = '29:bot-b-user'
const CHAT = 'a:teams-callers-conversation'

function teamsIdentity(): ProviderIdentity {
  return {
    medium: 'teams',
    providerUserId: SENDER,
    providerWorkspaceId: TENANT,
    providerDirectoryUserId: DIRECTORY_USER_ID.toUpperCase(),
    providerChannelId: CHAT,
    providerChannelType: 'personal',
    providerTarget: {
      hostRef: config.hostName,
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-b',
    },
  }
}

/** The channel-reader edge headers for the Teams conversation. */
function edgeHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-clerum-edge-caller': 'channel-reader',
    'x-clerum-edge-host-ref': config.hostName,
    'x-clerum-edge-channel-type': 'teams',
    'x-clerum-edge-channel-id': CHAT,
    'x-clerum-edge-sender': SENDER,
  }
}

describe('main.ts Teams revoke filters carry the tenant-wide directory id', () => {
  let resolveServer: http.Server
  let rpcServer: { stop(): Promise<void> } | null = null
  let rpcBaseUrl = ''
  let stateDir: string
  let answer: RecordedResolveAnswer | null = null
  const resolveRequests: unknown[] = []
  const savedEnv: Record<string, string | undefined> = {}
  const ENV_KEYS = [
    'MCP_HOST_GATEWAY_URL',
    'MCP_HOST_WORKFLOW_CONTROL_TOKEN',
    'MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE',
    'MCP_HOST_RUNTIME_AUTH_STATE_DIR',
    'MCP_HOST_RUNTIME_ACCESS_TOKEN',
    'MCP_HOST_RUNTIME_REFRESH_TOKEN',
  ]
  const origServerPort = config.serverPort
  let agent: AgentStateMachine
  let reconcile: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    resolveServer = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        if (req.url !== RESOLVE_PATH || !answer) {
          res.writeHead(599, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'unexpected_request_in_callers_test' }))
          return
        }
        resolveRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        res.writeHead(answer.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer.body))
      })
    })
    await new Promise<void>(done => resolveServer.listen(0, '127.0.0.1', done))
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-teams-directory-callers-'))
    config.serverPort = 0
    const server = await mainRpcTestSeams.startRPCServer()
    rpcServer = server
    const address = (server as unknown as { server: http.Server }).server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port')
    rpcBaseUrl = `http://127.0.0.1:${address.port}`
  })

  afterAll(async () => {
    await rpcServer?.stop()
    config.serverPort = origServerPort
    await new Promise<void>(done => resolveServer.close(() => done()))
    await fs.rm(stateDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    const { port } = resolveServer.address() as AddressInfo
    process.env.MCP_HOST_GATEWAY_URL = `http://127.0.0.1:${port}`
    process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN = CONTROL_TOKEN
    process.env.MCP_HOST_RUNTIME_AUTH_STATE_DIR = stateDir
    delete process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE
    delete process.env.MCP_HOST_RUNTIME_ACCESS_TOKEN
    delete process.env.MCP_HOST_RUNTIME_REFRESH_TOKEN
    resolveRequests.length = 0
    answer = recordedAnswer('sender whose email matches no user')
    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    agent = mainRpcTestSeams.createAgent(queue, lifecycle)
    reconcile = vi.spyOn(agent, 'reconcileChannelIdentity')
    mainRpcTestSeams.setAgent(agent)
    mainRpcTestSeams.setMessageQueue(queue)
    mainRpcTestSeams.setTaskLifecycle(lifecycle)
  })

  afterEach(async () => {
    mainRpcTestSeams.setAgent(null)
    mainRpcTestSeams.setMessageQueue(null)
    mainRpcTestSeams.setTaskLifecycle(null)
    reconcile.mockRestore()
    await agent.stop()
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  const expectedFilterFields = {
    medium: 'teams',
    providerDirectoryUserId: DIRECTORY_USER_ID.toLowerCase(),
    channelScope: null,
    liveLinkedUserId: null,
  }

  it('a refused Teams message revokes by the lower-cased directory id', async () => {
    const res = await fetch(`${rpcBaseUrl}/v1/runtime/messages?async=true`, {
      method: 'POST',
      headers: edgeHeaders(),
      body: JSON.stringify({
        content: 'Hello from bot B',
        channelType: 'teams',
        channelId: CHAT,
        sender: SENDER,
        timestamp: new Date().toISOString(),
        messageId: 'm-teams-directory-admission',
        hostRef: config.hostName,
        providerIdentity: teamsIdentity(),
      }),
    })
    const body = (await res.json()) as { error?: { code: string } }

    // Witness: the admission refused the sender after one resolve request.
    expect(body.error?.code).toBe('CHANNEL_IDENTITY_UNRESOLVED')
    expect(resolveRequests).toHaveLength(1)
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile.mock.calls[0]![0]).toMatchObject(expectedFilterFields)
  })
})
