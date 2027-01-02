import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ReaderConfig } from '../src/config.js'
import {
  canApprove,
  recordTeamsThreadParticipation,
  resolveCommunicationChannelRef,
  resolveTeamsTarget,
  sendSlackTargetMessage,
  sendTeamsTargetMessage,
  verifySlackTargetSignature,
} from '../src/controlApiClient.js'

const cfg = (overrides: Partial<ReaderConfig> = {}): ReaderConfig =>
  ({
    port: 8098,
    mcpHostBaseUrl: 'http://mcp-host:8080',
    mcpHostRef: 'sandbox-recipes/r1',
    mcpHostTargets: [],
    enabledMedia: new Set(['telegram']),
    mcpHostTimeoutMs: 5000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 120,
    controlApiBaseUrl: 'http://control-api:8090',
    controlApiToken: 'test-token',
    controlApiTimeoutMs: 4000,
    ...overrides,
  }) as ReaderConfig

const params = {
  approvalRequestId: '00000000-0000-4000-8000-000000000001',
  medium: 'telegram',
  providerUserId: '12345',
  channelAlias: 'abcdef01',
}

afterEach(() => {
  vi.unstubAllGlobals()
})

/** The reader's warn lines, parsed from the JSON the logger writes to console.warn. */
function captureWarnings(): () => Array<Record<string, unknown>> {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  onTestFinished(() => consoleWarn.mockRestore())
  return () => consoleWarn.mock.calls.map(call => JSON.parse(String(call[0])))
}

/** The body with `field` absent, empty, blank and not a string. */
function missingValueCases(
  body: Record<string, unknown>,
  field: string
): Array<readonly [string, Record<string, unknown>]> {
  const { [field]: _omitted, ...absent } = body
  return [
    ['absent', absent],
    ['empty', { ...body, [field]: '' }],
    ['blank', { ...body, [field]: '   ' }],
    ['not a string', { ...body, [field]: 42 }],
  ]
}

describe('canApprove', () => {
  it('returns null when controlApiBaseUrl or controlApiToken is empty (skip consulta)', async () => {
    const result = await canApprove(cfg({ controlApiToken: '' }), params)
    expect(result).toBeNull()
  })

  it('returns canApprove:true on a 200 response', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ canApprove: true }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await canApprove(cfg(), params)
    expect(result).toEqual({ canApprove: true })
    // Verify auth headers
    const [, init] = fetchMock.mock.calls[0]!
    const headers = init!.headers as Record<string, string>
    expect(headers['x-service-token']).toBe('workflow-approval-reader')
    expect(headers['Authorization']).toBe('Bearer test-token')
  })

  it('returns canApprove:false with reason on a non-2xx response (fail-safe)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ canApprove: false, reason: 'cross_bot_mismatch' }),
      })
    )
    const result = await canApprove(cfg(), params)
    expect(result).toEqual({ canApprove: false, reason: 'consulta_failed' })
  })

  it('returns canApprove:false when fetch throws (timeout/network — fail-safe)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')))
    const result = await canApprove(cfg(), params)
    expect(result).toEqual({ canApprove: false, reason: 'consulta_error' })
  })
})

describe('resolveCommunicationChannelRef', () => {
  it('returns null when control-api is not configured', async () => {
    const result = await resolveCommunicationChannelRef(cfg({ controlApiToken: '' }), {
      medium: 'teams',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: 'conversation-1',
    })
    expect(result).toBeNull()
  })

  it('returns the resolved CommunicationChannel ref on a 200 response', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ communicationChannelRef: 'channels/teams-a' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await resolveCommunicationChannelRef(cfg(), {
      medium: 'teams',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: 'conversation-1',
    })

    expect(result).toEqual({ ok: true, communicationChannelRef: 'channels/teams-a' })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain('/api/v1/internal/workflow-approval-reader/channel-ref')
    expect(String(url)).toContain('providerWorkspaceId=tenant-1')
    expect(String(url)).toContain('providerChannelId=conversation-1')
    const headers = init!.headers as Record<string, string>
    expect(headers['x-service-token']).toBe('workflow-approval-reader')
  })

  it('returns a fail-closed error on non-2xx responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ error: 'communication_channel_ambiguous' }),
      })
    )

    await expect(
      resolveCommunicationChannelRef(cfg(), {
        medium: 'teams',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: 'conversation-1',
      })
    ).resolves.toEqual({ ok: false, error: 'communication_channel_ambiguous' })
  })
})

describe('verifySlackTargetSignature', () => {
  const request = {
    targetId: 'slack:target-a',
    timestamp: '1710000000',
    signature: 'v0=fake-signature',
    rawBody: Buffer.from('{"type":"event_callback"}'),
    waitMs: 1500,
  }
  // The field list of control-api's verify-signature 200 body, plus the bot user id.
  const successBody = {
    ok: true,
    hostRef: 'host-a',
    communicationChannelRef: 'channels/slack-a',
    providerWorkspaceId: 'T123',
    replyOnlyWhenMentioned: true,
    replyInThreads: false,
    channelName: 'slack-a',
    channelNamespace: 'channels',
    botUserId: 'UBOTA',
  }

  // The result: the stored `replyOnlyWhenMentioned` control-api still sends is not read,
  // and a request without `opensThread` gets no thread state.
  const verifiedTarget = {
    ok: true,
    hostRef: 'host-a',
    communicationChannelRef: 'channels/slack-a',
    providerWorkspaceId: 'T123',
    replyInThreads: false,
    channelName: 'slack-a',
    channelNamespace: 'channels',
    threadState: null,
  }

  function sentBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    return JSON.parse(String(init.body)) as Record<string, unknown>
  }

  it('returns the bot user id with the verified target when the request asks for it', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => successBody,
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'required' })
    ).resolves.toEqual({ ...verifiedTarget, botUserId: 'UBOTA' })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      `http://control-api:8090/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        request.targetId
      )}/verify-signature`
    )
    expect(sentBody(fetchMock)).toEqual({
      timestamp: request.timestamp,
      signature: request.signature,
      rawBodyBase64: request.rawBody.toString('base64'),
      botIdentity: 'required',
    })
  })

  it.each([
    ['absent', (({ botUserId: _omitted, ...rest }) => rest)(successBody)],
    ['empty', { ...successBody, botUserId: '' }],
    ['blank', { ...successBody, botUserId: '   ' }],
    ['not a string', { ...successBody, botUserId: 42 }],
  ])('a required identity missing from the response is refused (%s)', async (_name, body) => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => body,
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'required' })
    ).resolves.toEqual({
      ok: false,
      status: 502,
      error: 'slack_bot_user_id_missing',
    })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([
    ['without an identity', (({ botUserId: _omitted, ...rest }) => rest)(successBody)],
    ['with an identity it does not read', successBody],
  ])(
    'the result follows the identity request: not_required gives no bot user id (%s)',
    async (_name, body) => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => body,
      })
      vi.stubGlobal('fetch', fetchMock)

      await expect(
        verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'not_required' })
      ).resolves.toEqual({ ...verifiedTarget, botUserId: null })
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(sentBody(fetchMock)).toEqual({
        timestamp: request.timestamp,
        signature: request.signature,
        rawBodyBase64: request.rawBody.toString('base64'),
        botIdentity: 'not_required',
      })
    }
  )

  const identityRequests = ['required', 'not_required'] as const
  const slackRequiredFields = [
    ['hostRef', 'control_api_target_incomplete'],
    ['communicationChannelRef', 'channel_ref_missing'],
  ] as const

  async function verifyWithBody(
    body: Record<string, unknown>,
    botIdentity: (typeof identityRequests)[number]
  ): Promise<{ result: unknown; fetchMock: ReturnType<typeof vi.fn> }> {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)
    const result =
      botIdentity === 'required'
        ? await verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'required' })
        : await verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'not_required' })
    return { result, fetchMock }
  }

  it.each(
    identityRequests.flatMap(botIdentity =>
      slackRequiredFields.flatMap(([field, error]) =>
        missingValueCases(successBody, field).map(
          ([valueName, body]) => [botIdentity, field, valueName, body, error] as const
        )
      )
    )
  )(
    'a %s answer without a usable %s is refused (%s)',
    async (botIdentity, _field, _valueName, body, error) => {
      const { result, fetchMock } = await verifyWithBody(body, botIdentity)

      expect(result).toEqual({ ok: false, status: 502, error })
      expect(fetchMock).toHaveBeenCalledOnce()
    }
  )

  it.each(identityRequests)('a %s answer keeps the required fields trimmed', async botIdentity => {
    const { result, fetchMock } = await verifyWithBody(
      {
        ...successBody,
        hostRef: '  host-a  ',
        communicationChannelRef: '\tchannels/slack-a ',
      },
      botIdentity
    )

    expect(result).toEqual({
      ...verifiedTarget,
      botUserId: botIdentity === 'required' ? 'UBOTA' : null,
    })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each(
    identityRequests.flatMap(botIdentity =>
      (['providerWorkspaceId', 'channelName', 'channelNamespace'] as const).map(
        field => [botIdentity, field] as const
      )
    )
  )('a %s answer with an empty %s is accepted', async (botIdentity, field) => {
    const { result, fetchMock } = await verifyWithBody({ ...successBody, [field]: '' }, botIdentity)

    expect(result).toEqual({
      ...verifiedTarget,
      [field]: '',
      botUserId: botIdentity === 'required' ? 'UBOTA' : null,
    })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('a missing target field wins over a missing bot user id', async () => {
    const { botUserId: _omitted, ...withoutIdentity } = successBody
    const { result, fetchMock } = await verifyWithBody(
      { ...withoutIdentity, hostRef: '' },
      'required'
    )

    expect(result).toEqual({ ok: false, status: 502, error: 'control_api_target_incomplete' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('a missing ref wins over a missing host ref', async () => {
    const { result, fetchMock } = await verifyWithBody(
      { ...successBody, hostRef: '', communicationChannelRef: '' },
      'required'
    )

    expect(result).toEqual({ ok: false, status: 502, error: 'channel_ref_missing' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  // PR01 S6 (R9, R10, R21): the wait bounds the whole verification, the body read
  // included. Before X4 the timer was cleared when the headers arrived.
  it('verify waits at most waitMs, body read included', async () => {
    let received = 0
    let headersSent = false
    const server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        received += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{"ok":')
        headersSent = true
        // The body never ends.
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const baseUrl = new URL('http://127.0.0.1')
    baseUrl.port = String((server.address() as AddressInfo).port)
    const waitMs = 300
    try {
      const startedAt = Date.now()
      const verification = verifySlackTargetSignature(
        cfg({ controlApiBaseUrl: baseUrl.toString(), controlApiTimeoutMs: 60_000 }),
        { ...request, botIdentity: 'required', waitMs }
      )
      // Bounded so that an unbounded body read fails this test instead of hanging it.
      const outcome = await Promise.race([
        verification,
        new Promise(resolve => setTimeout(() => resolve('still waiting'), waitMs + 2000)),
      ])
      expect(outcome).toEqual({ ok: false, status: 504, error: 'slack_target_verify_error' })
      expect(Date.now() - startedAt).toBeLessThan(waitMs + 1000)
      // Liveness witness: control-api received the request and sent its headers.
      expect(received).toBe(1)
      expect(headersSent).toBe(true)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('a spent wait sends no request and returns the timeout result', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'required', waitMs: 0 })
    ).resolves.toEqual({ ok: false, status: 504, error: 'slack_target_verify_error' })
    expect(fetchMock).not.toHaveBeenCalled()
    // Liveness witness: the same request with time left reaches control-api.
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => successBody })
    await verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'required' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('forwards control-api refusals unchanged', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: async () => ({ error: 'slack_auth_test_failed', providerError: 'invalid_auth' }),
      })
    )

    await expect(
      verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'required' })
    ).resolves.toEqual({
      ok: false,
      status: 502,
      error: 'slack_auth_test_failed',
    })
  })

  it('logs providerError with a refusal', async () => {
    const warnings = captureWarnings()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: async () => ({ error: 'slack_auth_test_failed', providerError: 'invalid_auth' }),
      })
    )

    await expect(
      verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'required' })
    ).resolves.toEqual({ ok: false, status: 502, error: 'slack_auth_test_failed' })
    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toMatchObject({
      level: 'warn',
      msg: 'control-api slack target signature verify non-2xx',
      status: 502,
      targetId: request.targetId,
      error: 'slack_auth_test_failed',
      providerError: 'invalid_auth',
    })
  })
})

// S11 (reader part, R78, L3): a request that sends `opensThread` needs the thread state
// in the answer; control-api older than the reader does not send it.
describe('verifySlackTargetSignature thread state', () => {
  const request = {
    targetId: 'slack:target-a',
    timestamp: '1710000000',
    signature: 'v0=fake-signature',
    rawBody: Buffer.from('{"type":"event_callback"}'),
    waitMs: 1500,
  }
  const answer = {
    ok: true,
    hostRef: 'host-a',
    communicationChannelRef: 'channels/slack-a',
    providerWorkspaceId: 'T123',
    replyInThreads: false,
    channelName: 'slack-a',
    channelNamespace: 'channels',
    botUserId: 'UBOTA',
  }

  function stubAnswer(body: Record<string, unknown>): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  function sentBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    return JSON.parse(String(init.body)) as Record<string, unknown>
  }

  it.each([true, false])('sends opensThread %s and returns the answered state', async opensThread => {
    for (const threadState of ['none', 'sole', 'shared'] as const) {
      const fetchMock = stubAnswer({ ...answer, threadState })
      const result = await verifySlackTargetSignature(cfg(), {
        ...request,
        botIdentity: 'required',
        opensThread,
      })
      expect(result).toEqual({ ...answer, threadState })
      expect(sentBody(fetchMock)).toMatchObject({ botIdentity: 'required', opensThread })
    }
  })

  it.each([
    ['no threadState', {}],
    ['a null threadState', { threadState: null }],
    ['an unknown threadState', { threadState: 'open' }],
    ['a non-string threadState', { threadState: 1 }],
  ])('an answer with %s to a request with opensThread is a 502', async (_name, extra) => {
    const fetchMock = stubAnswer({ ...answer, ...extra })
    const result = await verifySlackTargetSignature(cfg(), {
      ...request,
      botIdentity: 'required',
      opensThread: true,
    })
    expect(result).toEqual({ ok: false, status: 502, error: 'slack_thread_state_missing' })
    // Witness: the request went out and carried opensThread.
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(sentBody(fetchMock)).toMatchObject({ opensThread: true })
  })

  it('a request without opensThread sends none and reads no thread state', async () => {
    const fetchMock = stubAnswer({ ...answer, threadState: 'sole' })
    const result = await verifySlackTargetSignature(cfg(), {
      ...request,
      botIdentity: 'not_required',
    })
    const { botUserId: _notAsked, ...target } = answer
    expect(result).toEqual({ ...target, botUserId: null, threadState: null })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(sentBody(fetchMock)).toEqual(expect.objectContaining({ botIdentity: 'not_required' }))
    expect(sentBody(fetchMock)).not.toHaveProperty('opensThread')
  })
})

describe('recordTeamsThreadParticipation', () => {
  const question = {
    targetId: 'teams:fixture/target',
    channelId: '19:fixture-channel@thread.tacv2',
    rootId: '1700000000000',
    teamGroupId: '00000000-0000-4000-8000-0000000000d1',
    namesThisBot: true,
    namesAnotherBot: false,
    opensThread: true,
    sender: {
      providerUserId: '29:fixture-sender',
      providerDirectoryUserId: '00000000-0000-4000-8000-0000000000c1',
      providerChannelId: '19:fixture-conversation@thread.tacv2;messageid=1700000000000',
      serviceUrl: 'https://smba.trafficmanager.net/fixture-region/',
    },
    waitMs: 9000,
  }
  const { targetId: _targetId, waitMs: _waitMs, ...sentQuestion } = question

  /** The reader's error lines. */
  function captureErrors(): () => Array<Record<string, unknown>> {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    onTestFinished(() => consoleError.mockRestore())
    return () => consoleError.mock.calls.map(call => JSON.parse(String(call[0])))
  }

  it.each(['none', 'sole', 'shared'])(
    'sends the question and returns the state %s',
    async threadState => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, threadState }),
      })
      vi.stubGlobal('fetch', fetchMock)

      await expect(recordTeamsThreadParticipation(cfg(), question)).resolves.toEqual({
        ok: true,
        threadState,
      })
      expect(fetchMock).toHaveBeenCalledOnce()
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
      expect(new URL(url).pathname).toBe(
        '/api/v1/internal/workflow-approval-reader/teams-targets/teams%3Afixture%2Ftarget/thread-participation'
      )
      expect(init.method).toBe('POST')
      expect(init.headers).toEqual({
        'Content-Type': 'application/json',
        'x-service-token': 'workflow-approval-reader',
        Authorization: 'Bearer test-token',
      })
      expect(JSON.parse(String(init.body))).toEqual(sentQuestion)
    }
  )

  it('sends a missing directory id of the sender as null', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, threadState: 'none' }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const sender = { ...question.sender, providerDirectoryUserId: null }
    await recordTeamsThreadParticipation(cfg(), { ...question, sender })
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ ...sentQuestion, sender })
  })

  it('sends a missing team group id as null', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, threadState: 'none' }),
    })
    vi.stubGlobal('fetch', fetchMock)
    await recordTeamsThreadParticipation(cfg(), { ...question, teamGroupId: null })
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ ...sentQuestion, teamGroupId: null })
  })

  it.each([
    ['a refusal', 403, { error: 'fixture_refusal' }, 'fixture_refusal'],
    ['a refusal without an error', 500, {}, 'teams_thread_participation_refused'],
    ['an unknown state', 200, { ok: true, threadState: 'fixture' }, 'teams_thread_state_missing'],
    ['no state', 200, { ok: true }, 'teams_thread_state_missing'],
    ['a null body', 200, null, 'teams_thread_state_missing'],
  ])('%s is a failure with one error log', async (_name, status, body, error) => {
    const errors = captureErrors()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: status === 200, status, json: async () => body })
    )
    await expect(recordTeamsThreadParticipation(cfg(), question)).resolves.toEqual({
      ok: false,
      error,
    })
    expect(errors()).toEqual([
      expect.objectContaining({
        msg: 'control-api teams thread participation failed',
        targetId: question.targetId,
        status,
        error,
      }),
    ])
    // No id of the conversation, the message or its sender is logged.
    expect(JSON.stringify(errors())).not.toContain(question.rootId)
    expect(JSON.stringify(errors())).not.toContain(question.channelId)
    for (const value of Object.values(question.sender)) {
      expect(JSON.stringify(errors())).not.toContain(value)
    }
  })

  it.each([
    ['what is left of the request', { waitMs: 300, controlApiTimeoutMs: 60_000 }],
    ['the control-api timeout', { waitMs: 60_000, controlApiTimeoutMs: 300 }],
  ])('waits at most %s, body read included', async (_name, limits) => {
    const errors = captureErrors()
    let headersSent = 0
    const server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{"ok":')
        headersSent += 1
        // The body never ends.
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const baseUrl = new URL('http://127.0.0.1')
    baseUrl.port = String((server.address() as AddressInfo).port)
    try {
      const outcome = await Promise.race([
        recordTeamsThreadParticipation(
          cfg({
            controlApiBaseUrl: baseUrl.toString(),
            controlApiTimeoutMs: limits.controlApiTimeoutMs,
          }),
          { ...question, waitMs: limits.waitMs }
        ),
        new Promise(resolve => setTimeout(() => resolve('still waiting'), 2300)),
      ])
      expect(outcome).toEqual({ ok: false, error: 'AbortError' })
      expect(headersSent).toBe(1)
      expect(errors()).toHaveLength(1)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each([0, -1])('sends no request when %s ms are left', async waitMs => {
    const errors = captureErrors()
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, threadState: 'sole' }),
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(recordTeamsThreadParticipation(cfg(), { ...question, waitMs })).resolves.toEqual({
      ok: false,
      error: 'teams_thread_state_deadline',
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(errors()).toHaveLength(1)
    // Liveness witness: one millisecond more and the request is sent.
    await recordTeamsThreadParticipation(cfg(), { ...question, waitMs: 1 })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('is a failure when control-api is not configured', async () => {
    const errors = captureErrors()
    await expect(
      recordTeamsThreadParticipation(cfg({ controlApiToken: '' }), question)
    ).resolves.toEqual({ ok: false, error: 'control_api_not_configured' })
    expect(errors()).toHaveLength(1)
  })
})

describe('sendSlackTargetMessage', () => {
  it('logs providerError with a refusal', async () => {
    const warnings = captureWarnings()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: async () => ({ error: 'slack_send_failed', providerError: 'channel_not_found' }),
      })
    )

    await expect(
      sendSlackTargetMessage(cfg(), {
        targetId: 'slack:target-a',
        channelId: 'C123',
        text: 'hi',
        noticeKind: 'approval_decision',
      })
    ).resolves.toEqual({ ok: false, status: 502, error: 'slack_send_failed' })
    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toMatchObject({
      level: 'warn',
      msg: 'control-api slack target proxy non-2xx',
      status: 502,
      path: `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        'slack:target-a'
      )}/send-message`,
      error: 'slack_send_failed',
      providerError: 'channel_not_found',
    })
  })
})

describe('resolveTeamsTarget', () => {
  const targetId = 'teams:target-one'
  // The field list of control-api's Teams resolve 200 body.
  const successBody = {
    ok: true,
    hostRef: 'host-teams-one',
    communicationChannelRef: 'channels/teams-one',
    providerWorkspaceId: 'tenant-1',
    appId: 'teams-app-one',
    appName: 'Teams One',
    tenantId: 'tenant-1',
    replyOnlyWhenMentioned: true,
    channelName: 'teams-one',
    channelNamespace: 'channels',
  }
  // The result: the stored `replyOnlyWhenMentioned` control-api still sends is not read.
  const { replyOnlyWhenMentioned: _notRead, ...resolvedTarget } = successBody

  async function resolveWithBody(
    body: Record<string, unknown>
  ): Promise<{ result: unknown; fetchMock: ReturnType<typeof vi.fn> }> {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)
    const result = await resolveTeamsTarget(cfg(), { targetId })
    return { result, fetchMock }
  }

  it('returns the resolved target', async () => {
    const { result, fetchMock } = await resolveWithBody(successBody)

    expect(result).toEqual(resolvedTarget)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      `http://control-api:8090/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
        targetId
      )}/resolve`
    )
  })

  it.each(
    (
      [
        ['hostRef', 'control_api_target_incomplete'],
        ['communicationChannelRef', 'channel_ref_missing'],
        ['providerWorkspaceId', 'control_api_target_incomplete'],
      ] as const
    ).flatMap(([field, error]) =>
      missingValueCases(successBody, field).map(
        ([valueName, body]) => [field, valueName, body, error] as const
      )
    )
  )('an answer without a usable %s is refused (%s)', async (_field, _valueName, body, error) => {
    const { result, fetchMock } = await resolveWithBody(body)

    expect(result).toEqual({ ok: false, status: 502, error })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('an answer without the ref and the app id is refused for the ref', async () => {
    const { result, fetchMock } = await resolveWithBody({
      ...successBody,
      communicationChannelRef: '',
      appId: '',
    })

    expect(result).toEqual({ ok: false, status: 502, error: 'channel_ref_missing' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('keeps the required fields trimmed', async () => {
    const { result, fetchMock } = await resolveWithBody({
      ...successBody,
      hostRef: ' host-teams-one ',
      communicationChannelRef: 'channels/teams-one\n',
      providerWorkspaceId: '  tenant-1',
    })

    expect(result).toEqual(resolvedTarget)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  // `appId` is not checked here. control-api answers an empty one with `409 teams_target_not_ready`;
  // a 200 without one is refused by this package's handler with `409 teams_app_id_missing`.
  it.each(['appId', 'appName', 'tenantId', 'channelName', 'channelNamespace'])(
    'an answer with an empty %s is accepted, read as sent',
    async field => {
      const { result, fetchMock } = await resolveWithBody({ ...successBody, [field]: '' })

      expect(result).toEqual({ ...resolvedTarget, [field]: '' })
      expect(fetchMock).toHaveBeenCalledOnce()
    }
  )
})

describe('sendTeamsTargetMessage', () => {
  const message = {
    targetId: 'teams:eyJuYW1lc3BhY2UiOiJjaGFubmVscyJ9',
    conversationId: '19:channel-1@thread.tacv2',
    threadConversationId: '19:channel-1@thread.tacv2;messageid=root-post-1',
    replyToId: 'root-post-1',
    sourceMessageId: 'card-1',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    text: 'I could not approve this workflow approval. Try again in a moment.',
  }

  it('posts the message to the control-api Teams send route with the service headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, id: 'activity-2' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await sendTeamsTargetMessage(cfg(), message)

    expect(result).toEqual({ ok: true, ts: null, id: 'activity-2' })
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe(
      `http://control-api:8090/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
        message.targetId
      )}/send-message`
    )
    expect(init!.method).toBe('POST')
    const headers = init!.headers as Record<string, string>
    expect(headers['x-service-token']).toBe('workflow-approval-reader')
    expect(headers['Authorization']).toBe('Bearer test-token')
    expect(JSON.parse(String(init!.body))).toEqual({
      conversationId: message.conversationId,
      threadConversationId: message.threadConversationId,
      replyToId: message.replyToId,
      sourceMessageId: message.sourceMessageId,
      serviceUrl: message.serviceUrl,
      text: message.text,
    })
  })

  it('leaves an empty source message id out of the body', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, id: 'activity-2' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    await sendTeamsTargetMessage(cfg(), { ...message, sourceMessageId: '' })

    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({
      conversationId: message.conversationId,
      threadConversationId: message.threadConversationId,
      replyToId: message.replyToId,
      serviceUrl: message.serviceUrl,
      text: message.text,
    })
  })

  it('returns the control-api refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: async () => ({ error: 'teams_send_failed', providerError: 'http_403' }),
      })
    )

    await expect(sendTeamsTargetMessage(cfg(), message)).resolves.toEqual({
      ok: false,
      status: 502,
      error: 'teams_send_failed',
    })
  })

  it('answers 503 without a call when control-api is not configured', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(sendTeamsTargetMessage(cfg({ controlApiToken: '' }), message)).resolves.toEqual({
      ok: false,
      status: 503,
      error: 'control_api_not_configured',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
