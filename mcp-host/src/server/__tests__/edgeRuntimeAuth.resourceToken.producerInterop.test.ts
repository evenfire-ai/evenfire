import { beforeAll, describe, expect, it } from 'vitest'
import type { Express } from 'express'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import request from 'supertest'
import {
  HOST_EDGE_ASSERTION_HEADER,
  HOST_EDGE_RPC_PROXY_ROUTE_SCOPES,
} from '@clerum/action-context-contracts'

/**
 * A token for one Host carries no scope, yet every route of the Host asks the
 * edge assertion for one. The assertion is the one that control-api's real route
 * answers to such a token, and it is sent to every route of the real server.
 */

const HOST_NAME = 'chatllm'
const NAMESPACE = 'mcp-host'
const USER = '11111111-1111-4111-8111-111111111111'
const PRODUCER_CHILD_TIMEOUT_MS = 240_000
// It asks for a delegation v2 before it looks at the assertion.
const V2_ONLY = 'GET /v1/runtime/sessions/search'

let app: Express
let headers: Record<string, string>

beforeAll(async () => {
  const repositoryRoot = resolve(process.cwd(), '..')
  const stdout = execFileSync(
    resolve(repositoryRoot, 'rpc-proxy/node_modules/.bin/tsx'),
    [
      resolve(repositoryRoot, 'control-api/test/fixtures/emitRpcHostAccessEdgeAssertionFixture.ts'),
      JSON.stringify({ userId: USER, hostRef: HOST_NAME, resourceToken: true }),
    ],
    {
      cwd: repositoryRoot,
      encoding: 'utf8',
      timeout: PRODUCER_CHILD_TIMEOUT_MS,
      env: { ...process.env, CONTROL_API_HOSTS_NAMESPACE: NAMESPACE },
    }
  )
  const { hostAccess } = JSON.parse(stdout) as { hostAccess: { edgeAssertion: string } }
  headers = {
    'x-clerum-edge-caller': 'rpc-proxy',
    'x-clerum-edge-host-ref': HOST_NAME,
    'x-clerum-edge-user-id': USER,
    [HOST_EDGE_ASSERTION_HEADER]: hostAccess.edgeAssertion,
  }
  process.env.CLERUM_HOST_NAME = HOST_NAME
  process.env.CLERUM_NAMESPACE = NAMESPACE
  const { config } = await import('../../config')
  expect(config.enableAuth).toBe(true)
  const { RPCServer } = await import('../../server')
  app = (new RPCServer(0) as unknown as { app: Express }).app
}, PRODUCER_CHILD_TIMEOUT_MS + 120_000)

function send(route: string, sent: Record<string, string>, body: object = {}) {
  const [method, template] = route.split(' ') as [string, string]
  const path = template
    .replace(':agent', 'agent')
    .replace(':chatId', 'chat')
    .replace(':taskId', 'task-1')
    .replace(':filename', 'file.txt')
  const verb = method.toLowerCase() as 'get' | 'post' | 'patch'
  const pending = request(app)[verb](path).set(sent)
  return verb === 'get' ? pending : pending.send(body)
}

describe('the assertion control-api issues for a token of one Host', () => {
  const routes = Object.keys(HOST_EDGE_RPC_PROXY_ROUTE_SCOPES).filter(route => route !== V2_ONLY)

  it('covers the 18 routes that rpc-proxy reaches without a delegation', () => {
    expect(routes).toHaveLength(18)
  })

  it.each(routes)('%s lets it in', async route => {
    const { [HOST_EDGE_ASSERTION_HEADER]: _assertion, ...without } = headers
    expect((await send(route, without)).status).toBe(401)
    // Without an agent behind it the handler answers an error of its own.
    const { status, text } = await send(route, headers)
    expect([401, 403], `${status} ${text}`).not.toContain(status)
  })

  it('lets a message set the approval mode', async () => {
    const { status, text } = await send('POST /v1/runtime/messages', headers, {
      messageId: 'message-1',
      channelType: 'rpc',
      channelId: 'chat',
      content: 'hi',
      approvalMode: 'auto',
    })
    expect([401, 403], text).not.toContain(status)
  })
})
