import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { createHash } from 'node:crypto'
import request from 'supertest'
import { config } from '../src/config.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { getTeamAgents, getUserAgents, listTeams } from '../src/services/directory/index.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { channelSaveCluster } from './helpers/channelSaveCluster.js'

// A person confirms a code while an operator saves the same channel. The two
// confirm routes run with the real session, target and access services over an
// in-memory apiserver; only the database, the directory and the rate limiter
// are doubles. A hook stores the operator's save after the route checked the
// channel and before the confirmation reads it again to write it, or between
// two attempts of that write.

type Spec = Record<string, unknown>
type Medium = 'slack' | 'teams' | 'telegram'
type Query = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>

const doubles = vi.hoisted(() => ({
  query: null as unknown,
  warnings: [] as unknown[][],
}))

vi.mock('../src/db.js', () => {
  const query: Query = (sql, params) => (doubles.query as Query)(sql, params)
  return {
    pool: { query },
    withTransaction: (work: (db: { query: Query }) => Promise<unknown>) => work({ query }),
  }
})

vi.mock('../src/services/directory/index.js', () => ({
  getTeamAgents: vi.fn(),
  getUserAgents: vi.fn(),
  listTeams: vi.fn(),
}))

vi.mock('../src/services/rateLimiterService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/rateLimiterService.js')>()),
  checkAndIncrement: async (_key: string, max: number) => ({
    allowed: true,
    count: 1,
    remaining: max - 1,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    backendAvailable: true,
  }),
}))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const rootLogger = new Proxy(actual.rootLogger, {
    get(target, prop, receiver) {
      if (prop !== 'child') return Reflect.get(target, prop, receiver)
      return (bindings: Record<string, unknown>, options?: object) => {
        const child = target.child(bindings, options)
        child.warn = (...args: unknown[]) => void doubles.warnings.push(args)
        return child
      }
    },
  })
  return { ...actual, rootLogger }
})

const CHANNEL = 'cc-a'
const NAMESPACE = config.communicationChannelsNamespace
const REF = `${NAMESPACE}/${CHANNEL}`
const PERSON = 'user-a'
const TEAM = 'team-a'
const AGENT = 'agent-a'
const OTHER_AGENT = 'agent-b'
const WORKSPACE = 'T123'
const TENANT = '11111111-1111-4111-8111-111111111111'
const TEAMS_APP = '22222222-2222-4222-8222-222222222222'
const DIRECTORY_USER = '33333333-3333-4333-8333-333333333333'

const COMMON = {
  hostRef: AGENT,
  credentialsSecretRef: { name: 'cc-a-credentials' },
  access: { mode: 'members', users: [PERSON], teams: [] },
}
const SLACK_ON = { slackSettings: { botHandle: 'fixture-bot', replyOnlyWhenMentioned: true } }
const TEAMS_ON = {
  teamsSettings: { appName: 'Fixture app', appId: TEAMS_APP, tenantId: TENANT },
}
const TELEGRAM_ON = { telegramSettings: { botHandle: '@fixture_bot' } }

type Session = {
  id: string
  codeHash: string
  scope: string | null
  target: string
  consumed: boolean
  expired: boolean
}

/** The rows the two confirmations read and write. Any other statement throws. */
function linkDatabase() {
  const sessions: Session[] = []
  const identities: Array<{ account: unknown; userId: unknown }> = []
  const accounts: Array<Record<string, unknown>> = []
  const exclusions: Array<{ id: string; kind: string; providerScopeId: string | null }> = []

  const answer = (rows: unknown[]) => ({ rows, rowCount: rows.length })
  const telegramRow = (session: Session | undefined) =>
    answer(
      session
        ? [
            {
              id: session.id,
              userId: PERSON,
              userEmail: 'person@example.test',
              targetId: session.target,
              isExpired: session.expired,
              consumedAt: session.consumed ? 'earlier' : null,
            },
          ]
        : []
    )
  const query: Query = async (sql, params = []) => {
    if (/FROM external_channel_exclusions\s+WHERE user_id = \$1/.test(sql)) {
      return answer([...exclusions])
    }
    if (sql.includes('JOIN external_channel_exclusions')) return answer([{ excluded: false }])
    if (sql.includes('WITH key_identities')) {
      return answer([{ hasActive: false, lastHolderExcluded: false, hasBlockingEnd: false }])
    }
    if (sql.includes('pg_advisory_xact_lock')) return answer([])
    if (sql.includes("lifecycle_state = 'active' FOR SHARE")) return answer([{}])
    if (sql.includes('SET consumed_at = NOW()')) {
      sessions.find(session => session.id === params[0])!.consumed = true
      return answer([{}])
    }
    if (sql.includes('FROM workflow_approval_medium_challenges c')) {
      return telegramRow(
        sessions.find(session => session.id === params[0] || session.codeHash === params[1])
      )
    }
    if (sql.includes('AND code_hash = $3')) {
      const session = sessions.find(candidate => candidate.codeHash === params[2])
      return answer(session ? [{ id: session.id, userId: PERSON }] : [])
    }
    if (sql.includes('FROM workflow_approval_medium_challenges')) {
      const session = sessions.find(candidate => candidate.id === params[0])!
      return answer([
        {
          id: session.id,
          userId: PERSON,
          providerWorkspaceId: session.scope,
          communicationChannelRef: session.target,
          isExpired: session.expired,
          consumedAt: session.consumed ? 'earlier' : null,
        },
      ])
    }
    if (sql.includes('INSERT INTO external_channel_identities')) {
      identities.push({ account: params[3], userId: params[0] })
      return answer([{}])
    }
    if (sql.includes('UPDATE external_channel_identities')) return answer([])
    if (sql.includes('FROM external_channel_identities')) {
      return answer(
        identities
          .filter(identity => identity.account === params[2])
          .map(({ userId }) => ({ id: 'identity', userId, disabledAt: null }))
      )
    }
    if (sql.includes('DELETE FROM external_channel_unmatched_senders')) return answer([])
    if (sql.includes('INSERT INTO workflow_approval_medium_accounts')) {
      const telegram = sql.includes("'telegram'")
      accounts.push({
        id: `account-${accounts.length + 1}`,
        userId: params[0],
        providerUserId: telegram ? params[1] : params[2],
        providerWorkspaceId: telegram ? null : params[4],
        providerChannelId: telegram ? params[2] : params[5],
      })
      return answer([accounts.at(-1)])
    }
    // Every conversation here is linked once, so no row is found to refresh.
    if (/(FROM|UPDATE) workflow_approval_medium_accounts/.test(sql)) return answer([])
    throw new Error(`unexpected statement: ${sql}`)
  }

  return {
    query,
    sessions,
    accounts,
    exclusions,
    /** A pending code of the person for the channel. */
    addCode(medium: Medium, code: string, scope: string | null): Session {
      const prefix = medium === 'telegram' ? 'provider-event-sha256' : 'reader-link-sha256'
      const telegramTarget = Buffer.from(
        JSON.stringify({ namespace: NAMESPACE, name: CHANNEL }),
        'utf8'
      ).toString('base64url')
      const session = {
        id: `session-${sessions.length + 1}`,
        codeHash: `${prefix}:${createHash('sha256').update(code).digest('hex')}`,
        scope,
        target: medium === 'telegram' ? `telegram:${telegramTarget}` : REF,
        consumed: false,
        expired: false,
      }
      sessions.push(session)
      return session
    },
  }
}

function setup(initialSpec: Spec) {
  const cluster = channelSaveCluster()
  cluster.addChannel(CHANNEL, initialSpec)
  const database = linkDatabase()
  doubles.query = database.query

  // What the person holds now, and the failure of the next access load.
  const access = {
    agents: [AGENT, OTHER_AGENT] as string[],
    teams: {} as Record<string, string[]>,
    failure: null as Error | null,
  }
  vi.mocked(getUserAgents).mockImplementation(async userId => {
    if (access.failure) throw access.failure
    return { userId, agentNames: [...access.agents] }
  })
  vi.mocked(listTeams).mockImplementation(
    async () =>
      ({
        currentTeamId: '',
        items: Object.keys(access.teams).map(id => ({ id, name: id })),
      }) as never
  )
  vi.mocked(getTeamAgents).mockImplementation(async teamId => ({
    teamId,
    agentNames: [...(access.teams[teamId] ?? [])],
  }))

  const app = express()
  app.use(express.json())
  app.use(
    createUserApprovalRequestsRoutes(
      cluster.gateway,
      new DirectRunAttributionBindingService(async work => work({ query: database.query } as never))
    )
  )
  app.use(clerumErrorHandler)

  const post = (path: string, body: object) =>
    request(app)
      .post(path)
      .set(
        'Authorization',
        `Bearer ${
          issueMcpHostControlJwt('sandbox-recipes', 'confirm-fixture', [AGENT, OTHER_AGENT], {
            scopes: ['workflow:approval:resolve'],
          }).token
        }`
      )
      .send(body)

  return {
    cluster,
    database,
    access,
    accessLoads: () => vi.mocked(getUserAgents).mock.calls.length,
    writes: () => cluster.calls.filter(call => call === `replace ${CHANNEL}`).length,
    reads: () => cluster.calls.filter(call => call === `get ${CHANNEL}`).length,
    async confirm(medium: Medium, code = '123456', scope?: string) {
      const response =
        medium === 'telegram'
          ? await post('/workflow-approval-mediums/telegram/challenges/confirm-provider-event', {
              code,
              providerUserId: '777',
              providerChannelId: '777',
              providerChannelType: 'private',
              providerTarget: {
                hostRef: AGENT,
                communicationChannelNamespace: NAMESPACE,
                communicationChannelName: CHANNEL,
              },
            })
          : await post('/workflow-approval-mediums/link-sessions/confirm', {
              nonce: code,
              medium,
              providerUserId: medium === 'slack' ? `U${code}` : `29:${code}`,
              providerWorkspaceId: scope ?? (medium === 'slack' ? WORKSPACE : TENANT),
              ...(medium === 'teams' ? { providerDirectoryUserId: DIRECTORY_USER } : {}),
              providerChannelId: `conversation-${code}`,
              providerChannelType: 'im',
              providerChannelTitle: 'Fixture conversation',
              communicationChannelRef: REF,
            })
      return { status: response.status, body: response.body as Spec }
    },
  }
}

type Setup = ReturnType<typeof setup>

const MEDIA = {
  slack: {
    on: SLACK_ON,
    scope: WORKSPACE as string | null,
    exclusion: { id: 'exclusion', kind: 'slack_workspace', providerScopeId: WORKSPACE },
    // The reads before the one of the write: the owner of the channel, then the check.
    readsBeforeWrite: 2,
    // The spec after the confirmation wrote on `spec`.
    written: (spec: Spec): Spec => ({
      ...spec,
      slackSettings: { ...(spec.slackSettings as Spec), workspaceId: WORKSPACE },
    }),
  },
  teams: {
    on: TEAMS_ON,
    scope: TENANT as string | null,
    exclusion: { id: 'exclusion', kind: 'teams_tenant', providerScopeId: TENANT },
    readsBeforeWrite: 2,
    written: (spec: Spec): Spec => ({
      ...spec,
      teams: [
        expect.objectContaining({
          channelId: 'conversation-123456',
          tenantId: TENANT,
          title: 'Fixture conversation',
          confirmedByUserId: PERSON,
        }),
      ],
    }),
  },
  telegram: {
    on: TELEGRAM_ON,
    scope: null as string | null,
    exclusion: { id: 'exclusion', kind: 'telegram', providerScopeId: null },
    // One read gives both the owner and the check.
    readsBeforeWrite: 1,
    written: (spec: Spec): Spec => ({
      ...spec,
      telegram: [expect.objectContaining({ channelId: '777', confirmedByUserId: PERSON })],
    }),
  },
}

const REASON = {
  off: 'target_not_ready',
  agent: 'agent_changed',
  access: 'access_refused',
}

function expectOneWarning(medium: Medium, reason: string): void {
  // The whole object, so it names no person, sender or conversation.
  expect(doubles.warnings).toEqual([
    [
      {
        event: 'external_channel_code_confirm_not_stored',
        communicationChannelRef: REF,
        medium,
        reason,
      },
      expect.any(String),
    ],
  ])
}

/** A Slack or Teams person is linked before the write; a Telegram one after it. */
function expectRefusalAnswer(
  medium: Medium,
  { database }: Setup,
  answer: { status: number; body: Spec }
): void {
  if (medium === 'telegram') {
    expect(answer).toEqual({ status: 409, body: { error: 'telegram_target_not_ready' } })
    expect(database.accounts).toEqual([])
    expect(database.sessions[0]!.consumed).toBe(false)
    return
  }
  expect(answer).toEqual({
    status: 200,
    body: { ok: true, account: expect.objectContaining({ userId: PERSON }) },
  })
  expect(database.accounts).toHaveLength(1)
  expect(database.sessions[0]!.consumed).toBe(true)
}

beforeEach(() => {
  vi.clearAllMocks()
  doubles.warnings.length = 0
})

describe.each(['slack', 'teams', 'telegram'] as const)('a %s code against a save', medium => {
  const { on, scope, exclusion, readsBeforeWrite, written } = MEDIA[medium]
  const ready: Spec = { ...COMMON, ...on }
  const off: Spec = COMMON
  const throughTeam: Spec = { ...ready, access: { mode: 'members', users: [], teams: [TEAM] } }

  it('writes the channel when nobody saves it', async () => {
    const test = setup(ready)
    test.database.addCode(medium, '123456', scope)

    const answer = await test.confirm(medium)

    expect(answer).toMatchObject({ status: 200, body: { ok: true } })
    expect(test.database.accounts).toHaveLength(1)
    expect(test.database.sessions[0]!.consumed).toBe(true)
    expect(test.cluster.spec(CHANNEL)).toEqual(written(ready))
    expect(test.reads()).toBe(readsBeforeWrite + 1)
    expect(test.writes()).toBe(1)
    // One load for the check and one for the write.
    expect(test.accessLoads()).toBe(2)
    expect(doubles.warnings).toEqual([])
  })

  it('writes on the saved channel when the save keeps the provider, the agent and the person', async () => {
    const test = setup(ready)
    test.database.addCode(medium, '123456', scope)
    const saved = {
      ...ready,
      access: { mode: 'members', users: ['user-b', PERSON], teams: [TEAM] },
    }
    test.cluster.on('get', 'before', () => test.cluster.setSpec(CHANNEL, saved), {
      skip: readsBeforeWrite,
    })

    const answer = await test.confirm(medium)

    expect(test.cluster.pendingHooks()).toEqual([])
    expect(answer).toMatchObject({ status: 200, body: { ok: true } })
    expect(test.cluster.spec(CHANNEL)).toEqual(written(saved))
    expect(doubles.warnings).toEqual([])
  })

  const cases: Array<{
    name: string
    spec?: Spec
    team?: boolean
    saved?: Spec
    change?: (test: Setup) => void
    undo?: (test: Setup) => void
    reason: string
  }> = [
    { name: 'the save turned the provider off', saved: off, reason: REASON.off },
    {
      name: 'the save gave the channel to another agent',
      saved: { ...ready, hostRef: OTHER_AGENT },
      reason: REASON.agent,
    },
    {
      name: 'the save took the person out of the list',
      saved: { ...ready, access: { mode: 'members', users: ['user-b'], teams: [] } },
      reason: REASON.access,
    },
    {
      name: 'the person lost the agent',
      change: test => void (test.access.agents = []),
      undo: test => void (test.access.agents = [AGENT]),
      reason: REASON.access,
    },
    {
      name: 'the person left the team that had access',
      spec: throughTeam,
      team: true,
      change: test => void (test.access.teams = {}),
      undo: test => void (test.access.teams = { [TEAM]: [AGENT] }),
      reason: REASON.access,
    },
    {
      name: 'the person was excluded from the provider',
      change: test => void test.database.exclusions.push(exclusion),
      undo: test => void (test.database.exclusions.length = 0),
      reason: REASON.access,
    },
  ]

  it.each(cases.map(({ name, ...change }) => [name, change] as const))(
    'writes nothing when %s before the write',
    async (_name, { spec = ready, team, saved, change, undo, reason }) => {
      const test = setup(spec)
      if (team) test.access.teams = { [TEAM]: [AGENT] }
      test.database.addCode(medium, '123456', scope)
      let versionAfterSave: string | undefined
      test.cluster.on(
        'get',
        'before',
        () => {
          if (saved) test.cluster.setSpec(CHANNEL, saved)
          change?.(test)
          versionAfterSave = test.cluster.version(CHANNEL)
        },
        { skip: readsBeforeWrite }
      )

      const answer = await test.confirm(medium)

      // Witness: the check passed, and the write read the channel after the save.
      expect(test.cluster.pendingHooks()).toEqual([])
      expect(test.reads()).toBe(readsBeforeWrite + 1)
      expect(test.writes()).toBe(0)
      expect(test.cluster.spec(CHANNEL)).toEqual(saved ?? spec)
      expect(test.cluster.version(CHANNEL)).toBe(versionAfterSave)
      expectRefusalAnswer(medium, test, answer)
      expectOneWarning(medium, reason)

      // Witness: once the change is undone the confirmation writes. Telegram
      // accepts the same code, which was not used; the others need a new one.
      if (saved) test.cluster.setSpec(CHANNEL, spec)
      undo?.(test)
      const code = medium === 'telegram' ? '123456' : '654321'
      if (medium !== 'telegram') test.database.addCode(medium, code, scope)
      expect(await test.confirm(medium, code)).toMatchObject({ status: 200, body: { ok: true } })
      expect(test.writes()).toBe(1)
      expect(test.database.sessions.at(-1)!.consumed).toBe(true)
    }
  )

  it('checks again after a version conflict, and writes nothing when the save turned the provider off', async () => {
    const test = setup(ready)
    test.database.addCode(medium, '123456', scope)
    let versionAfterSave: string | undefined
    test.cluster.on('replace', 'before', () => {
      test.cluster.setSpec(CHANNEL, off)
      versionAfterSave = test.cluster.version(CHANNEL)
    })

    const answer = await test.confirm(medium)

    // Witness: the first attempt passed the check and its write was refused.
    expect(test.writes()).toBe(1)
    expect(test.reads()).toBe(readsBeforeWrite + 2)
    expect(test.cluster.spec(CHANNEL)).toEqual(off)
    expect(test.cluster.version(CHANNEL)).toBe(versionAfterSave)
    expectRefusalAnswer(medium, test, answer)
    expectOneWarning(medium, REASON.off)
  })

  it('checks again after a version conflict, and writes when the save changed nothing it needs', async () => {
    const test = setup(ready)
    test.database.addCode(medium, '123456', scope)
    const saved = { ...ready, access: { mode: 'workspace', users: [], teams: [] } }
    test.cluster.on('replace', 'before', () => test.cluster.setSpec(CHANNEL, saved))

    const answer = await test.confirm(medium)

    expect(answer).toMatchObject({ status: 200, body: { ok: true } })
    expect(test.writes()).toBe(2)
    expect(test.cluster.spec(CHANNEL)).toEqual(written(saved))
    // One load for the check and one for each attempt of the write.
    expect(test.accessLoads()).toBe(3)
    expect(doubles.warnings).toEqual([])
  })

  it('fails as a failed read of the channel does when the access of the person cannot be read', async () => {
    const test = setup(ready)
    test.database.addCode(medium, '123456', scope)
    const version = test.cluster.version(CHANNEL)
    test.cluster.on(
      'get',
      'before',
      () => void (test.access.failure = new Error('directory unavailable fixture')),
      { skip: readsBeforeWrite }
    )

    const answer = await test.confirm(medium)

    expect(test.cluster.pendingHooks()).toEqual([])
    expect(test.accessLoads()).toBe(2)
    expect(test.writes()).toBe(0)
    expect(test.cluster.version(CHANNEL)).toBe(version)
    expect(doubles.warnings).toEqual([])
    if (medium === 'telegram') {
      expect(answer).toEqual({ status: 409, body: { error: 'telegram_target_not_ready' } })
      expect(test.database.accounts).toEqual([])
      expect(test.database.sessions[0]!.consumed).toBe(false)
    } else {
      expect(answer.status).toBe(500)
      expect(test.database.accounts).toHaveLength(1)
      expect(test.database.sessions[0]!.consumed).toBe(true)
    }
  })
})

describe('the workspace of a Slack channel against a save', () => {
  const ready: Spec = { ...COMMON, ...SLACK_ON }
  const withWorkspace = (workspaceId: string): Spec => ({
    ...ready,
    slackSettings: { ...SLACK_ON.slackSettings, workspaceId },
  })

  it.each([
    [
      'does not come back when the save removed all the Slack settings',
      withWorkspace(WORKSPACE),
      COMMON as Spec,
    ],
    [
      'is not written on a channel that the save left with reply settings only',
      ready,
      {
        ...COMMON,
        slackSettings: { replyOnlyWhenMentioned: true, replyInThreads: false },
      } as Spec,
    ],
  ])('%s', async (_name, spec, saved) => {
    const test = setup(spec)
    test.database.addCode('slack', '123456', WORKSPACE)
    let versionAfterSave: string | undefined
    test.cluster.on(
      'get',
      'before',
      () => {
        test.cluster.setSpec(CHANNEL, saved)
        versionAfterSave = test.cluster.version(CHANNEL)
      },
      { skip: 2 }
    )

    const answer = await test.confirm('slack')

    expect(test.cluster.pendingHooks()).toEqual([])
    expect(test.reads()).toBe(3)
    expect(test.writes()).toBe(0)
    expect(test.cluster.spec(CHANNEL)).toEqual(saved)
    expect(test.cluster.version(CHANNEL)).toBe(versionAfterSave)
    expectRefusalAnswer('slack', test, answer)
    expectOneWarning('slack', REASON.off)
  })

  it('is the one of the first of two confirmations from two workspaces', async () => {
    const test = setup(ready)
    test.database.addCode('slack', '123456', WORKSPACE)
    test.database.addCode('slack', '654321', 'T999')
    let first: { status: number; body: Spec } | undefined
    test.cluster.on(
      'get',
      'before',
      async () => {
        first = await test.confirm('slack', '654321', 'T999')
      },
      { skip: 2 }
    )

    const second = await test.confirm('slack')

    expect(first).toMatchObject({ status: 200, body: { ok: true } })
    expect(second).toMatchObject({ status: 200, body: { ok: true } })
    expect(test.database.accounts.map(account => account.providerWorkspaceId).sort()).toEqual([
      WORKSPACE,
      'T999',
    ])
    expect(test.writes()).toBe(1)
    expect(test.cluster.spec(CHANNEL)).toEqual(withWorkspace('T999'))
    expect(doubles.warnings).toEqual([])
  })

  it('is stored by the next confirmation when the save that stored it is undone', async () => {
    const test = setup(ready)
    test.database.addCode('slack', '123456', WORKSPACE)
    test.cluster.on(
      'get',
      'before',
      () => test.cluster.setSpec(CHANNEL, withWorkspace(WORKSPACE)),
      { skip: 2 }
    )

    expect(await test.confirm('slack')).toMatchObject({ status: 200, body: { ok: true } })

    // The write read the saved workspace: nothing to write, and no access load.
    expect(test.cluster.pendingHooks()).toEqual([])
    expect(test.reads()).toBe(3)
    expect(test.writes()).toBe(0)
    expect(test.accessLoads()).toBe(1)
    expect(doubles.warnings).toEqual([])
    test.cluster.setSpec(CHANNEL, ready)
    expect(test.database.accounts).toHaveLength(1)

    test.database.addCode('slack', '654321', WORKSPACE)
    expect(await test.confirm('slack', '654321')).toMatchObject({ status: 200, body: { ok: true } })
    expect(test.writes()).toBe(1)
    expect(test.cluster.spec(CHANNEL)).toEqual(withWorkspace(WORKSPACE))
  })
})

describe('the rollback of a Telegram confirmation against a save', () => {
  it('writes nothing when the save already removed the conversation', async () => {
    const ready: Spec = { ...COMMON, ...TELEGRAM_ON }
    const test = setup(ready)
    const session = test.database.addCode('telegram', '123456', null)
    let storedByTheConfirmation: Spec | undefined
    let versionAfterSave: string | undefined
    test.cluster.on('replace', 'after', () => {
      storedByTheConfirmation = test.cluster.spec(CHANNEL)
      test.cluster.setSpec(CHANNEL, COMMON)
      versionAfterSave = test.cluster.version(CHANNEL)
      session.expired = true
    })

    const answer = await test.confirm('telegram')

    // Witness: the conversation was stored, and the rollback read the channel.
    expect(storedByTheConfirmation).toEqual(MEDIA.telegram.written(ready))
    expect(test.reads()).toBe(3)
    expect(answer).toEqual({ status: 409, body: { error: 'challenge_expired' } })
    expect(test.writes()).toBe(1)
    expect(test.cluster.spec(CHANNEL)).toEqual(COMMON)
    expect(test.cluster.version(CHANNEL)).toBe(versionAfterSave)
    expect(test.database.accounts).toEqual([])
    expect(session.consumed).toBe(false)
  })
})
