import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { TeamsActivityError, TeamsAdapter } from '../channels/teams'
import { config } from '../config'
import { type TeamsEnrollmentHandoff, createChannelReaderHandoffServer } from '../handoffServer'
import { ChannelReader } from '../main'
import { RPCClient, TEAMS_LINK_SESSION_REFUSAL_CODES } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

// The hand-off server, ChannelReader, RPCClient and TeamsAdapter are real. The
// fakes are the mcp-host confirm answer (global fetch) and the two calls of the
// adapter that reach Teams: the credential check and the reply.

const MCP_HOST_BASE_URL = `http://${['mcp-host', 'test'].join('.')}`
const CONFIRM_PATH = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
const CONFIRMED = 'Teams identity confirmed.'
const REFUSED = 'Teams verification failed. Check that the code is active and try again.'
const DIRECTORY_ID_MISSING =
  'Teams did not send a directory ID for your account, so this code cannot link it. ' +
  'Sign in to Teams with your organization account and send the code again.'
const UNCONFIRMED =
  'I could not confirm whether this Teams account was linked. On the profile UI, open ' +
  'Social channels > Teams to check. If it is not linked there, request a new code and ' +
  'send it again.'

const HANDOFF: TeamsEnrollmentHandoff = {
  kind: 'teams.enrollment',
  nonce: '123456',
  providerUserId: '29:user-fixture',
  providerDirectoryUserId: '11111111-2222-4333-8444-555555555555',
  providerWorkspaceId: 'tenant-1',
  providerChannelId: 'a:personal-fixture',
  providerConversationId: 'a:personal-fixture',
  providerReplyToMessageId: 'activity-1',
  providerChannelType: 'personal',
  providerEventId: 'teams:tenant-1:a:personal-fixture:activity-1',
  providerMessageId: 'activity-1',
  serviceUrl: 'https://smba.trafficmanager.net/amer/',
  providerTarget: {
    hostRef: 'test-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'teams-a',
  },
}

const realFetch = globalThis.fetch
const previousProfileUiUrl = config.profileUiUrl

beforeEach(() => {
  config.profileUiUrl = undefined
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  config.profileUiUrl = previousProfileUiUrl
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** A body as mcp-host's confirm route writes it. */
function answer(status: number, body: unknown): () => Promise<Response> {
  return async () => new Response(JSON.stringify(body), { status })
}

async function harness(confirmAnswer: () => Promise<Response>, options = { withAdapter: true }) {
  const confirm = vi.fn(confirmAnswer)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const { pathname } = new URL(String(input))
      if (pathname !== CONFIRM_PATH) throw new Error(`unexpected mcp-host request ${pathname}`)
      return confirm()
    })
  )
  const verifyCredentials = vi
    .spyOn(TeamsAdapter.prototype, 'verifyCredentials')
    .mockResolvedValue(undefined)
  const sendMessage = vi
    .spyOn(TeamsAdapter.prototype, 'sendMessage')
    .mockResolvedValue('reply-activity')
  const channel = adapterTestChannel('teams', 'teams-a')
  const rpcClient = new RPCClient(MCP_HOST_BASE_URL)
  const reader = new ChannelReader({
    rpcClient,
    notificationDeliveryClient: null,
    adapters: options.withAdapter
      ? new Map([[channelAdapterKey('teams', channel), new TeamsAdapter()]])
      : new Map(),
    channels: options.withAdapter ? [channel] : [],
  })
  if (options.withAdapter) await reader.initializeAdapters(channelCredentials([channel]))
  // Binding the channel logs that this process has no hand-off token.
  vi.mocked(console.error).mockClear()

  /** Posts the hand-off as the approval reader does, and returns the status and body. */
  const post = async (): Promise<{ status: number; body: unknown }> => {
    const bearer = ['fixture', 'handoff', randomUUID()].join('-')
    const server = createChannelReaderHandoffServer(reader, bearer)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const { address, port } = server.address() as AddressInfo
      const response = await realFetch(`http://${address}:${port}/internal/teams/handoff`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify(HANDOFF),
      })
      return { status: response.status, body: await response.json() }
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
  return {
    confirm,
    post,
    replies: () => sendMessage.mock.calls.map(call => call[1]),
    rpcClient,
    sendMessage,
    verifyCredentials,
  }
}

/** The `msg` of each JSON line logged as an error. */
function errorMessages(): string[] {
  return vi
    .mocked(console.error)
    .mock.calls.map(call => (JSON.parse(String(call[0])) as { msg: string }).msg)
}

const OK = { status: 200, body: { ok: true } }

describe('the reply to a Teams code', () => {
  const unknownResults: Array<[string, () => Promise<Response>, string[]]> = [
    [
      'the confirm throws',
      async () => {
        throw new TypeError('fetch failed')
      },
      ['teams_enrollment_confirm_unanswered'],
    ],
    [
      'the confirm times out',
      async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      },
      ['teams_enrollment_confirm_unanswered'],
    ],
    ['a 409 with an unknown code', answer(409, { ok: false, error: 'unknown_error' }), []],
    [
      'a 500',
      answer(500, { ok: false, error: 'Workflow approval medium enrollment unavailable' }),
      [],
    ],
    ['a 200 without a body', async () => new Response(null, { status: 200 }), []],
  ]

  it.each(unknownResults)(
    'an unknown confirm result says so: %s',
    async (_name, confirmAnswer, logged) => {
      const h = await harness(confirmAnswer)

      await expect(h.post()).resolves.toEqual(OK)

      expect(h.confirm).toHaveBeenCalledTimes(1)
      expect(h.replies()).toEqual([UNCONFIRMED])
      expect(errorMessages()).toEqual(logged)
    }
  )

  it('the unconfirmed text carries the profile link when there is one', async () => {
    config.profileUiUrl = 'https://profile.example.com'
    const h = await harness(answer(409, { ok: false, error: 'unknown_error' }))

    await expect(h.post()).resolves.toEqual(OK)

    expect(h.confirm).toHaveBeenCalledTimes(1)
    expect(h.replies()).toHaveLength(1)
    const [text] = h.replies()
    expect(text!.startsWith(`${UNCONFIRMED} https://profile.example.com/`)).toBe(true)
    expect(text).toContain('teams')
  })

  it.each([...TEAMS_LINK_SESSION_REFUSAL_CODES])('a refusal gets its text: %s', async error => {
    const h = await harness(answer(409, { ok: false, error }))

    await expect(h.post()).resolves.toEqual(OK)

    expect(h.confirm).toHaveBeenCalledTimes(1)
    expect(h.replies()).toEqual([
      error === 'teams_directory_id_missing' ? DIRECTORY_ID_MISSING : REFUSED,
    ])
  })

  it.each<[string, () => Promise<Response>, string, string[]]>([
    ['a linked account', answer(200, { ok: true }), CONFIRMED, []],
    ['a refusal', answer(409, { ok: false, error: 'link_session_expired' }), REFUSED, []],
    [
      'an unknown result',
      async () => {
        throw new TypeError('fetch failed')
      },
      UNCONFIRMED,
      ['teams_enrollment_confirm_unanswered'],
    ],
  ])(
    'a reply that cannot be sent does not fail the hand-off: %s',
    async (_name, confirmAnswer, text, loggedBefore) => {
      const h = await harness(confirmAnswer)
      h.sendMessage.mockRejectedValue(
        new TeamsActivityError('Teams refused the activity', 403, 'BotNotInConversationRoster')
      )

      await expect(h.post()).resolves.toEqual(OK)

      expect(h.confirm).toHaveBeenCalledTimes(1)
      // One attempt, and no second text after it failed.
      expect(h.replies()).toEqual([text])
      expect(errorMessages()).toEqual([...loggedBefore, 'teams_enrollment_reply_failed'])
      const line = String(vi.mocked(console.error).mock.calls.at(-1)![0])
      expect(JSON.parse(line)).toMatchObject({
        httpStatus: 403,
        providerCode: 'BotNotInConversationRoster',
      })
      expect(line).not.toContain(HANDOFF.nonce)
    }
  )
})

describe('a failure before the confirm fails the hand-off', () => {
  it('the credential check throws: 500', async () => {
    const h = await harness(answer(200, { ok: true }))
    h.verifyCredentials.mockRejectedValue(new Error('teams_token_unavailable'))

    await expect(h.post()).resolves.toEqual({ status: 500, body: { error: 'internal_error' } })

    expect(h.verifyCredentials).toHaveBeenCalledTimes(1)
    expect(errorMessages()).toEqual(['handoff_failed'])
    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
  })

  it('the channel has no adapter: 503', async () => {
    const h = await harness(answer(200, { ok: true }), { withAdapter: false })

    await expect(h.post()).resolves.toEqual({
      status: 503,
      body: { ok: false, error: 'teams_adapter_unavailable' },
    })

    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
  })

  it('the client has no Teams confirm: 503', async () => {
    const h = await harness(answer(200, { ok: true }))
    Object.defineProperty(h.rpcClient, 'confirmTeamsLinkSession', { value: undefined })

    await expect(h.post()).resolves.toEqual({
      status: 503,
      body: { ok: false, error: 'teams_verification_unavailable' },
    })

    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
  })
})
