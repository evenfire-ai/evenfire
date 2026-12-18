import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExternalChannelLookupContext } from '../src/services/externalChannelMediumAdapters.js'
import { lookupTeamsMemberEmail } from '../src/services/teamsMemberLookup.js'
import type { CommunicationChannelResource } from '../src/services/workflowApprovalMediumTeamsVerificationService.js'

const logLines = vi.hoisted(
  () => [] as Array<{ level: string; fields: Record<string, unknown>; message: string }>
)

vi.mock('../src/observability/logger.js', () => {
  const write = (level: string) => (fields: unknown, message: unknown) => {
    if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
      logLines.push({
        level,
        fields: fields as Record<string, unknown>,
        message: String(message),
      })
    }
  }
  return {
    rootLogger: {
      child: () => ({
        debug: write('debug'),
        info: write('info'),
        warn: write('warn'),
        error: write('error'),
        trace: write('trace'),
        fatal: write('fatal'),
      }),
    },
  }
})

vi.mock('../src/db.js', () => ({
  pool: { query: vi.fn() },
  withTransaction: vi.fn(),
}))

const NAMESPACE = 'channels'
const CHANNEL = 'teams-fixture'
const REF = `${NAMESPACE}/${CHANNEL}`
const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '33333333-3333-4333-8333-333333333333'
const APP_ID = '22222222-2222-4222-8222-222222222222'
const APP_PASSWORD = 'fixture-teams-app-password'
const ASKED_OBJECT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const OTHER_OBJECT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ANSWER_EMAIL = 'sentinel-fixture@example.test'
const UPN = 'sender-fixture@example.test'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const CONVERSATION_ID = '19:conversation-fixture@thread.tacv2'
const TOKEN = 'fixture-teams-access-token'
const SECRET_NAME = 'teams-fixture-credentials'

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

function teamsChannel(
  overrides: Partial<CommunicationChannelResource> = {}
): CommunicationChannelResource {
  return {
    metadata: { name: CHANNEL, namespace: NAMESPACE, ...overrides.metadata },
    spec: {
      hostRef: 'agent-fixture',
      credentialsSecretRef: { name: SECRET_NAME },
      teamsSettings: {
        appName: 'Fixture Teams app',
        appId: APP_ID,
        tenantId: TENANT,
      },
      access: { users: ['user-fixture'] },
      ...overrides.spec,
    },
  }
}

function slackOnlyChannel(): CommunicationChannelResource {
  return {
    metadata: { name: 'slack-fixture', namespace: NAMESPACE },
    spec: {
      hostRef: 'agent-fixture',
      credentialsSecretRef: { name: 'slack-fixture-credentials' },
      slackSettings: { workspaceId: 'T0FIXTURE1' },
      access: { users: ['user-fixture'] },
    },
  }
}

type LookupGateway = ReturnType<typeof createLookupGateway>

function createLookupGateway(
  options: {
    channel?: CommunicationChannelResource | null
    secretData?: Record<string, string> | null
    channelReadError?: unknown
    secretReadError?: unknown
  } = {}
) {
  const getResourceCalls: string[] = []
  const getSecretCalls: string[] = []
  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      getResourceCalls.push(`${plural}/${namespace}/${name}`)
      if (options.channelReadError) throw options.channelReadError
      const channel = options.channel === undefined ? teamsChannel() : options.channel
      if (!channel) throw Object.assign(new Error('not found'), { statusCode: 404 })
      return structuredClone(channel)
    },
    async getSecret(name: string, namespace: string) {
      getSecretCalls.push(`${namespace}/${name}`)
      if (options.secretReadError) throw options.secretReadError
      const secretData =
        options.secretData === undefined
          ? { 'teams-app-password': b64(APP_PASSWORD) }
          : options.secretData
      if (secretData === null) {
        throw Object.assign(new Error('secret not found'), { statusCode: 404 })
      }
      return { data: structuredClone(secretData) }
    },
  }
  return { gateway: gateway as never, getResourceCalls, getSecretCalls }
}

function lookupCtx(
  gateway: LookupGateway['gateway'],
  overrides: Partial<ExternalChannelLookupContext> = {}
): ExternalChannelLookupContext {
  return {
    gateway,
    channelNamespace: NAMESPACE,
    channelName: CHANNEL,
    communicationChannelRef: REF,
    hostRef: 'agent-fixture',
    providerWorkspaceId: TENANT,
    providerUserId: 'sender-fixture',
    providerDirectoryUserId: ASKED_OBJECT_ID,
    providerChannelId: CONVERSATION_ID,
    serviceUrl: SERVICE_URL,
    ...overrides,
  }
}

type FakeAnswer =
  | { kind: 'json'; status: number; body: unknown }
  | { kind: 'text'; status: number; body: string; contentType?: string }
  | { kind: 'networkError'; error: Error }
  | { kind: 'timeoutError' }
  | { kind: 'hangUntilAbort' }

type FakeCall = {
  url: string
  method: string
  headers: Headers
  body: string | undefined
  hasSignal: boolean
}

type BotConnectorFake = ReturnType<typeof installBotConnectorFake>

function memberAnswer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    aadObjectId: ASKED_OBJECT_ID,
    tenantId: TENANT,
    userPrincipalName: UPN,
    email: ANSWER_EMAIL,
    userRole: 'user',
    ...overrides,
  }
}

async function answerFor(answer: FakeAnswer, init?: RequestInit): Promise<Response> {
  switch (answer.kind) {
    case 'json':
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { 'content-type': 'application/json' },
      })
    case 'text':
      return new Response(answer.body, {
        status: answer.status,
        headers: { 'content-type': answer.contentType ?? 'text/html' },
      })
    case 'networkError':
      throw answer.error
    case 'timeoutError':
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    case 'hangUntilAbort':
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        // Without a signal the request never settles: removing the timeout must
        // hang the test until its own timeout fails it.
        if (!signal) return
        const rejectTimeout = () =>
          reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
        if (signal.aborted) {
          rejectTimeout()
          return
        }
        signal.addEventListener('abort', rejectTimeout, { once: true })
      })
  }
}

function installBotConnectorFake(options: { token?: FakeAnswer; member?: FakeAnswer } = {}): {
  calls: { token: FakeCall[]; member: FakeCall[]; unexpected: string[] }
  setTokenAnswer(answer: FakeAnswer): void
  setMemberAnswer(answer: FakeAnswer): void
} {
  let tokenAnswer: FakeAnswer = options.token ?? {
    kind: 'json',
    status: 200,
    body: { access_token: TOKEN },
  }
  let memberAnswerValue: FakeAnswer = options.member ?? {
    kind: 'json',
    status: 200,
    body: memberAnswer(),
  }
  const calls: { token: FakeCall[]; member: FakeCall[]; unexpected: string[] } = {
    token: [],
    member: [],
    unexpected: [],
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const parsed = new URL(url)
    const call: FakeCall = {
      url,
      method: String(init?.method ?? 'GET'),
      headers: new Headers(init?.headers as HeadersInit | undefined),
      body:
        init?.body instanceof URLSearchParams
          ? init.body.toString()
          : typeof init?.body === 'string'
            ? init.body
            : undefined,
      hasSignal: init?.signal instanceof AbortSignal,
    }
    if (parsed.hostname === 'login.microsoftonline.com') {
      calls.token.push(call)
      return answerFor(tokenAnswer, init)
    }
    if (parsed.hostname === 'smba.trafficmanager.net') {
      calls.member.push(call)
      return answerFor(memberAnswerValue, init)
    }
    calls.unexpected.push(url)
    throw new Error(`unexpected fetch ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return {
    calls,
    setTokenAnswer(answer: FakeAnswer) {
      tokenAnswer = answer
    },
    setMemberAnswer(answer: FakeAnswer) {
      memberAnswerValue = answer
    },
  }
}

function expectOutcomeLog(
  ref: string,
  outcome: string,
  expectedProviderError?: string
): Record<string, unknown> {
  const matching = logLines.filter(
    line => line.fields.communicationChannelRef === ref && line.fields.outcome === outcome
  )
  expect(matching).toHaveLength(1)
  const fields = matching[0]!.fields
  expect(
    Object.keys(fields).every(
      key => key === 'communicationChannelRef' || key === 'outcome' || key === 'providerError'
    )
  ).toBe(true)
  if (expectedProviderError !== undefined) {
    expect(fields.providerError).toBe(expectedProviderError)
  }
  const serialized = JSON.stringify(logLines)
  expect(serialized).not.toContain(ANSWER_EMAIL)
  expect(serialized).not.toContain(UPN)
  expect(serialized).not.toContain(ASKED_OBJECT_ID)
  expect(serialized).not.toContain(ASKED_OBJECT_ID.toUpperCase())
  expect(serialized).not.toContain(TOKEN)
  expect(serialized).not.toContain(APP_PASSWORD)
  return fields
}

beforeEach(() => {
  logLines.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Teams member lookup: address check (X4)', () => {
  it.each([
    { label: 'absent serviceUrl', serviceUrl: null },
    { label: 'empty serviceUrl', serviceUrl: '' },
    { label: 'whitespace serviceUrl', serviceUrl: '   ' },
    { label: 'another host', serviceUrl: 'https://example.test/amer/' },
    { label: 'http scheme', serviceUrl: 'http://smba.trafficmanager.net/amer/' },
    { label: 'subdomain of the Teams host', serviceUrl: 'https://x.smba.trafficmanager.net/amer/' },
    { label: 'botframework.com', serviceUrl: 'https://botframework.com/amer/' },
    { label: 'subdomain of botframework.com', serviceUrl: 'https://api.botframework.com/amer/' },
    {
      label: 'explicit non-default port',
      serviceUrl: 'https://smba.trafficmanager.net:8443/amer/',
    },
    {
      label: 'credentials in the URL',
      serviceUrl: 'https://user:pass@smba.trafficmanager.net/amer/',
    },
    { label: 'query string', serviceUrl: 'https://smba.trafficmanager.net/amer/?x=1' },
    { label: 'fragment', serviceUrl: 'https://smba.trafficmanager.net/amer/#x' },
    { label: 'not a URL', serviceUrl: 'not a url' },
  ])(
    'refuses $label with refused_unremembered and no Secret, token or member call',
    async ({ serviceUrl }) => {
      const gateway = createLookupGateway()
      const connector = installBotConnectorFake()

      const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway, { serviceUrl }))

      expect(result).toEqual({ kind: 'refused_unremembered' })
      expect(gateway.getResourceCalls).toEqual([])
      expect(gateway.getSecretCalls).toEqual([])
      expect(connector.calls.token).toHaveLength(0)
      expect(connector.calls.member).toHaveLength(0)
      expect(connector.calls.unexpected).toEqual([])
      expectOutcomeLog(REF, 'refused_unremembered')
    }
  )

  it.each([
    'https://smba.trafficmanager.net/amer/',
    'https://smba.trafficmanager.net/teams/',
    'https://smba.trafficmanager.net',
  ])('accepts the address %s and reaches the member request', async serviceUrl => {
    const gateway = createLookupGateway()
    const connector = installBotConnectorFake()

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway, { serviceUrl }))

    expect(result).toEqual({ kind: 'email', email: ANSWER_EMAIL })
    expect(connector.calls.token).toHaveLength(1)
    expect(connector.calls.member).toHaveLength(1)
    expectOutcomeLog(REF, 'email')
  })
})

describe('Teams member lookup: tenant check (X4)', () => {
  it.each([
    { label: 'another tenant', providerWorkspaceId: OTHER_TENANT },
    { label: 'an absent tenant', providerWorkspaceId: null },
    { label: 'an empty tenant', providerWorkspaceId: '' },
  ])(
    'refuses $label with refused_unremembered and no Secret read or token request',
    async ({ providerWorkspaceId }) => {
      const gateway = createLookupGateway()
      const connector = installBotConnectorFake()

      const result = await lookupTeamsMemberEmail(
        lookupCtx(gateway.gateway, { providerWorkspaceId })
      )

      expect(result).toEqual({ kind: 'refused_unremembered' })
      expect(gateway.getResourceCalls).toEqual([`communicationchannels/${NAMESPACE}/${CHANNEL}`])
      expect(gateway.getSecretCalls).toEqual([])
      expect(connector.calls.token).toHaveLength(0)
      expect(connector.calls.member).toHaveLength(0)
      expectOutcomeLog(REF, 'refused_unremembered')
    }
  )
})

describe('Teams member lookup: tenant ids compared without case (B-05)', () => {
  // Tenant UUIDs with letters, so that case can differ.
  const HEX_TENANT = 'abcdef12-3456-4abc-8def-0123456789ab'
  const OTHER_HEX_TENANT = 'fedcba98-7654-4cba-8fed-ba9876543210'

  function channelWithTenant(tenantId: string): CommunicationChannelResource {
    const channel = teamsChannel()
    channel.spec!.teamsSettings = { appName: 'Fixture Teams app', appId: APP_ID, tenantId }
    return channel
  }

  it.each([
    {
      label: 'upper-case settings tenant, lower-case activity and member tenant',
      settings: HEX_TENANT.toUpperCase(),
      activity: HEX_TENANT,
      member: HEX_TENANT,
    },
    {
      label: 'lower-case settings tenant, upper-case activity and member tenant',
      settings: HEX_TENANT,
      activity: HEX_TENANT.toUpperCase(),
      member: HEX_TENANT.toUpperCase(),
    },
    {
      label: 'activity tenant differs from the settings tenant only in case',
      settings: HEX_TENANT,
      activity: HEX_TENANT.toUpperCase(),
      member: HEX_TENANT,
    },
    {
      label: 'member tenant differs from the settings tenant only in case',
      settings: HEX_TENANT,
      activity: HEX_TENANT,
      member: HEX_TENANT.toUpperCase(),
    },
  ])(
    'reaches the member call and returns email: $label',
    async ({ settings, activity, member }) => {
      const gateway = createLookupGateway({ channel: channelWithTenant(settings) })
      const connector = installBotConnectorFake({
        member: { kind: 'json', status: 200, body: memberAnswer({ tenantId: member }) },
      })

      const result = await lookupTeamsMemberEmail(
        lookupCtx(gateway.gateway, { providerWorkspaceId: activity })
      )

      expect(result).toEqual({ kind: 'email', email: ANSWER_EMAIL })
      expect(gateway.getSecretCalls).toEqual([`${NAMESPACE}/${SECRET_NAME}`])
      expect(connector.calls.token).toHaveLength(1)
      expect(connector.calls.member).toHaveLength(1)
      expectOutcomeLog(REF, 'email')
    }
  )

  it.each([
    { label: 'upper-case other tenant', activity: OTHER_HEX_TENANT.toUpperCase() },
    { label: 'lower-case other tenant', activity: OTHER_HEX_TENANT },
  ])(
    'still refuses an activity of another tenant ($label) with tenant_mismatch',
    async ({ activity }) => {
      const gateway = createLookupGateway({ channel: channelWithTenant(HEX_TENANT.toUpperCase()) })
      const connector = installBotConnectorFake()

      const result = await lookupTeamsMemberEmail(
        lookupCtx(gateway.gateway, { providerWorkspaceId: activity })
      )

      expect(result).toEqual({ kind: 'refused_unremembered' })
      expect(gateway.getResourceCalls).toEqual([`communicationchannels/${NAMESPACE}/${CHANNEL}`])
      expect(gateway.getSecretCalls).toEqual([])
      expect(connector.calls.token).toHaveLength(0)
      expect(connector.calls.member).toHaveLength(0)
      expectOutcomeLog(REF, 'refused_unremembered', 'tenant_mismatch')
    }
  )

  it.each([
    { label: 'upper-case other tenant', member: OTHER_HEX_TENANT.toUpperCase() },
    { label: 'lower-case other tenant', member: OTHER_HEX_TENANT },
  ])(
    'still refuses a member answer of another tenant ($label) with refused_remembered',
    async ({ member }) => {
      const gateway = createLookupGateway({ channel: channelWithTenant(HEX_TENANT.toUpperCase()) })
      const connector = installBotConnectorFake({
        member: { kind: 'json', status: 200, body: memberAnswer({ tenantId: member }) },
      })

      const result = await lookupTeamsMemberEmail(
        lookupCtx(gateway.gateway, { providerWorkspaceId: HEX_TENANT })
      )

      expect(result).toEqual({ kind: 'refused_remembered' })
      expect(connector.calls.token).toHaveLength(1)
      expect(connector.calls.member).toHaveLength(1)
      const logged = expectOutcomeLog(REF, 'refused_remembered')
      expect(logged).toEqual({ communicationChannelRef: REF, outcome: 'refused_remembered' })
    }
  )
})

describe('Teams member lookup: missing channel, projection or credentials (X4)', () => {
  it('fails when the channel is missing (404)', async () => {
    const gateway = createLookupGateway({ channel: null })
    const connector = installBotConnectorFake()

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'failed' })
    expect(gateway.getResourceCalls).toEqual([`communicationchannels/${NAMESPACE}/${CHANNEL}`])
    expect(gateway.getSecretCalls).toEqual([])
    expect(connector.calls.token).toHaveLength(0)
    expect(connector.calls.member).toHaveLength(0)
    expectOutcomeLog(REF, 'failed', 'channel_not_found')
  })

  it('fails when the channel read is not a 404', async () => {
    const channelError = Object.assign(new Error('fixture 503'), { statusCode: 503 })
    const gateway = createLookupGateway({ channelReadError: channelError })
    const connector = installBotConnectorFake()

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'failed' })
    expect(gateway.getResourceCalls).toEqual([`communicationchannels/${NAMESPACE}/${CHANNEL}`])
    expect(gateway.getSecretCalls).toEqual([])
    expect(connector.calls.token).toHaveLength(0)
    expect(connector.calls.member).toHaveLength(0)
    expectOutcomeLog(REF, 'failed', 'channel_unreadable')
  })

  it.each<{ label: string; channel: () => CommunicationChannelResource }>([
    { label: 'a Slack-only channel (F-S)', channel: () => slackOnlyChannel() },
    {
      label: 'a channel without appName and annotation',
      channel: () => {
        const channel = teamsChannel()
        channel.spec!.teamsSettings = { appId: APP_ID, tenantId: TENANT }
        return channel
      },
    },
    {
      label: 'a channel without appId',
      channel: () => {
        const channel = teamsChannel()
        channel.spec!.teamsSettings = { appName: 'Fixture Teams app', tenantId: TENANT }
        return channel
      },
    },
    {
      label: 'a channel whose appId is not a UUID',
      channel: () => {
        const channel = teamsChannel()
        channel.spec!.teamsSettings = {
          appName: 'Fixture Teams app',
          appId: 'not-a-uuid-fixture',
          tenantId: TENANT,
        }
        return channel
      },
    },
    {
      label: 'a channel without tenantId',
      channel: () => {
        const channel = teamsChannel()
        channel.spec!.teamsSettings = { appName: 'Fixture Teams app', appId: APP_ID }
        return channel
      },
    },
    {
      label: 'a channel whose tenantId is not a UUID',
      channel: () => {
        const channel = teamsChannel()
        channel.spec!.teamsSettings = {
          appName: 'Fixture Teams app',
          appId: APP_ID,
          tenantId: 'not-a-uuid-fixture',
        }
        return channel
      },
    },
    {
      label: 'a channel without hostRef',
      channel: () => {
        const channel = teamsChannel()
        delete channel.spec!.hostRef
        return channel
      },
    },
    {
      label: 'a channel without credentialsSecretRef.name',
      channel: () => {
        const channel = teamsChannel()
        channel.spec!.credentialsSecretRef = {}
        return channel
      },
    },
  ])('fails with no Secret read or provider call for $label', async ({ channel }) => {
    const gateway = createLookupGateway({ channel: channel() })
    const connector = installBotConnectorFake()

    const result = await lookupTeamsMemberEmail(
      lookupCtx(gateway.gateway, { channelName: channel().metadata?.name ?? CHANNEL })
    )

    expect(result).toEqual({ kind: 'failed' })
    expect(gateway.getResourceCalls).toHaveLength(1)
    expect(gateway.getSecretCalls).toEqual([])
    expect(connector.calls.token).toHaveLength(0)
    expect(connector.calls.member).toHaveLength(0)
    expectOutcomeLog(REF, 'failed')
  })

  it('fails when the Secret is missing (404) and makes no provider call', async () => {
    const gateway = createLookupGateway({ secretData: null })
    const connector = installBotConnectorFake()

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'failed' })
    expect(gateway.getSecretCalls).toEqual([`${NAMESPACE}/${SECRET_NAME}`])
    expect(connector.calls.token).toHaveLength(0)
    expect(connector.calls.member).toHaveLength(0)
    expectOutcomeLog(REF, 'failed', 'secret_not_found')
  })

  it('fails when the Secret read is not a 404 and makes no provider call', async () => {
    const secretError = Object.assign(new Error('fixture 503'), { statusCode: 503 })
    const gateway = createLookupGateway({ secretReadError: secretError })
    const connector = installBotConnectorFake()

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'failed' })
    expect(gateway.getSecretCalls).toEqual([`${NAMESPACE}/${SECRET_NAME}`])
    expect(connector.calls.token).toHaveLength(0)
    expect(connector.calls.member).toHaveLength(0)
    expectOutcomeLog(REF, 'failed', 'secret_unreadable')
  })

  it.each<{ label: string; secretData: Record<string, string> }>([
    {
      label: 'a Secret holding only slack-bot-token',
      secretData: { 'slack-bot-token': b64('fixture-slack-bot-token') },
    },
    { label: 'a Secret without the teams-app-password key', secretData: {} },
    {
      label: 'a Secret whose teams-app-password is empty',
      secretData: { 'teams-app-password': '' },
    },
  ])('fails with teams_app_password_missing for $label', async ({ secretData }) => {
    const gateway = createLookupGateway({ secretData })
    const connector = installBotConnectorFake()

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'failed' })
    expect(gateway.getSecretCalls).toEqual([`${NAMESPACE}/${SECRET_NAME}`])
    expect(connector.calls.token).toHaveLength(0)
    expect(connector.calls.member).toHaveLength(0)
    expectOutcomeLog(REF, 'failed', 'teams_app_password_missing')
  })
})

describe('Teams member lookup: token exchange failures (X4)', () => {
  it.each<{ label: string; answer: FakeAnswer; providerError: string }>([
    {
      label: 'a refused token exchange (400)',
      answer: { kind: 'json', status: 400, body: { error: 'invalid_client' } },
      providerError: 'invalid_client',
    },
    {
      label: 'a 429 token answer',
      answer: { kind: 'json', status: 429, body: { error: 'throttled_fixture' } },
      providerError: 'throttled_fixture',
    },
    {
      label: 'a 5xx token answer',
      answer: { kind: 'json', status: 500, body: { error: 'server_error_fixture' } },
      providerError: 'server_error_fixture',
    },
    {
      label: 'a 2xx token answer whose body is not JSON',
      answer: { kind: 'text', status: 200, body: '<html>bad gateway</html>' },
      providerError: 'teams_token_exchange_failed',
    },
    {
      label: 'a 2xx token answer without an access token',
      answer: { kind: 'json', status: 200, body: {} },
      providerError: 'teams_token_exchange_failed',
    },
    {
      label: 'a 5xx token answer whose body is not JSON',
      answer: { kind: 'text', status: 503, body: '<html>service unavailable</html>' },
      providerError: 'teams_token_exchange_failed',
    },
    {
      label: 'a network error of the token request',
      answer: { kind: 'networkError', error: new Error('fixture network error') },
      providerError: 'network_error',
    },
    {
      label: 'a timeout signal of the token request',
      answer: { kind: 'timeoutError' },
      providerError: 'timeout',
    },
  ])('fails on $label with no member call', async ({ answer, providerError }) => {
    const gateway = createLookupGateway()
    const connector = installBotConnectorFake({ token: answer })

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'failed' })
    expect(connector.calls.token).toHaveLength(1)
    expect(connector.calls.member).toHaveLength(0)
    expect(connector.calls.unexpected).toEqual([])
    expectOutcomeLog(REF, 'failed', providerError)
  })

  it('fails the lookup when the token request hangs past the 3 s timeout', async () => {
    const gateway = createLookupGateway()
    const connector = installBotConnectorFake({ token: { kind: 'hangUntilAbort' } })
    const startedAt = Date.now()

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    const elapsed = Date.now() - startedAt
    expect(result).toEqual({ kind: 'failed' })
    expect(elapsed).toBeGreaterThanOrEqual(2500)
    expect(elapsed).toBeLessThan(8000)
    expect(connector.calls.token).toHaveLength(1)
    expect(connector.calls.token[0]!.hasSignal).toBe(true)
    expect(connector.calls.member).toHaveLength(0)
    expectOutcomeLog(REF, 'failed', 'timeout')
  }, 10_000)
})

// Bot Connector error bodies. The Bot Connector REST reference documents every
// 4xx and 5xx body as an ErrorResponse object whose `error` is an Error object
// with `code`, `message` and `innerHttpError`:
// https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference
// No Bot Framework SDK and no live capture exist in the repository, so these
// bodies are built from that documented shape; the `message` values are
// synthetic fixture text.
function botConnectorError(code: string): { error: { code: string; message: string } } {
  return { error: { code, message: 'fixture message' } }
}

describe('Teams member lookup: member request outcomes (X4)', () => {
  it.each<{ label: string; answer: FakeAnswer; outcome: string; providerError: string }>([
    {
      label: '403 BotNotInConversationRoster',
      answer: { kind: 'json', status: 403, body: botConnectorError('BotNotInConversationRoster') },
      outcome: 'failed',
      providerError: 'BotNotInConversationRoster',
    },
    {
      label: '404 ConversationNotFound',
      answer: { kind: 'json', status: 404, body: botConnectorError('ConversationNotFound') },
      outcome: 'failed',
      providerError: 'ConversationNotFound',
    },
    {
      label: '404 MemberNotFoundInConversation',
      answer: {
        kind: 'json',
        status: 404,
        body: botConnectorError('MemberNotFoundInConversation'),
      },
      outcome: 'refused_unremembered',
      providerError: 'MemberNotFoundInConversation',
    },
    {
      label: '404 with the flat body { error: "MemberNotFoundInConversation" }',
      answer: { kind: 'json', status: 404, body: { error: 'MemberNotFoundInConversation' } },
      outcome: 'failed',
      providerError: 'http_404',
    },
    {
      label: '404 whose error object has no code',
      answer: { kind: 'json', status: 404, body: { error: { message: 'fixture message' } } },
      outcome: 'failed',
      providerError: 'http_404',
    },
    {
      label: '429',
      answer: { kind: 'json', status: 429, body: botConnectorError('TooManyRequests_fixture') },
      outcome: 'failed',
      providerError: 'TooManyRequests_fixture',
    },
    {
      label: '5xx with a JSON error',
      answer: { kind: 'json', status: 502, body: botConnectorError('BadGateway_fixture') },
      outcome: 'failed',
      providerError: 'BadGateway_fixture',
    },
    {
      label: '5xx with a non-JSON body',
      answer: { kind: 'text', status: 500, body: '<html>service unavailable</html>' },
      outcome: 'failed',
      providerError: 'http_500',
    },
    {
      label: '429 with a non-JSON body',
      answer: { kind: 'text', status: 429, body: 'slow down' },
      outcome: 'failed',
      providerError: 'http_429',
    },
    {
      label: 'a 2xx body that is not JSON',
      answer: { kind: 'text', status: 200, body: '<html>proxy page</html>' },
      outcome: 'failed',
      providerError: 'invalid_response_body',
    },
    {
      label: 'a 2xx body that is an empty JSON array',
      answer: { kind: 'json', status: 200, body: [] },
      outcome: 'failed',
      providerError: 'invalid_response_body',
    },
    {
      label: 'a network error of the member request',
      answer: { kind: 'networkError', error: new Error('fixture network error') },
      outcome: 'failed',
      providerError: 'network_error',
    },
    {
      label: 'a timeout signal of the member request',
      answer: { kind: 'timeoutError' },
      outcome: 'failed',
      providerError: 'timeout',
    },
  ])(
    'answers $outcome for $label with one token call and one member call',
    async ({ answer, outcome, providerError }) => {
      const gateway = createLookupGateway()
      const connector = installBotConnectorFake({ member: answer })

      const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

      expect(result).toEqual({ kind: outcome })
      expect(connector.calls.token).toHaveLength(1)
      expect(connector.calls.member).toHaveLength(1)
      expect(connector.calls.unexpected).toEqual([])
      expectOutcomeLog(REF, outcome, providerError)
    }
  )

  it('fails the lookup when the member request hangs past the 3 s timeout', async () => {
    const gateway = createLookupGateway()
    const connector = installBotConnectorFake({ member: { kind: 'hangUntilAbort' } })
    const startedAt = Date.now()

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    const elapsed = Date.now() - startedAt
    expect(result).toEqual({ kind: 'failed' })
    expect(elapsed).toBeGreaterThanOrEqual(2500)
    expect(elapsed).toBeLessThan(8000)
    expect(connector.calls.token).toHaveLength(1)
    expect(connector.calls.member).toHaveLength(1)
    expect(connector.calls.member[0]!.hasSignal).toBe(true)
    expectOutcomeLog(REF, 'failed', 'timeout')
  }, 10_000)

  it('the outcome line carries the provider code and never the provider message', async () => {
    const gateway = createLookupGateway()
    const connector = installBotConnectorFake({
      member: {
        kind: 'json',
        status: 404,
        body: {
          error: { code: 'MemberNotFoundInConversation', message: 'fixture-secret-message' },
        },
      },
    })

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'refused_unremembered' })
    expect(connector.calls.member).toHaveLength(1)
    // Liveness witness: the outcome line was written, with the code.
    expectOutcomeLog(REF, 'refused_unremembered', 'MemberNotFoundInConversation')
    expect(logLines.length).toBeGreaterThan(0)
    expect(JSON.stringify(logLines)).not.toContain('fixture-secret-message')
  })
})

describe('Teams member lookup: acceptance conditions (X4)', () => {
  it('returns email for a 200 that passes all five conditions and sends the provider requests as specified', async () => {
    const gateway = createLookupGateway()
    const connector = installBotConnectorFake()

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'email', email: ANSWER_EMAIL })
    expect(gateway.getResourceCalls).toEqual([`communicationchannels/${NAMESPACE}/${CHANNEL}`])
    expect(gateway.getSecretCalls).toEqual([`${NAMESPACE}/${SECRET_NAME}`])
    expect(connector.calls.token).toHaveLength(1)
    expect(connector.calls.member).toHaveLength(1)
    expect(connector.calls.unexpected).toEqual([])

    const tokenCall = connector.calls.token[0]!
    expect(tokenCall.url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`)
    expect(tokenCall.method).toBe('POST')
    expect(tokenCall.hasSignal).toBe(true)
    const tokenBody = new URLSearchParams(tokenCall.body)
    expect(tokenBody.get('client_id')).toBe(APP_ID)
    expect(tokenBody.get('client_secret')).toBe(APP_PASSWORD)
    expect(tokenBody.get('grant_type')).toBe('client_credentials')
    expect(tokenBody.get('scope')).toBe('https://api.botframework.com/.default')

    const memberCall = connector.calls.member[0]!
    expect(memberCall.url).toBe(
      `${SERVICE_URL}v3/conversations/${encodeURIComponent(
        CONVERSATION_ID
      )}/members/${encodeURIComponent(ASKED_OBJECT_ID)}`
    )
    expect(memberCall.method).toBe('GET')
    expect(memberCall.hasSignal).toBe(true)
    expect(memberCall.headers.get('Authorization')).toBe(`Bearer ${TOKEN}`)

    const logged = expectOutcomeLog(REF, 'email')
    expect(logged).toEqual({ communicationChannelRef: REF, outcome: 'email' })
  })

  it.each<{ label: string; body: Record<string, unknown> }>([
    {
      label: 'aadObjectId is another object id',
      body: memberAnswer({ aadObjectId: OTHER_OBJECT_ID }),
    },
    { label: 'aadObjectId is missing', body: memberAnswer({ aadObjectId: undefined }) },
    { label: 'aadObjectId is empty', body: memberAnswer({ aadObjectId: '' }) },
    { label: 'tenantId is another tenant', body: memberAnswer({ tenantId: OTHER_TENANT }) },
    { label: 'tenantId is missing', body: memberAnswer({ tenantId: undefined }) },
    { label: 'userRole is missing', body: memberAnswer({ userRole: undefined }) },
    { label: 'userRole is admin', body: memberAnswer({ userRole: 'admin' }) },
    { label: 'userRole is guest', body: memberAnswer({ userRole: 'guest' }) },
    {
      label: 'userPrincipalName contains #EXT#',
      body: memberAnswer({ userPrincipalName: 'sender-fixture_ext#EXT#@example.test' }),
    },
    { label: 'email is empty', body: memberAnswer({ email: '' }) },
    { label: 'email is missing', body: memberAnswer({ email: undefined }) },
    { label: 'email is whitespace', body: memberAnswer({ email: '   ' }) },
  ])('answers refused_remembered when $label', async ({ body }) => {
    const gateway = createLookupGateway()
    const connector = installBotConnectorFake({
      member: { kind: 'json', status: 200, body },
    })

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'refused_remembered' })
    expect(connector.calls.token).toHaveLength(1)
    expect(connector.calls.member).toHaveLength(1)
    expectOutcomeLog(REF, 'refused_remembered')
  })

  it('never uses the sign-in name as the email when the email is empty', async () => {
    const gateway = createLookupGateway()
    const connector = installBotConnectorFake({
      member: {
        kind: 'json',
        status: 200,
        body: memberAnswer({ email: '', userPrincipalName: 'signin-fixture@example.test' }),
      },
    })

    const result = await lookupTeamsMemberEmail(lookupCtx(gateway.gateway))

    expect(result).toEqual({ kind: 'refused_remembered' })
    expect(connector.calls.member).toHaveLength(1)
    expect(JSON.stringify(logLines)).not.toContain('signin-fixture@example.test')
    expectOutcomeLog(REF, 'refused_remembered')
  })

  it.each<{ label: string; asked: string; answered: string }>([
    {
      label: 'lower-case asked id and upper-case answer',
      asked: ASKED_OBJECT_ID,
      answered: ASKED_OBJECT_ID.toUpperCase(),
    },
    {
      label: 'upper-case asked id and lower-case answer',
      asked: ASKED_OBJECT_ID.toUpperCase(),
      answered: ASKED_OBJECT_ID,
    },
    {
      label: 'mixed-case asked id and mixed-case answer',
      asked: 'AaAaAaAa-BbBb-4cCc-8DdD-EeEeEeEeEeEe',
      answered: ASKED_OBJECT_ID,
    },
  ])('compares the object id in lower case: $label', async ({ asked, answered }) => {
    const gateway = createLookupGateway()
    const connector = installBotConnectorFake({
      member: {
        kind: 'json',
        status: 200,
        body: memberAnswer({ aadObjectId: answered }),
      },
    })

    const result = await lookupTeamsMemberEmail(
      lookupCtx(gateway.gateway, { providerDirectoryUserId: asked })
    )

    expect(result).toEqual({ kind: 'email', email: ANSWER_EMAIL })
    expect(connector.calls.member).toHaveLength(1)
    expect(connector.calls.member[0]!.url).toContain(encodeURIComponent(asked))
    expectOutcomeLog(REF, 'email')
  })
})
