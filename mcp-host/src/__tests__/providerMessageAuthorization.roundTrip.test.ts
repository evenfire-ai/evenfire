/**
 * Round trip of the control-api resolve answers through the real resolve
 * client and the authorize handler.
 *
 * Every answer is read from tests/contracts/control-api-resolve-response-bodies.json,
 * which control-api's resolve route test compares with the live route. A local
 * HTTP server at the resolve client's base URL serves the recorded status and
 * body unchanged, so `resolveProviderWorkflowCallerContext` parses them itself:
 * this file does not mock the client module (the sibling handler test does).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { resolve } from 'node:path'
import type { AgentStateMachine } from '../agent/stateMachine'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { handleProviderMessageAuthorization, mainRpcTestSeams } from '../main'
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
      resolve(__dirname, '../../../tests/contracts/control-api-resolve-response-bodies.json'),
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

const identity: ProviderIdentity = {
  medium: 'slack',
  providerUserId: 'U_ROUND_TRIP',
  providerWorkspaceId: 'T_ROUND_TRIP',
  providerChannelId: 'C_ROUND_TRIP',
  providerChannelType: 'channel',
  providerEventId: 'evt-round-trip',
  providerTarget: {
    hostRef: 'agents/round-trip-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'round-trip-slack-a',
  },
}

describe('provider message authorization over the recorded resolve answers', () => {
  let server: http.Server
  let stateDir: string
  let answer: RecordedResolveAnswer | null = null
  const resolveRequests: Array<{ method?: string; authorization?: string; body: unknown }> = []
  const savedEnv: Record<string, string | undefined> = {}
  const ENV_KEYS = [
    'MCP_HOST_GATEWAY_URL',
    'MCP_HOST_WORKFLOW_CONTROL_TOKEN',
    'MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE',
    'MCP_HOST_RUNTIME_AUTH_STATE_DIR',
    'MCP_HOST_RUNTIME_ACCESS_TOKEN',
    'MCP_HOST_RUNTIME_REFRESH_TOKEN',
  ]
  let agent: AgentStateMachine
  let reconcile: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        if (req.url !== RESOLVE_PATH || !answer) {
          res.writeHead(599, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'unexpected_request_in_round_trip_test' }))
          return
        }
        resolveRequests.push({
          method: req.method,
          authorization: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        })
        res.writeHead(answer.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer.body))
      })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-authorize-round-trip-'))
  })

  afterAll(async () => {
    await new Promise<void>(done => server.close(() => done()))
    await fs.rm(stateDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    const { port } = server.address() as AddressInfo
    process.env.MCP_HOST_GATEWAY_URL = `http://127.0.0.1:${port}`
    process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN = CONTROL_TOKEN
    process.env.MCP_HOST_RUNTIME_AUTH_STATE_DIR = stateDir
    delete process.env.MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE
    delete process.env.MCP_HOST_RUNTIME_ACCESS_TOKEN
    delete process.env.MCP_HOST_RUNTIME_REFRESH_TOKEN
    resolveRequests.length = 0
    answer = null
    agent = mainRpcTestSeams.createAgent(new MessageQueue(), new TaskLifecycle())
    reconcile = vi.spyOn(agent, 'reconcileChannelIdentity')
    mainRpcTestSeams.setAgent(agent)
  })

  afterEach(async () => {
    mainRpcTestSeams.setAgent(null)
    reconcile.mockRestore()
    await agent.stop()
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  function expectOneResolveRequest(): void {
    expect(resolveRequests).toHaveLength(1)
    expect(resolveRequests[0]).toMatchObject({
      method: 'POST',
      authorization: `Bearer ${CONTROL_TOKEN}`,
      body: {
        providerIdentity: {
          medium: 'slack',
          providerUserId: 'U_ROUND_TRIP',
          providerWorkspaceId: 'T_ROUND_TRIP',
          providerChannelId: 'C_ROUND_TRIP',
          providerTarget: {
            hostRef: 'agents/round-trip-host',
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'round-trip-slack-a',
          },
        },
      },
    })
  }

  it.each([['bot token without the email lookup scope'], ['slack lookup provider failure']])(
    'a %s answer is an error with no reconcile',
    async caseName => {
      answer = recordedAnswer(caseName)

      await expect(
        handleProviderMessageAuthorization({ providerIdentity: identity })
      ).resolves.toEqual({ authorized: false, reason: 'error' })

      // Witness: the recorded answer reached the client through one real request.
      expectOneResolveRequest()
      expect(reconcile).not.toHaveBeenCalled()
    }
  )

  it('an answer for a sender whose email matches no user is unresolved and revokes the key in every channel', async () => {
    answer = recordedAnswer('sender whose email matches no user')

    await expect(
      handleProviderMessageAuthorization({ providerIdentity: identity })
    ).resolves.toEqual({
      authorized: false,
      reason: 'unresolved',
      noticeReason: 'no_match',
    })

    expectOneResolveRequest()
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile.mock.calls[0]![0]).toStrictEqual({
      medium: 'slack',
      workspaceOrTargetKey: 'T_ROUND_TRIP',
      providerUserId: 'U_ROUND_TRIP',
      providerDirectoryUserId: null,
      channelScope: null,
      liveLinkedUserId: null,
    })
  })

  it('a Teams sender with no match revokes by the tenant-wide directory id', async () => {
    answer = recordedAnswer('sender whose email matches no user')
    // The default `aadObjectId` of workflow-approval-request-reader/test/fixtures/teamsActivity.ts,
    // upper-cased: control-api keys a Teams person by the lower-cased object id.
    const directoryUserId = 'A1B2C3D4-e5f6-4a7b-8C9D-0e1f2a3b4c5d'
    const teamsIdentity: ProviderIdentity = {
      medium: 'teams',
      providerUserId: '29:bot-b-user',
      providerWorkspaceId: 'teams-tenant-fixture-1',
      providerDirectoryUserId: directoryUserId.toUpperCase(),
      providerChannelId: 'a:teams-conversation-b',
      providerChannelType: 'personal',
      providerTarget: {
        hostRef: 'agents/round-trip-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'round-trip-teams-b',
      },
    }

    await expect(
      handleProviderMessageAuthorization({ providerIdentity: teamsIdentity })
    ).resolves.toEqual({
      authorized: false,
      reason: 'unresolved',
      noticeReason: 'no_match',
    })

    // Witness: the recorded answer reached the client through one real request.
    expect(resolveRequests).toHaveLength(1)
    expect(resolveRequests[0]).toMatchObject({
      method: 'POST',
      body: { providerIdentity: { medium: 'teams', providerUserId: '29:bot-b-user' } },
    })
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile.mock.calls[0]![0]).toStrictEqual({
      medium: 'teams',
      workspaceOrTargetKey: 'teams-tenant-fixture-1',
      providerUserId: '29:bot-b-user',
      providerDirectoryUserId: directoryUserId.toLowerCase(),
      channelScope: null,
      liveLinkedUserId: null,
    })
  })

  it('an access-denied answer is unresolved and its revoke names the receiving CommunicationChannel', async () => {
    answer = recordedAnswer('matched user without access to the receiving channel')

    await expect(
      handleProviderMessageAuthorization({ providerIdentity: identity })
    ).resolves.toEqual({
      authorized: false,
      reason: 'unresolved',
      noticeReason: 'missing_channel_grant',
    })

    expectOneResolveRequest()
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile.mock.calls[0]![0]).toStrictEqual({
      medium: 'slack',
      workspaceOrTargetKey: 'T_ROUND_TRIP',
      providerUserId: 'U_ROUND_TRIP',
      providerDirectoryUserId: null,
      channelScope: 'C_ROUND_TRIP',
      liveLinkedUserId: null,
      communicationChannelRef: 'channels/round-trip-slack-a',
    })
  })

  it('a first email match is authorized and reconciles with the live user', async () => {
    answer = recordedAnswer('first email match')

    await expect(
      handleProviderMessageAuthorization({ providerIdentity: identity })
    ).resolves.toEqual({
      authorized: true,
    })

    expectOneResolveRequest()
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile.mock.calls[0]![0]).toStrictEqual({
      medium: 'slack',
      workspaceOrTargetKey: 'T_ROUND_TRIP',
      providerUserId: 'U_ROUND_TRIP',
      providerDirectoryUserId: null,
      channelScope: null,
      liveLinkedUserId: '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01',
    })
  })
})
