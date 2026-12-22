import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExternalChannelLookupContext } from '../src/services/externalChannelMediumAdapters.js'
import {
  type TeamsMemberCause,
  lookupTeamsMemberCause,
  lookupTeamsMemberEmail,
} from '../src/services/teamsMemberLookup.js'
import type { CommunicationChannelResource } from '../src/services/workflowApprovalMediumTeamsVerificationService.js'

const logLines = vi.hoisted(
  () => [] as Array<{ level: string; fields: Record<string, unknown>; message: string }>
)

vi.mock('../src/observability/logger.js', () => {
  const write = (level: string) => (fields: Record<string, unknown>, message: string) => {
    logLines.push({ level, fields, message })
  }
  return {
    rootLogger: {
      child: () => ({
        debug: write('debug'),
        info: write('info'),
        warn: write('warn'),
        error: write('error'),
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
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const CONVERSATION_ID = '19:conversation-fixture@thread.tacv2'
const TOKEN = 'fixture-teams-access-token'
const SECRET_NAME = 'teams-fixture-credentials'

type FakeAnswer = (signal: AbortSignal) => Promise<Response>

type Scenario = {
  ctx?: Partial<ExternalChannelLookupContext>
  channel?: CommunicationChannelResource | Error
  secret?: Record<string, string> | Error
  token?: FakeAnswer
  member?: FakeAnswer
}

type Calls = { channel: number; secret: number; token: number; member: number }

function teamsChannel(): CommunicationChannelResource {
  return {
    metadata: { name: CHANNEL, namespace: NAMESPACE },
    spec: {
      hostRef: 'agent-fixture',
      credentialsSecretRef: { name: SECRET_NAME },
      teamsSettings: { appName: 'Fixture Teams app', appId: APP_ID, tenantId: TENANT },
      access: { users: ['user-fixture'] },
    },
  }
}

function teamsChannelWith(
  spec: Partial<NonNullable<CommunicationChannelResource['spec']>>
): CommunicationChannelResource {
  const channel = teamsChannel()
  return { ...channel, spec: { ...channel.spec, ...spec } }
}

function slackOnlyChannel(): CommunicationChannelResource {
  return {
    metadata: { name: CHANNEL, namespace: NAMESPACE },
    spec: {
      hostRef: 'agent-fixture',
      credentialsSecretRef: { name: SECRET_NAME },
      slackSettings: { workspaceId: 'T0FIXTURE1' },
      access: { users: ['user-fixture'] },
    },
  }
}

function k8sError(statusCode: number): Error {
  return Object.assign(new Error(`fixture ${statusCode}`), { statusCode })
}

function json(status: number, body: unknown): FakeAnswer {
  return async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
}

function text(status: number, body: string): FakeAnswer {
  return async () => new Response(body, { status, headers: { 'content-type': 'text/html' } })
}

function rejects(error: Error): FakeAnswer {
  return async () => {
    throw error
  }
}

/** Settles only when the request's signal aborts, with the signal's own reason. */
const hangsUntilAbort: FakeAnswer = signal =>
  new Promise<Response>((_resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })

/** Answers the headers at once; the body settles only when the signal aborts. */
const bodyHangsUntilAbort: FakeAnswer = async signal =>
  new Response(
    new ReadableStream({
      start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  )

function member(overrides: Record<string, unknown> = {}): FakeAnswer {
  return json(200, {
    aadObjectId: ASKED_OBJECT_ID,
    tenantId: TENANT,
    userPrincipalName: 'sender-fixture@example.test',
    email: ANSWER_EMAIL,
    userRole: 'user',
    ...overrides,
  })
}

// The Bot Connector REST reference documents every 4xx and 5xx body as an
// ErrorResponse object whose `error` has `code`, `message` and `innerHttpError`:
// https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference
function connectorError(status: number, code: string): FakeAnswer {
  return json(status, { error: { code, message: 'fixture message' } })
}

function timeoutError(): Error {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError')
}

/** Installs the scenario's Kubernetes and provider answers and counts the calls. */
function install(scenario: Scenario): { ctx: ExternalChannelLookupContext; calls: Calls } {
  const calls: Calls = { channel: 0, secret: 0, token: 0, member: 0 }
  const gateway = {
    async getResource() {
      calls.channel += 1
      const channel = scenario.channel ?? teamsChannel()
      if (channel instanceof Error) throw channel
      return channel
    },
    async getSecret() {
      calls.secret += 1
      const secret = scenario.secret ?? {
        'teams-app-password': Buffer.from(APP_PASSWORD, 'utf8').toString('base64'),
      }
      if (secret instanceof Error) throw secret
      return { data: secret }
    },
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal
      if (!signal) throw new Error('provider call without a signal')
      const { hostname } = new URL(String(input))
      if (hostname === 'login.microsoftonline.com') {
        calls.token += 1
        return (scenario.token ?? json(200, { access_token: TOKEN }))(signal)
      }
      if (hostname === 'smba.trafficmanager.net') {
        calls.member += 1
        return (scenario.member ?? member())(signal)
      }
      throw new Error(`unexpected fetch ${hostname}`)
    })
  )
  return {
    ctx: {
      gateway: gateway as never,
      channelNamespace: NAMESPACE,
      channelName: CHANNEL,
      communicationChannelRef: REF,
      hostRef: 'agent-fixture',
      providerWorkspaceId: TENANT,
      providerUserId: 'sender-fixture',
      providerDirectoryUserId: ASKED_OBJECT_ID,
      providerChannelId: CONVERSATION_ID,
      serviceUrl: SERVICE_URL,
      ...scenario.ctx,
    },
    calls,
  }
}

function outcomeLine(outcome: string, providerError?: string) {
  return {
    level: outcome === 'email' ? 'info' : 'warn',
    fields: {
      communicationChannelRef: REF,
      outcome,
      ...(providerError ? { providerError } : {}),
    },
    message: 'teams member lookup outcome',
  }
}

const NO_CALLS: Calls = { channel: 0, secret: 0, token: 0, member: 0 }
const CHANNEL_READ: Calls = { ...NO_CALLS, channel: 1 }
const SECRET_READ: Calls = { ...CHANNEL_READ, secret: 1 }
const TOKEN_ASKED: Calls = { ...SECRET_READ, token: 1 }
const MEMBER_ASKED: Calls = { ...TOKEN_ASKED, member: 1 }

type LookupCase = {
  label: string
  scenario: Scenario
  cause: Exclude<TeamsMemberCause['kind'], 'email'>
  neutral: 'failed' | 'refused_unremembered' | 'refused_remembered'
  calls: Calls
  providerError?: string
}

const REFUSED_BEFORE_THE_MEMBER_ANSWER: LookupCase[] = [
  ...[null, '', '   '].map(
    (serviceUrl): LookupCase => ({
      label: `no service address (${JSON.stringify(serviceUrl)})`,
      scenario: { ctx: { serviceUrl } },
      cause: 'address_unusable',
      neutral: 'refused_unremembered',
      calls: NO_CALLS,
      providerError: 'service_url_missing',
    })
  ),
  ...[
    'https://example.test/amer/',
    'http://smba.trafficmanager.net/amer/',
    'https://x.smba.trafficmanager.net/amer/',
    'https://botframework.com/amer/',
    'https://api.botframework.com/amer/',
    'https://smba.trafficmanager.net:8443/amer/',
    'https://user:pass@smba.trafficmanager.net/amer/',
    'https://smba.trafficmanager.net/amer/?x=1',
    'https://smba.trafficmanager.net/amer/#x',
    'not a url',
  ].map(
    (serviceUrl): LookupCase => ({
      label: `the service address ${serviceUrl}`,
      scenario: { ctx: { serviceUrl } },
      cause: 'address_unusable',
      neutral: 'refused_unremembered',
      calls: NO_CALLS,
      providerError: 'service_url_unsupported',
    })
  ),
  ...[OTHER_TENANT, null, ''].map(
    (providerWorkspaceId): LookupCase => ({
      label: `a message of the tenant ${JSON.stringify(providerWorkspaceId)}`,
      scenario: { ctx: { providerWorkspaceId } },
      cause: 'tenant_mismatch',
      neutral: 'refused_unremembered',
      calls: CHANNEL_READ,
      providerError: 'tenant_mismatch',
    })
  ),
  {
    label: 'a 404 MemberNotFoundInConversation',
    scenario: { member: connectorError(404, 'MemberNotFoundInConversation') },
    cause: 'member_not_found',
    neutral: 'refused_unremembered',
    calls: MEMBER_ASKED,
    providerError: 'MemberNotFoundInConversation',
  },
]

const REFUSED_BY_THE_MEMBER_ANSWER: LookupCase[] = (
  [
    ['another object id', { aadObjectId: OTHER_OBJECT_ID }, 'member_mismatch'],
    ['no object id', { aadObjectId: undefined }, 'incomplete_answer'],
    ['an empty object id', { aadObjectId: '' }, 'incomplete_answer'],
    ['an object id that is not a string', { aadObjectId: 7 }, 'incomplete_answer'],
    ['another tenant', { tenantId: OTHER_TENANT }, 'external_tenant'],
    ['no tenant', { tenantId: undefined }, 'incomplete_answer'],
    ['a blank tenant', { tenantId: '  ' }, 'incomplete_answer'],
    ['a tenant that is not a string', { tenantId: 7 }, 'incomplete_answer'],
    ['no role', { userRole: undefined }, 'incomplete_answer'],
    ['a blank role', { userRole: '  ' }, 'incomplete_answer'],
    ['a role that is not a string', { userRole: null }, 'incomplete_answer'],
    ['the role admin', { userRole: 'admin' }, 'not_email_linkable'],
    ['the role guest', { userRole: 'guest' }, 'not_email_linkable'],
    [
      'an external sign-in name',
      { userPrincipalName: 'sender-fixture_ext#EXT#@example.test' },
      'not_email_linkable',
    ],
    ['an empty email', { email: '' }, 'no_email'],
    ['no email', { email: undefined }, 'no_email'],
    ['a blank email', { email: '   ' }, 'no_email'],
    // The checks keep their order: object id, tenant, role, sign-in name, email.
    [
      'another object id and no tenant',
      { aadObjectId: OTHER_OBJECT_ID, tenantId: undefined },
      'member_mismatch',
    ],
    [
      'another tenant and no role',
      { tenantId: OTHER_TENANT, userRole: undefined },
      'external_tenant',
    ],
    [
      'no role and an external sign-in name',
      { userRole: undefined, userPrincipalName: 'sender-fixture_ext#EXT#@example.test' },
      'incomplete_answer',
    ],
    ['the role guest and no email', { userRole: 'guest', email: '' }, 'not_email_linkable'],
  ] as Array<[string, Record<string, unknown>, LookupCase['cause']]>
).map(([label, overrides, cause]) => ({
  label: `an answer with ${label}`,
  scenario: { member: member(overrides) },
  cause,
  neutral: 'refused_remembered',
  calls: MEMBER_ASKED,
}))

const FAILED: LookupCase[] = (
  [
    [
      'no object id to ask for',
      { ctx: { providerDirectoryUserId: null } },
      NO_CALLS,
      'directory_user_id_missing',
    ],
    ['no conversation', { ctx: { providerChannelId: null } }, NO_CALLS, 'conversation_id_missing'],
    ['a missing channel', { channel: k8sError(404) }, CHANNEL_READ, 'channel_not_found'],
    ['an unreadable channel', { channel: k8sError(503) }, CHANNEL_READ, 'channel_unreadable'],
    [
      'a channel without Teams settings',
      { channel: slackOnlyChannel() },
      CHANNEL_READ,
      'teams_projection_missing',
    ],
    ...(
      [
        ['no app name', { teamsSettings: { appId: APP_ID, tenantId: TENANT } }],
        ['no app id', { teamsSettings: { appName: 'Fixture Teams app', tenantId: TENANT } }],
        [
          'an app id that is not a UUID',
          {
            teamsSettings: {
              appName: 'Fixture Teams app',
              appId: 'not-a-uuid-fixture',
              tenantId: TENANT,
            },
          },
        ],
        ['no tenant id', { teamsSettings: { appName: 'Fixture Teams app', appId: APP_ID } }],
        [
          'a tenant id that is not a UUID',
          {
            teamsSettings: {
              appName: 'Fixture Teams app',
              appId: APP_ID,
              tenantId: 'not-a-uuid-fixture',
            },
          },
        ],
        ['no hostRef', { hostRef: undefined }],
        ['no credentials Secret name', { credentialsSecretRef: {} }],
      ] as Array<[string, Parameters<typeof teamsChannelWith>[0]]>
    ).map(([label, spec]) => [
      `a Teams channel with ${label}`,
      { channel: teamsChannelWith(spec) },
      CHANNEL_READ,
      'teams_projection_missing',
    ]),
    ['a missing Secret', { secret: k8sError(404) }, SECRET_READ, 'secret_not_found'],
    ['an unreadable Secret', { secret: k8sError(503) }, SECRET_READ, 'secret_unreadable'],
    ['a Secret without the password', { secret: {} }, SECRET_READ, 'teams_app_password_missing'],
    [
      'a Secret with an empty password',
      { secret: { 'teams-app-password': '' } },
      SECRET_READ,
      'teams_app_password_missing',
    ],
    [
      'a Secret of a Slack channel',
      { secret: { 'slack-bot-token': 'Zml4dHVyZQ==' } },
      SECRET_READ,
      'teams_app_password_missing',
    ],
    [
      'a refused token exchange',
      { token: json(400, { error: 'invalid_client' }) },
      TOKEN_ASKED,
      'invalid_client',
    ],
    [
      'a 429 of the token request',
      { token: json(429, { error: 'throttled_fixture' }) },
      TOKEN_ASKED,
      'throttled_fixture',
    ],
    [
      'a 5xx of the token request',
      { token: json(500, { error: 'server_error_fixture' }) },
      TOKEN_ASKED,
      'server_error_fixture',
    ],
    [
      'a 2xx token answer that is not JSON',
      { token: text(200, '<html>bad gateway</html>') },
      TOKEN_ASKED,
      'teams_token_exchange_failed',
    ],
    [
      'a 2xx token answer without an access token',
      { token: json(200, {}) },
      TOKEN_ASKED,
      'teams_token_exchange_failed',
    ],
    [
      'a 5xx token answer that is not JSON',
      { token: text(503, '<html>service unavailable</html>') },
      TOKEN_ASKED,
      'teams_token_exchange_failed',
    ],
    [
      'a network error of the token request',
      { token: rejects(new Error('fixture network error')) },
      TOKEN_ASKED,
      'network_error',
    ],
    ['a timeout of the token request', { token: rejects(timeoutError()) }, TOKEN_ASKED, 'timeout'],
    [
      'a 403 BotNotInConversationRoster',
      { member: connectorError(403, 'BotNotInConversationRoster') },
      MEMBER_ASKED,
      'BotNotInConversationRoster',
    ],
    [
      'a 404 ConversationNotFound',
      { member: connectorError(404, 'ConversationNotFound') },
      MEMBER_ASKED,
      'ConversationNotFound',
    ],
    [
      'a 404 with a flat error body',
      { member: json(404, { error: 'MemberNotFoundInConversation' }) },
      MEMBER_ASKED,
      'http_404',
    ],
    [
      'a 404 whose error has no code',
      { member: json(404, { error: { message: 'fixture message' } }) },
      MEMBER_ASKED,
      'http_404',
    ],
    [
      'a 5xx with an error code',
      { member: connectorError(502, 'BadGateway_fixture') },
      MEMBER_ASKED,
      'BadGateway_fixture',
    ],
    ['a 429 that is not JSON', { member: text(429, 'slow down') }, MEMBER_ASKED, 'http_429'],
    [
      'a 429 of the member request',
      { member: connectorError(429, 'TooManyRequests_fixture') },
      MEMBER_ASKED,
      'TooManyRequests_fixture',
    ],
    [
      'a 5xx that is not JSON',
      { member: text(500, '<html>service unavailable</html>') },
      MEMBER_ASKED,
      'http_500',
    ],
    [
      'a 2xx that is not JSON',
      { member: text(200, '<html>proxy page</html>') },
      MEMBER_ASKED,
      'invalid_response_body',
    ],
    ['a 2xx JSON array', { member: json(200, []) }, MEMBER_ASKED, 'invalid_response_body'],
    [
      'a network error of the member request',
      { member: rejects(new Error('fixture network error')) },
      MEMBER_ASKED,
      'network_error',
    ],
    [
      'a timeout of the member request',
      { member: rejects(timeoutError()) },
      MEMBER_ASKED,
      'timeout',
    ],
  ] as Array<[string, Scenario, Calls, string]>
).map(([label, scenario, calls, providerError]) => ({
  label,
  scenario,
  cause: 'failed',
  neutral: 'failed',
  calls,
  providerError,
}))

beforeEach(() => {
  logLines.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Teams member lookup: the cause and the neutral outcome of each answer', () => {
  it.each([...REFUSED_BEFORE_THE_MEMBER_ANSWER, ...REFUSED_BY_THE_MEMBER_ANSWER, ...FAILED])(
    'reads $label as $cause, and as $neutral for the medium adapter',
    async ({ scenario, cause, neutral, calls, providerError }) => {
      const forCause = install(scenario)
      expect(await lookupTeamsMemberCause(forCause.ctx, null)).toEqual({ kind: cause })
      expect(forCause.calls).toEqual(calls)
      expect(logLines).toEqual([outcomeLine(neutral, providerError)])

      logLines.length = 0
      const forAdapter = install(scenario)
      expect(await lookupTeamsMemberEmail(forAdapter.ctx)).toEqual({ kind: neutral })
      expect(forAdapter.calls).toEqual(calls)
      expect(logLines).toEqual([outcomeLine(neutral, providerError)])
    }
  )

  it.each<{ label: string; scenario: Scenario }>([
    { label: 'the asked object id', scenario: {} },
    {
      label: 'the object id in upper case',
      scenario: { member: member({ aadObjectId: ASKED_OBJECT_ID.toUpperCase() }) },
    },
    {
      label: 'the object id in lower case, asked in upper case',
      scenario: { ctx: { providerDirectoryUserId: ASKED_OBJECT_ID.toUpperCase() } },
    },
    {
      label: 'the object id in lower case, asked in mixed case',
      scenario: { ctx: { providerDirectoryUserId: 'AaAaAaAa-BbBb-4cCc-8DdD-EeEeEeEeEeEe' } },
    },
  ])('returns the email of an accepted answer with $label', async ({ scenario }) => {
    const forCause = install(scenario)
    expect(await lookupTeamsMemberCause(forCause.ctx, null)).toEqual({
      kind: 'email',
      email: ANSWER_EMAIL,
    })
    expect(forCause.calls).toEqual(MEMBER_ASKED)
    expect(logLines).toEqual([outcomeLine('email')])

    logLines.length = 0
    const forAdapter = install(scenario)
    expect(await lookupTeamsMemberEmail(forAdapter.ctx)).toEqual({
      kind: 'email',
      email: ANSWER_EMAIL,
    })
    expect(forAdapter.calls).toEqual(MEMBER_ASKED)
    expect(logLines).toEqual([outcomeLine('email')])
  })
})

describe("Teams member lookup: the caller's signal", () => {
  it.each<{ label: string; scenario: Scenario; calls: Calls }>([
    { label: 'the token request', scenario: { token: hangsUntilAbort }, calls: TOKEN_ASKED },
    {
      label: 'the body of the token answer',
      scenario: { token: bodyHangsUntilAbort },
      calls: TOKEN_ASKED,
    },
    { label: 'the member request', scenario: { member: hangsUntilAbort }, calls: MEMBER_ASKED },
    {
      label: 'the body of the member answer',
      scenario: { member: bodyHangsUntilAbort },
      calls: MEMBER_ASKED,
    },
  ])('ends $label before its own timeout, as a timeout', async ({ scenario, calls }) => {
    const { ctx, calls: made } = install(scenario)
    const startedAt = performance.now()

    const cause = await lookupTeamsMemberCause(ctx, AbortSignal.timeout(200))

    expect(cause).toEqual({ kind: 'failed' })
    expect(performance.now() - startedAt).toBeLessThan(2500)
    expect(made).toEqual(calls)
    expect(logLines).toEqual([outcomeLine('failed', 'timeout')])
  })

  it.each<{ label: string; scenario: Scenario; calls: Calls }>([
    { label: 'the token request', scenario: { token: hangsUntilAbort }, calls: TOKEN_ASKED },
    { label: 'the member request', scenario: { member: hangsUntilAbort }, calls: MEMBER_ASKED },
  ])(
    'keeps the 3 s timeout of $label when the signal does not abort',
    async ({ scenario, calls }) => {
      const { ctx, calls: made } = install(scenario)
      const startedAt = performance.now()

      const cause = await lookupTeamsMemberCause(ctx, new AbortController().signal)

      const elapsed = performance.now() - startedAt
      expect(cause).toEqual({ kind: 'failed' })
      expect(elapsed).toBeGreaterThanOrEqual(2500)
      expect(elapsed).toBeLessThan(8000)
      expect(made).toEqual(calls)
      expect(logLines).toEqual([outcomeLine('failed', 'timeout')])
    },
    10_000
  )
})
