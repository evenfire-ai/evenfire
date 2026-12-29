/**
 * PR11 X5: the classification call of a Slack context read, and the
 * `channelContext` field of the message body. HTTP 404 from the Host is
 * `host_upgrading`; every other failure is `sender_check_unavailable`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPCClient } from '../rpcClient'
import type { SlackChannelContextV1 } from '../slackContextRead'
import type { Message } from '../types'
import { MEMBER_IDS, THIS_BOT_ID, contextSendersAnswer } from './fixtures/contextSendersAnswers'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const HOST = 'http://mcp-host.test'
const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-a',
}
const SENDER_IDS = [MEMBER_IDS[0], THIS_BOT_ID, 'U0OUTSIDE01']

function request() {
  return {
    providerTarget: PROVIDER_TARGET,
    providerWorkspaceId: 'T0FIXTURE',
    senderIds: SENDER_IDS,
  }
}

const fetchMock = vi.fn<typeof fetch>()

afterEach(() => {
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('RPCClient.contextSenders (X5)', () => {
  it('posts the ids to the Host route and returns its answer', async () => {
    const answer = contextSendersAnswer(SENDER_IDS)
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(answer), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await new RPCClient(HOST).contextSenders(request())

    expect(result).toEqual({ ok: true, answer })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${HOST}/v1/runtime/provider-messages/context-senders`)
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({
      'x-clerum-edge-caller': 'channel-reader',
      'x-clerum-edge-host-ref': 'test-host',
    })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(String(init.body))).toEqual({
      providerTarget: PROVIDER_TARGET,
      providerWorkspaceId: 'T0FIXTURE',
      senderIds: SENDER_IDS,
    })
  })

  it.each([
    { name: 'a Host without the route (404)', status: 404, reason: 'host_upgrading' },
    { name: "control-api's rate limit (429)", status: 429, reason: 'sender_check_unavailable' },
    { name: 'a workspace mismatch (409)', status: 409, reason: 'sender_check_unavailable' },
    { name: 'a refused caller (403)', status: 403, reason: 'sender_check_unavailable' },
    { name: 'a Host error (500)', status: 500, reason: 'sender_check_unavailable' },
  ])('$name maps to $reason', async ({ status, reason }) => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await new RPCClient(HOST).contextSenders(request())

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ ok: false, reason })
  })

  it('a network error, a timeout or an unreadable body is sender_check_unavailable', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    fetchMock.mockRejectedValueOnce(new DOMException('The operation was aborted', 'TimeoutError'))
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }))
    const client = new RPCClient(HOST)

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await client.contextSenders(request())).toMatchObject({
        ok: false,
        reason: 'sender_check_unavailable',
      })
    }
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})

describe('RPCClient.sendMessage carries channelContext (X5)', () => {
  function slackMessage(channelContext?: SlackChannelContextV1): Message {
    return {
      channelType: 'slack',
      channelId: 'C0FIXTURE',
      sender: MEMBER_IDS[0],
      content: 'what did we decide?',
      timestamp: new Date('2026-12-01T10:00:00.000Z'),
      messageId: '1764500000.000100',
      slackInboundThreadTs: null,
      slackMessageTs: '1764500000.000100',
      ...(channelContext ? { channelContext } : {}),
    }
  }

  it('sends the body when the message has one, and only the wire fields of the read', async () => {
    const channelContext: SlackChannelContextV1 = {
      kind: 'slack.context.v1',
      scope: 'channel',
      messages: [
        {
          ts: '1764499999.000100',
          author: 'member',
          authorId: MEMBER_IDS[1],
          authorName: 'Bo',
          text: 'we chose B',
        },
      ],
      omittedOutside: 2,
      omittedEarlier: 0,
    }
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ success: true, status: 'completed', response: 'ok' }))
    )
    const client = new RPCClient(HOST)

    await client.sendMessage(slackMessage(channelContext))
    await client.sendMessage(slackMessage())

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const withBody = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))
    const without = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body))
    expect(withBody.channelContext).toEqual(channelContext)
    expect(without.content).toBe('what did we decide?')
    expect(without).not.toHaveProperty('channelContext')
    // The read's local fields never reach the Host.
    for (const body of [withBody, without]) {
      expect(body).not.toHaveProperty('slackInboundThreadTs')
      expect(body).not.toHaveProperty('slackMessageTs')
    }
  })
})
