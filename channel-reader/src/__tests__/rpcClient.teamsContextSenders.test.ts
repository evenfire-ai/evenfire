/**
 * The sender check of a Teams context read: the request mcp-host gets, and what
 * each answer means. HTTP 404 is a Host without the route (`host_upgrading`); every
 * other failure is `sender_check_unavailable`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPCClient } from '../rpcClient'
import type { TeamsContextSendersRequest } from '../teamsContextTypes'
import { TEAMS_GRAPH } from './fixtures/teamsGraph'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
})

const HOST = 'http://mcp-host.test'
const REQUEST: TeamsContextSendersRequest = {
  providerTarget: {
    hostRef: 'test-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'teams-cc',
  },
  providerWorkspaceId: TEAMS_GRAPH.tenantId,
  userIds: [TEAMS_GRAPH.personId, TEAMS_GRAPH.guestId],
  applicationIds: [TEAMS_GRAPH.appId],
}

const fetchMock = vi.fn<typeof fetch>()

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fetchMock.mockReset()
})

describe('RPCClient.teamsContextSenders', () => {
  it('posts the ids to the Host route, with the time the read has left, and returns the answer', async () => {
    const answer = {
      members: [TEAMS_GRAPH.personId],
      thisBot: TEAMS_GRAPH.appId,
      evenfireBots: [],
    }
    fetchMock.mockResolvedValueOnce(Response.json(answer))
    vi.stubGlobal('fetch', fetchMock)
    const timeout = vi.spyOn(AbortSignal, 'timeout')

    const result = await new RPCClient(HOST).teamsContextSenders(REQUEST, 4321)

    expect(result).toEqual({ ok: true, answer })
    expect(timeout.mock.calls).toEqual([[4321]])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${HOST}/v1/runtime/provider-messages/teams-context-senders`)
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({
      'x-clerum-edge-caller': 'channel-reader',
      'x-clerum-edge-host-ref': 'test-host',
    })
    expect(init.signal).toBe(timeout.mock.results[0]!.value)
    expect(JSON.parse(String(init.body))).toEqual(REQUEST)
  })

  it.each([
    ['a Host without the route', 404, 'host_upgrading'],
    ['a refused shape', 400, 'sender_check_unavailable'],
    ['a refused channel', 403, 'sender_check_unavailable'],
    ['a tenant mismatch', 409, 'sender_check_unavailable'],
    ['a rate limit', 429, 'sender_check_unavailable'],
    ['an unreachable control-api', 502, 'sender_check_unavailable'],
  ])('%s (%i) is %s', async (_name, status, reason) => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await new RPCClient(HOST).teamsContextSenders(REQUEST, 1000)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ ok: false, reason })
  })

  it('a network error, a timeout and an unreadable body are sender_check_unavailable', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    fetchMock.mockRejectedValueOnce(new DOMException('The operation was aborted', 'TimeoutError'))
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new RPCClient(HOST)

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await client.teamsContextSenders(REQUEST, 1000)).toMatchObject({
        ok: false,
        reason: 'sender_check_unavailable',
      })
    }
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})
