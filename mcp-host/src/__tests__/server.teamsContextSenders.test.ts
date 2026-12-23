/**
 * POST /v1/runtime/provider-messages/teams-context-senders on a real RPCServer,
 * wired as `main.ts` wires it (`forwardTeamsContextSenders`), with control-api
 * replaced by a stub behind the Host's control client (the gateway fetch).
 *
 * channel-reader reads a Host 404 as a Host without this route, so a
 * control-api 404 reaches it as 502.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import { TEAMS_CONTEXT_SENDERS_CONTROL_PATH } from '../workflow/providerSlackContextSendersClient'

const GATEWAY_URL = 'http://gateway:8092'
const ROUTE = '/v1/runtime/provider-messages/teams-context-senders'

const REQUEST_BODY = {
  providerTarget: {
    hostRef: 'chatllm',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'teams-bot',
  },
  providerWorkspaceId: '00000000-0000-4000-8000-0000000000aa',
  userIds: ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'],
  applicationIds: ['00000000-0000-4000-8000-0000000000b1'],
}

const CLASSIFICATION = {
  members: ['00000000-0000-4000-8000-000000000001'],
  thisBot: '00000000-0000-4000-8000-0000000000b1',
  evenfireBots: [],
}

function getEnv(key: string): string | undefined {
  const values: Record<string, string> = {
    MCP_HOST_GATEWAY_URL: GATEWAY_URL,
    MCP_HOST_WORKFLOW_CONTROL_TOKEN: 'fixture-control-token',
  }
  return values[key]
}

const servers: Array<{ stop: () => Promise<void> }> = []

beforeEach(() => {
  vi.stubEnv('CLERUM_ENABLE_AUTH', 'false')
  vi.stubEnv('CLERUM_HOST_NAME', 'chatllm')
  vi.stubEnv('CLERUM_HOST_REF', 'chatllm')
  vi.stubEnv('LOG_LEVEL', 'silent')
  vi.resetModules()
})

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

type ControlApiAnswer = { status: number; body: unknown } | { networkError: true }

/** Stubs only the control-api calls; requests to the Host itself use the real fetch. */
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

async function bootHost(options: { wired: boolean } = { wired: true }): Promise<string> {
  const { RPCServer } = await import('../server')
  const { forwardTeamsContextSenders } =
    await import('../workflow/providerSlackContextSendersClient')
  const server = new RPCServer(0)
  if (options.wired) {
    server.onTeamsContextSenders(input => forwardTeamsContextSenders(input, getEnv))
  }
  await server.start()
  servers.push(server)
  const address = (server as unknown as { server: { address: () => AddressInfo } }).server.address()
  return `http://127.0.0.1:${address.port}`
}

async function post(
  baseUrl: string,
  body: unknown,
  caller = 'channel-reader'
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}${ROUTE}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-clerum-edge-caller': caller,
      'x-clerum-edge-host-ref': 'chatllm',
      'x-clerum-edge-channel-type': 'teams',
      'x-clerum-edge-channel-id': '19:fixture@thread.tacv2',
      'x-clerum-edge-sender': '29:fixture-sender',
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null }
}

describe('POST /v1/runtime/provider-messages/teams-context-senders', () => {
  it('forwards the four fields to control-api and relays the classification', async () => {
    const controlCalls = stubControlApi({ status: 200, body: CLASSIFICATION })
    const host = await bootHost()

    expect(await post(host, REQUEST_BODY)).toEqual({ status: 200, body: CLASSIFICATION })

    expect(controlCalls).toHaveLength(1)
    expect(controlCalls[0].url).toBe(`${GATEWAY_URL}${TEAMS_CONTEXT_SENDERS_CONTROL_PATH}`)
    expect(controlCalls[0].init?.method).toBe('POST')
    expect(JSON.parse(String(controlCalls[0].init?.body))).toEqual(REQUEST_BODY)
  })

  it('refuses a caller other than channel-reader before control-api is called', async () => {
    const controlCalls = stubControlApi({ status: 200, body: CLASSIFICATION })
    const host = await bootHost()

    const refused = await post(host, REQUEST_BODY, 'workflow-approval-request-reader')

    expect(refused).toEqual({ status: 401, body: { error: 'Missing runtime edge caller context' } })
    expect(controlCalls).toHaveLength(0)
    // The same Host forwards channel-reader's request.
    expect((await post(host, REQUEST_BODY)).status).toBe(200)
    expect(controlCalls).toHaveLength(1)
  })

  it('answers 502, never 404, when control-api answers 404', async () => {
    const controlCalls = stubControlApi({ status: 404, body: { error: 'not_found' } })
    const host = await bootHost()

    expect(await post(host, REQUEST_BODY)).toEqual({ status: 502, body: { error: 'not_found' } })
    expect(controlCalls).toHaveLength(1)
  })

  it.each([
    [400, 'invalid_request'],
    [403, 'communication_channel_access_denied'],
    [409, 'teams_tenant_mismatch'],
    [502, 'receiving_channel_unavailable'],
  ])('relays a control-api %i with its error code', async (status, code) => {
    const controlCalls = stubControlApi({ status, body: { error: code } })
    const host = await bootHost()

    expect(await post(host, REQUEST_BODY)).toEqual({ status, body: { error: code } })
    expect(controlCalls).toHaveLength(1)
  })

  it('answers 502 when control-api cannot be reached', async () => {
    const controlCalls = stubControlApi({ networkError: true })
    const host = await bootHost()

    expect(await post(host, REQUEST_BODY)).toEqual({
      status: 502,
      body: { error: 'Teams context sender classification unavailable' },
    })
    expect(controlCalls).toHaveLength(1)
  })

  it.each([
    ['a missing providerTarget', { ...REQUEST_BODY, providerTarget: undefined }],
    ['a blank providerWorkspaceId', { ...REQUEST_BODY, providerWorkspaceId: ' ' }],
    ['userIds that are not strings', { ...REQUEST_BODY, userIds: [1] }],
    ['missing applicationIds', { ...REQUEST_BODY, applicationIds: undefined }],
  ])('refuses %s with 400 before control-api is called', async (_name, body) => {
    const controlCalls = stubControlApi({ status: 200, body: CLASSIFICATION })
    const host = await bootHost()

    expect(await post(host, body)).toEqual({
      status: 400,
      body: {
        error: 'providerTarget, providerWorkspaceId, userIds and applicationIds are required',
      },
    })
    expect(controlCalls).toHaveLength(0)
    // A well-formed body reaches control-api on the same Host.
    expect((await post(host, REQUEST_BODY)).status).toBe(200)
    expect(controlCalls).toHaveLength(1)
  })

  it('answers 501 when no handler is wired', async () => {
    const controlCalls = stubControlApi({ status: 200, body: CLASSIFICATION })
    const host = await bootHost({ wired: false })

    expect(await post(host, REQUEST_BODY)).toEqual({
      status: 501,
      body: { error: 'Teams context sender classification is not configured' },
    })
    expect(controlCalls).toHaveLength(0)
  })
})
