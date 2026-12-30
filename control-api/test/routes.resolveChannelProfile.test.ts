import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { buildExternalChannelProfile } from '../src/services/externalChannelProfile.js'
import type { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'

// `includeChannelProfile` of POST /workflow-approval-mediums/resolve. The route,
// the sender resolver, the channel access checks and the profile are real, over
// an in-memory store that answers the statements of this path and throws on any
// other. The providers and the cluster gateway are the doubles.

const slackAuthTest = vi.hoisted(() => vi.fn())
const slackUsersInfoEmail = vi.hoisted(() => vi.fn())
const lookupTeamsMemberEmail = vi.hoisted(() => vi.fn())
const dbQuery = vi.hoisted(() => vi.fn())
const profileLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const rootLogger = new Proxy(actual.rootLogger, {
    get(target, prop, receiver) {
      if (prop !== 'child') return Reflect.get(target, prop, receiver)
      return (bindings: Record<string, unknown>, options?: object) =>
        bindings?.module === 'external-channel-profile'
          ? profileLog
          : target.child(bindings, options)
    },
  })
  return { ...actual, rootLogger }
})

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: { query: dbQuery },
  corePool: { query: dbQuery },
  rateLimitPool: { query: dbQuery },
  withTransaction: async (work: (db: { query: typeof dbQuery }) => Promise<unknown>) =>
    work({ query: dbQuery }),
}))

vi.mock('../src/services/slackAuthTest.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/slackAuthTest.js')>()),
  slackAuthTest,
  createSlackAuthTestCache: () => slackAuthTest,
  slackUsersInfoEmail,
}))

vi.mock('../src/services/teamsMemberLookup.js', () => ({ lookupTeamsMemberEmail }))

const MEMBER = '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01'
const MEMBER_EMAIL = 'member@example.test'
const HOST = 'agent-fixture'
const OTHER_HOST = 'agent-other'
const NS = 'channels'
const WORKSPACE = 'T0FIXTURE1'
const TENANT = '11111111-1111-4111-8111-111111111111'
const OBJECT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const TELEGRAM_CHAT = 'tg-chat-fixture'
const WITHOUT_PROFILE = JSON.stringify({ userId: MEMBER })

type Medium = 'slack' | 'teams' | 'telegram'
/** How the sender is known: which exit of the resolver answers. */
type Known = 'account row' | 'linked identity' | 'email'
type NameRow = { displayName: string | null; name: string | null }

let known: Known
/** The active exclusions of the member, as rows of the table. */
let exclusions: Array<{ id: string; kind: string; providerScopeId: string | null }>
let channelSpec: Record<string, unknown>
let channelAnnotations: Record<string, string>
let readName: () => Promise<NameRow[]>
let nameQueries: unknown[][]
let clusterReads: string[]
let clusterFailure: Error | null

const gateway = {
  async getResource(plural: string, name: string, namespace: string) {
    clusterReads.push(`${plural} ${namespace}/${name}`)
    if (clusterFailure) throw clusterFailure
    return {
      metadata: { name, namespace, annotations: channelAnnotations },
      spec: {
        hostRef: HOST,
        credentialsSecretRef: { name: `cc-${name}-credentials` },
        ...channelSpec,
      },
    }
  },
  async getSecret(name: string) {
    clusterReads.push(`secret ${String(name)}`)
    return {
      data: { 'slack-bot-token': Buffer.from('xoxb-fixture-token').toString('base64') },
    }
  },
  async listResource(plural: string) {
    clusterReads.push(`list ${plural}`)
    return []
  },
} as unknown as K8sGateway

function answer(sql: string, params: unknown[]): unknown[] {
  if (sql.includes('rate_limit_buckets')) return [{ count: 1 }]
  if (/^\s*(INSERT INTO|UPDATE) workflow_approval_medium_accounts/.test(sql)) return []
  if (sql.includes('FROM workflow_approval_medium_accounts')) {
    // The check of the row a first email match has just written.
    if (/^\s*SELECT 1\s/.test(sql)) return [{}]
    if (known !== 'account row') return []
    return [
      {
        id: 'account-fixture',
        userId: MEMBER,
        medium: params[0],
        communicationChannelRef: `${NS}/${String(params[0])}-fixture`,
      },
    ]
  }
  if (sql.includes('"lastHolderExcluded"')) {
    return [{ hasActive: false, lastHolderExcluded: false, hasBlockingEnd: false }]
  }
  if (sql.includes('FROM external_channel_exclusions')) {
    return params[0] === MEMBER ? exclusions : []
  }
  if (sql.includes('INSERT INTO external_channel_identities')) {
    known = 'linked identity'
    return []
  }
  if (sql.includes('FROM external_channel_identities')) {
    // The check, after an email link, for an identity that ended meanwhile.
    if (sql.includes('id <> ALL')) return []
    return known === 'linked identity' ? [{ userId: MEMBER }] : []
  }
  if (sql.includes('external_channel_unmatched_senders')) return []
  if (sql.includes('external_channel_lookup_pauses')) return []
  if (sql.includes('AS "userIds"')) {
    return [
      {
        lookedUpAt: '2026-01-01 00:00:00+00',
        userIds: params[0] === MEMBER_EMAIL ? [MEMBER] : [],
      },
    ]
  }
  if (sql.includes('FROM user_agents')) return [{ agent_name: HOST }]
  if (sql.includes('FROM team_members')) return []
  if (/^\s*SELECT pg_advisory_xact_lock/.test(sql)) return []
  if (/^\s*SELECT 1 FROM users/.test(sql)) return [{}]
  throw new Error(`unexpected statement: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`)
}

const app = express()
app.use(express.json())
app.use(createUserApprovalRequestsRoutes(gateway, {} as DirectRunAttributionBindingService))
app.use(clerumErrorHandler)

function resolveBody(medium: Medium, extra: Record<string, unknown> = {}) {
  const person = {
    slack: {
      providerUserId: 'U0SENDER1',
      providerWorkspaceId: WORKSPACE,
      providerChannelId: 'D0CONV1',
      providerChannelType: 'im',
    },
    teams: {
      providerUserId: 'teams-sender-fixture',
      providerWorkspaceId: TENANT,
      providerDirectoryUserId: OBJECT_ID,
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerChannelId: '19:conversation-fixture@thread.tacv2',
      providerChannelType: 'channel',
    },
    telegram: {
      providerUserId: '123456',
      providerChannelId: TELEGRAM_CHAT,
      providerChannelType: 'private',
    },
  }[medium]
  return {
    providerIdentity: {
      medium,
      ...person,
      providerTarget: {
        hostRef: HOST,
        communicationChannelNamespace: NS,
        communicationChannelName: `${medium}-fixture`,
      },
    },
    ...extra,
  }
}

async function send(body: object, hostRefs = [HOST]) {
  const token = issueMcpHostControlJwt('sandbox-recipes', 'resolve-profile-fixture', hostRefs, {
    scopes: ['workflow:approval:resolve'],
  }).token
  const res = await request(app)
    .post('/workflow-approval-mediums/resolve')
    .set('Authorization', `Bearer ${token}`)
    .send(body)
  // The error handler gives every 500 its own correlation id.
  return { status: res.status, text: res.text.replace(/"correlationId":"[^"]+"/, '') }
}

/** The profile of an admitted sender, as the answer carries it. */
async function profileOf(medium: Medium): Promise<unknown> {
  const res = await send(resolveBody(medium, { includeChannelProfile: true }))
  expect(res.status, res.text).toBe(200)
  const body = JSON.parse(res.text) as Record<string, unknown>
  expect(Object.keys(body)).toEqual(['userId', 'channelProfile'])
  expect(body.userId).toBe(MEMBER)
  return body.channelProfile
}

/**
 * The cluster reads of an admitted sender: the access check reads the channel
 * once. A first email match also checks the channel's Host, and the Slack lookup
 * reads the channel and its secret; the Teams lookup is a double here.
 */
function clusterReadsOf(medium: Medium, how: Known): string[] {
  const channel = `communicationchannels ${NS}/${medium}-fixture`
  if (how !== 'email') return [channel]
  if (medium === 'teams') return [channel, channel]
  return [channel, channel, `secret cc-slack-fixture-credentials`, channel]
}

function admitEveryone(): void {
  known = 'account row'
  exclusions = []
  channelSpec = {
    access: { mode: 'workspace' },
    slackSettings: { workspaceId: WORKSPACE, botHandle: 'scout' },
    teamsSettings: {
      appName: 'Scout for Teams',
      appId: '22222222-2222-4222-8222-222222222222',
      tenantId: TENANT,
    },
  }
  channelAnnotations = {}
  clusterFailure = null
  slackAuthTest.mockResolvedValue({
    ok: true,
    userId: 'U0BOT',
    teamId: WORKSPACE,
    scopes: ['users:read.email'],
  })
  slackUsersInfoEmail.mockResolvedValue({
    ok: true,
    email: MEMBER_EMAIL,
    teamId: WORKSPACE,
    isGuest: false,
    isBot: false,
    isDeactivated: false,
  })
  lookupTeamsMemberEmail.mockResolvedValue({ kind: 'email', email: MEMBER_EMAIL })
}

beforeEach(() => {
  vi.clearAllMocks()
  admitEveryone()
  nameQueries = []
  clusterReads = []
  readName = async () => [{ displayName: 'Ana Fixture', name: 'ana' }]
  dbQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('LEFT JOIN profiles')) {
      nameQueries.push(params)
      const rows = await readName()
      return { rows, rowCount: rows.length }
    }
    const rows = answer(sql, params)
    return { rows, rowCount: rows.length }
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('resolve without the channel profile', () => {
  it.each([
    ['no option', {}],
    ['false', { includeChannelProfile: false }],
    ['null', { includeChannelProfile: null }],
    ['the text true', { includeChannelProfile: 'true' }],
    ['one', { includeChannelProfile: 1 }],
    ['an object', { includeChannelProfile: { audience: true } }],
    ['a list', { includeChannelProfile: [true] }],
  ])('answers only the user id and reads no name for %s', async (_label, option) => {
    await expect(send(resolveBody('slack', option))).resolves.toEqual({
      status: 200,
      text: WITHOUT_PROFILE,
    })
    expect(nameQueries).toEqual([])

    // Witness: the same request with the option reads the name.
    await profileOf('slack')
    expect(nameQueries).toEqual([[MEMBER]])
  })

  it('ignores the option for Telegram', async () => {
    channelSpec = {
      access: { mode: 'workspace' },
      telegram: [{ channelId: TELEGRAM_CHAT, chatType: 'private' }],
    }
    const plain = await send(resolveBody('telegram'))
    const withOption = await send(resolveBody('telegram', { includeChannelProfile: true }))

    expect(plain).toEqual({ status: 200, text: WITHOUT_PROFILE })
    expect(withOption).toEqual(plain)
    expect(nameQueries).toEqual([])

    // Witness: the option works for a medium with an adapter.
    admitEveryone()
    await profileOf('slack')
    expect(nameQueries).toEqual([[MEMBER]])
  })
})

describe('resolve with the channel profile', () => {
  it.each<[Medium, Known, string]>([
    ['slack', 'account row', 'scout'],
    ['slack', 'linked identity', 'scout'],
    ['slack', 'email', 'scout'],
    ['teams', 'account row', 'Scout for Teams'],
    ['teams', 'linked identity', 'Scout for Teams'],
    ['teams', 'email', 'Scout for Teams'],
  ])(
    'describes the %s channel a sender known by %s writes in, with no more cluster reads',
    async (medium, how, appName) => {
      known = how
      await expect(send(resolveBody(medium))).resolves.toEqual({
        status: 200,
        text: WITHOUT_PROFILE,
      })
      const readsWithoutOption = clusterReads
      expect(nameQueries).toEqual([])
      expect(readsWithoutOption).toEqual(clusterReadsOf(medium, how))
      clusterReads = []
      known = how

      await expect(profileOf(medium)).resolves.toEqual({
        personName: 'Ana Fixture',
        appName,
        audience: 'organization',
      })

      expect(nameQueries).toEqual([[MEMBER]])
      expect(clusterReads).toEqual(readsWithoutOption)
    }
  )

  it.each<[string, NameRow[], string | undefined]>([
    ['the profile name', [{ displayName: ' Ana\n Fixture ', name: 'ana' }], 'Ana Fixture'],
    ['the user name for a blank profile name', [{ displayName: ' \u200b ', name: 'ana' }], 'ana'],
    ['the user name for a missing profile', [{ displayName: null, name: 'ana' }], 'ana'],
    [
      'the user name when the profile name holds an email address',
      [{ displayName: 'ana@example.test', name: 'ana' }],
      'ana',
    ],
    ['no name when both are blank', [{ displayName: '', name: ' ' }], undefined],
    [
      'no name when both hold an email address, one across the length limit',
      [{ displayName: `${'a'.repeat(75)}@example.test`, name: 'Ana ana@example.test' }],
      undefined,
    ],
    ['no name when the person has no row', [], undefined],
  ])('gives %s', async (_label, rows, personName) => {
    readName = async () => rows

    await expect(profileOf('slack')).resolves.toEqual({
      ...(personName === undefined ? {} : { personName }),
      appName: 'scout',
      audience: 'organization',
    })

    expect(nameQueries).toHaveLength(1)
    expect(profileLog.warn).not.toHaveBeenCalled()
    expect(profileLog.info.mock.calls.map(([fields]) => fields)).toEqual(
      personName === undefined ? [{ userId: MEMBER, reason: 'empty' }] : []
    )
  })

  it.each<[string, Medium, Record<string, unknown>, Record<string, string>, string | undefined]>([
    ['the bot handle without its @', 'slack', { botHandle: '@scout' }, {}, 'scout'],
    [
      'the older annotation without a bot handle',
      'slack',
      {},
      { 'clerum.io/slack-bot-label': '@Old Scout' },
      'Old Scout',
    ],
    ['no app name without a bot handle', 'slack', {}, {}, undefined],
    ['no app name for an email address', 'slack', { botHandle: 'bot@example.test' }, {}, undefined],
    [
      'the Teams app name in its shown form',
      'teams',
      { appName: 'Scout\u202e App' },
      {},
      'Scout App',
    ],
    [
      'the older annotation without a Teams app name',
      'teams',
      {},
      { 'clerum.io/teams-app-name': 'Old Scout App' },
      'Old Scout App',
    ],
  ])('gives %s', async (_label, medium, settings, annotations, appName) => {
    channelSpec =
      medium === 'slack'
        ? { ...channelSpec, slackSettings: { workspaceId: WORKSPACE, ...settings } }
        : {
            ...channelSpec,
            teamsSettings: {
              appId: '22222222-2222-4222-8222-222222222222',
              tenantId: TENANT,
              ...settings,
            },
          }
    channelAnnotations = annotations

    await expect(profileOf(medium)).resolves.toEqual({
      personName: 'Ana Fixture',
      ...(appName === undefined ? {} : { appName }),
      audience: 'organization',
    })
  })

  it.each([
    ['organization', 'everyone who has the agent', { mode: 'workspace' }],
    [
      'organization',
      'everyone, with a list left behind',
      { mode: 'workspace', users: ['someone'] },
    ],
    ['selected', 'chosen people', { mode: 'members', users: [MEMBER] }],
    ['selected', 'a channel without a mode', { users: [MEMBER] }],
    ['selected', 'a mode this version does not know', { mode: 'future', users: [MEMBER] }],
  ])('names the audience %s for %s', async (audience, _label, access) => {
    channelSpec = { ...channelSpec, access }

    await expect(profileOf('slack')).resolves.toEqual({
      personName: 'Ana Fixture',
      appName: 'scout',
      audience,
    })
  })

  it('names the audience selected for a channel without access settings', async () => {
    await expect(
      buildExternalChannelProfile({ medium: 'slack', channel: { spec: {} }, userId: MEMBER })
    ).resolves.toEqual({ personName: 'Ana Fixture', audience: 'selected' })
  })

  it('answers without the name after one second when the name read is held', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let failLate: (err: Error) => void = () => {}
    let answered = false
    const readStarted = new Promise<void>(started => {
      readName = () =>
        new Promise((_resolve, reject) => {
          failLate = reject
          started()
        })
    })
    const pending = profileOf('slack').finally(() => {
      answered = true
    })
    await readStarted
    expect(nameQueries).toEqual([[MEMBER]])

    await vi.advanceTimersByTimeAsync(999)
    expect(profileLog.warn).not.toHaveBeenCalled()
    expect(answered).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toEqual({ appName: 'scout', audience: 'organization' })
    expect(profileLog.warn.mock.calls.map(([fields]) => fields)).toEqual([
      { userId: MEMBER, reason: 'timeout' },
    ])

    // A read that fails after the answer changes nothing and is not unhandled.
    failLate(new Error('late failure'))
    await new Promise(resolve => setImmediate(resolve))
    expect(profileLog.warn).toHaveBeenCalledTimes(1)
  })

  it('answers without the name when the name read fails, and logs why', async () => {
    readName = async () => {
      throw new Error('connection terminated')
    }

    await expect(profileOf('slack')).resolves.toEqual({
      appName: 'scout',
      audience: 'organization',
    })

    expect(nameQueries).toEqual([[MEMBER]])
    expect(profileLog.warn.mock.calls.map(([fields]) => fields)).toEqual([
      { userId: MEMBER, reason: 'error', err: 'connection terminated' },
    ])
  })
})

describe('refusals of the resolve', () => {
  const trace = {
    traceBinding: {
      runId: '4b7e2f10-9c3d-4e5a-8f61-2a3b4c5d6e7f',
      sessionId: 'session-fixture',
      origin: 'channel_event',
    },
  }

  it.each<[string, number, string, { arrange?: () => void; body?: object; hostRefs?: string[] }]>([
    ['a body without an identity', 400, 'providerIdentity', { body: {} }],
    [
      'a caller that does not own the Host',
      403,
      'communication_channel_access_denied',
      { hostRefs: [OTHER_HOST] },
    ],
    [
      'a person the channel does not admit',
      403,
      'communication_channel_access_denied',
      {
        arrange: () => {
          channelSpec = { ...channelSpec, access: { mode: 'members', users: ['someone'] } }
        },
      },
    ],
    [
      'a person excluded from the workspace',
      403,
      'communication_channel_access_denied',
      {
        arrange: () => {
          exclusions = [
            { id: 'exclusion-fixture', kind: 'slack_workspace', providerScopeId: WORKSPACE },
          ]
        },
      },
    ],
    [
      'a sender no member matches',
      404,
      'medium_account_not_found',
      {
        arrange: () => {
          known = 'email'
          slackUsersInfoEmail.mockResolvedValue({
            ok: true,
            email: 'stranger@example.test',
            teamId: WORKSPACE,
            isGuest: false,
            isBot: false,
            isDeactivated: false,
          })
        },
      },
    ],
    [
      'an app without the email permission',
      403,
      'lookup_permission_missing',
      {
        arrange: () => {
          known = 'email'
          slackAuthTest.mockResolvedValue({
            ok: true,
            userId: 'U0BOT',
            teamId: WORKSPACE,
            scopes: ['users:read'],
          })
        },
      },
    ],
    [
      'a trace of another Host',
      403,
      'trace_binding_host_mismatch',
      { body: { ...resolveBody('slack'), ...trace }, hostRefs: [OTHER_HOST, HOST] },
    ],
    [
      'a channel read that fails',
      500,
      '',
      {
        arrange: () => {
          clusterFailure = new Error('apiserver unavailable')
        },
      },
    ],
  ])('gives %s the same answer with and without the option', async (_label, status, error, c) => {
    c.arrange?.()
    const body = c.body ?? resolveBody('slack')

    const plain = await send(body, c.hostRefs)
    const withOption = await send({ ...body, includeChannelProfile: true }, c.hostRefs)

    expect(plain.status, plain.text).toBe(status)
    expect(plain.text).toContain(error)
    expect(withOption).toEqual(plain)
    expect(nameQueries).toEqual([])

    // Witness: once admitted, the same sender gets a profile.
    admitEveryone()
    await profileOf('slack')
    expect(nameQueries).toEqual([[MEMBER]])
  })
})
