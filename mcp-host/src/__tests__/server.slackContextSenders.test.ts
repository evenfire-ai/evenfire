/**
 * X6: POST /v1/runtime/provider-messages/context-senders on a real RPCServer,
 * wired as `main.ts` wires it (`forwardSlackContextSenders`), with control-api
 * replaced by a stub behind the Host's control client (the gateway fetch).
 *
 * channel-reader (X5) reads a Host 404 as `host_upgrading` (R17) and every
 * other failure as `sender_check_unavailable` (R18), so the Host never answers
 * 404 for a control-api failure: an upstream 404 becomes 502.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import { SLACK_CONTEXT_SENDERS_CONTROL_PATH } from '../workflow/providerSlackContextSendersClient'

const runtimeTestEnvironmentKeys = [
  'CLERUM_ENABLE_AUTH',
  'CLERUM_HOST_NAME',
  'CLERUM_HOST_REF',
  'LOG_LEVEL',
] as const

const GATEWAY_URL = 'http://gateway:8092'
const ROUTE = '/v1/runtime/provider-messages/context-senders'
const SLACK_SOURCE = { channelType: 'slack', channelId: 'C0CONTEXT', sender: 'U0SENDER' } as const

const REQUEST_BODY = {
  providerTarget: {
    hostRef: 'chatllm',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'slack-bot',
  },
  providerWorkspaceId: 'T0WORKSPACE',
  senderIds: ['U0ROOT', 'B0EVENFIRE', 'B0EXTERNAL'],
}

const CLASSIFICATION = {
  members: ['U0ROOT'],
  thisBot: 'B0THISBOT',
  evenfireBots: ['B0EVENFIRE'],
  readableExternalBots: ['B0EXTERNAL'],
}

function getEnv(key: string): string | undefined {
  const values: Record<string, string> = {
    MCP_HOST_GATEWAY_URL: GATEWAY_URL,
    MCP_HOST_WORKFLOW_CONTROL_TOKEN: 'fixture-control-token',
  }
  return values[key]
}

let environmentBefore: Map<string, string | undefined> | undefined
const servers: Array<{ stop: () => Promise<void> }> = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (!environmentBefore) return
  for (const [key, value] of environmentBefore) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  environmentBefore = undefined
})

type ControlApiAnswer = { status: number; body: unknown } | { networkError: true }

/**
 * Stubs only the control-api calls of the Host's control client; requests to
 * the Host itself go through the real fetch.
 */
function stubControlApi(answer: ControlApiAnswer) {
  const realFetch = globalThis.fetch
  const controlCalls: Array<{ url: string; init: RequestInit | undefined }> = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (!url.startsWith(GATEWAY_URL)) return realFetch(input, init)
    controlCalls.push({ url, init })
    if ('networkError' in answer) throw new TypeError('fetch failed')
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'Content-Type': 'application/json' },
    })
  })
  return controlCalls
}

async function bootHost(options: { wired: boolean }) {
  environmentBefore = new Map(runtimeTestEnvironmentKeys.map(key => [key, process.env[key]]))
  process.env.CLERUM_ENABLE_AUTH = 'false'
  process.env.CLERUM_HOST_NAME = 'chatllm'
  process.env.CLERUM_HOST_REF = 'chatllm'
  process.env.LOG_LEVEL = 'silent'
  vi.resetModules()

  const { RPCServer } = await import('../server')
  const { forwardSlackContextSenders } =
    await import('../workflow/providerSlackContextSendersClient')
  const handler = vi.fn(input => forwardSlackContextSenders(input, getEnv))
  const server = new RPCServer(0)
  if (options.wired) server.onSlackContextSenders(handler)
  await server.start()
  servers.push(server)
  const address = (server as unknown as { server: { address: () => AddressInfo } }).server.address()
  return { baseUrl: `http://127.0.0.1:${address.port}`, handler }
}

async function post(
  baseUrl: string,
  caller: string,
  body: unknown
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}${ROUTE}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-clerum-edge-caller': caller,
      'x-clerum-edge-host-ref': 'chatllm',
      'x-clerum-edge-channel-type': SLACK_SOURCE.channelType,
      'x-clerum-edge-channel-id': SLACK_SOURCE.channelId,
      'x-clerum-edge-sender': SLACK_SOURCE.sender,
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null }
}

describe('POST /v1/runtime/provider-messages/context-senders (X6)', () => {
  it('forwards the body unchanged to control-api and relays the classification', async () => {
    const controlCalls = stubControlApi({ status: 200, body: CLASSIFICATION })
    const host = await bootHost({ wired: true })

    const result = await post(host.baseUrl, 'channel-reader', REQUEST_BODY)

    expect(result).toEqual({ status: 200, body: CLASSIFICATION })
    expect(controlCalls).toHaveLength(1)
    expect(controlCalls[0].url).toBe(`${GATEWAY_URL}${SLACK_CONTEXT_SENDERS_CONTROL_PATH}`)
    expect(controlCalls[0].init?.method).toBe('POST')
    expect(JSON.parse(String(controlCalls[0].init?.body))).toEqual(REQUEST_BODY)
  })

  it('refuses a caller other than channel-reader before control-api is called', async () => {
    const controlCalls = stubControlApi({ status: 200, body: CLASSIFICATION })
    const host = await bootHost({ wired: true })

    const refused = await post(host.baseUrl, 'workflow-approval-request-reader', REQUEST_BODY)

    // runtimeEdgeGuard answers 401 for a caller the route does not admit.
    expect(refused).toEqual({ status: 401, body: { error: 'Missing runtime edge caller context' } })
    expect(host.handler).not.toHaveBeenCalled()
    expect(controlCalls).toHaveLength(0)
    // Liveness witness: the same Host forwards channel-reader's request.
    expect((await post(host.baseUrl, 'channel-reader', REQUEST_BODY)).status).toBe(200)
    expect(controlCalls).toHaveLength(1)
  })

  it('answers 502, never 404, when control-api answers 404 (R17 host_upgrading vs R18 sender_check_unavailable)', async () => {
    const controlCalls = stubControlApi({ status: 404, body: { error: 'not_found' } })
    const host = await bootHost({ wired: true })

    const result = await post(host.baseUrl, 'channel-reader', REQUEST_BODY)

    expect(result).toEqual({ status: 502, body: { error: 'not_found' } })
    expect(controlCalls).toHaveLength(1)
  })

  it.each([
    [403, 'provider_target_forbidden'],
    [409, 'slack_workspace_mismatch'],
    [429, 'rate_limited'],
  ])('relays a control-api %i with its error code', async (status, code) => {
    const controlCalls = stubControlApi({ status, body: { error: code } })
    const host = await bootHost({ wired: true })

    const result = await post(host.baseUrl, 'channel-reader', REQUEST_BODY)

    expect(result).toEqual({ status, body: { error: code } })
    expect(controlCalls).toHaveLength(1)
  })

  it('answers 502 when control-api cannot be reached', async () => {
    const controlCalls = stubControlApi({ networkError: true })
    const host = await bootHost({ wired: true })

    const result = await post(host.baseUrl, 'channel-reader', REQUEST_BODY)

    expect(result).toEqual({
      status: 502,
      body: { error: 'Slack context sender classification unavailable' },
    })
    expect(controlCalls).toHaveLength(1)
  })

  it.each([
    ['a missing providerTarget', { ...REQUEST_BODY, providerTarget: undefined }],
    ['an empty providerWorkspaceId', { ...REQUEST_BODY, providerWorkspaceId: '' }],
    ['senderIds that are not strings', { ...REQUEST_BODY, senderIds: [1, 2] }],
  ])('refuses %s with 400 before control-api is called', async (_name, body) => {
    const controlCalls = stubControlApi({ status: 200, body: CLASSIFICATION })
    const host = await bootHost({ wired: true })

    const result = await post(host.baseUrl, 'channel-reader', body)

    expect(result).toEqual({
      status: 400,
      body: { error: 'providerTarget, providerWorkspaceId and senderIds are required' },
    })
    expect(host.handler).not.toHaveBeenCalled()
    expect(controlCalls).toHaveLength(0)
    // Liveness witness: a well-formed body reaches control-api on the same Host.
    expect((await post(host.baseUrl, 'channel-reader', REQUEST_BODY)).status).toBe(200)
    expect(controlCalls).toHaveLength(1)
  })

  it('answers 501 when no handler is wired', async () => {
    const controlCalls = stubControlApi({ status: 200, body: CLASSIFICATION })
    const host = await bootHost({ wired: false })

    const result = await post(host.baseUrl, 'channel-reader', REQUEST_BODY)

    expect(result.status).toBe(501)
    expect(controlCalls).toHaveLength(0)
  })
})
