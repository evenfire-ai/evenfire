import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ExternalChannelIdentityKey,
  type ExternalChannelLookupContext,
  externalChannelMediumAdapterFor,
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'
import { admittedSender } from './helpers/admittedSender.js'

const lookupSlackSenderEmail = vi.hoisted(() => vi.fn())
const readSlackCommunicationChannelAccess = vi.hoisted(() => vi.fn())
const removeSlackAssociations = vi.hoisted(() => vi.fn())
const lookupTeamsMemberEmail = vi.hoisted(() => vi.fn())
const readTeamsCommunicationChannelAccess = vi.hoisted(() => vi.fn())
const removeTeamsAssociations = vi.hoisted(() => vi.fn())
const slackAuthTest = vi.hoisted(() => vi.fn())
const slackUsersInfoEmail = vi.hoisted(() => vi.fn())
const dbQuery = vi.hoisted(() => vi.fn())

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: { query: dbQuery },
  withTransaction: async (work: (db: { query: typeof dbQuery }) => Promise<unknown>) =>
    work({ query: dbQuery }),
}))

vi.mock('../src/services/slackAuthTest.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/slackAuthTest.js')>()),
  slackAuthTest,
  // The cache keeps the module's own `slackAuthTest`; without this the lookup calls Slack.
  createSlackAuthTestCache: () => slackAuthTest,
  slackUsersInfoEmail,
}))

vi.mock('../src/services/externalChannelIdentityService.js', () => ({
  lookupSlackSenderEmail,
}))

vi.mock('../src/services/workflowApprovalMediumSlackVerificationService.js', () => ({
  removeSlackAssociations,
  readSlackCommunicationChannelAccess,
}))

vi.mock('../src/services/teamsMemberLookup.js', () => ({
  lookupTeamsMemberEmail,
}))

vi.mock('../src/services/workflowApprovalMediumTeamsVerificationService.js', () => ({
  removeTeamsAssociations,
  readTeamsCommunicationChannelAccess,
}))

function lookupContext(
  overrides: Partial<ExternalChannelLookupContext> = {}
): ExternalChannelLookupContext {
  return {
    gateway: {} as never,
    channelNamespace: 'channels',
    channelName: 'slack-fixture',
    communicationChannelRef: 'channels/slack-fixture',
    hostRef: 'agent-fixture',
    providerWorkspaceId: 'T0FIXTURE1',
    providerUserId: 'U0SENDER1',
    providerDirectoryUserId: null,
    providerChannelId: 'D0CONV1',
    serviceUrl: null,
    ...overrides,
  }
}

describe('externalChannelMediumAdapterFor', () => {
  it('returns the Slack and Teams adapters for their normalized medium and null for every other value', () => {
    expect(externalChannelMediumAdapterFor('slack')).toBe(slackChannelMediumAdapter)
    expect(externalChannelMediumAdapterFor('teams')).toBe(teamsChannelMediumAdapter)
    for (const medium of [
      'telegram',
      'discord',
      'email',
      'SLACK',
      'Teams',
      'unknown',
      '',
      null,
      undefined,
    ]) {
      expect(externalChannelMediumAdapterFor(medium)).toBeNull()
    }
  })
})

describe('ExternalChannelMediumAdapter members', () => {
  it('each adapter has the eight members', () => {
    const members = [
      'accountRowKey',
      'claimsReflessBindingsByRow',
      'directRefDecisionByRow',
      'identityKey',
      'lookupSenderEmail',
      'medium',
      'readChannelAccess',
      'removeChannelAssociations',
    ]
    expect(Object.keys(slackChannelMediumAdapter).sort()).toEqual(members)
    expect(Object.keys(teamsChannelMediumAdapter).sort()).toEqual(members)
    expect(slackChannelMediumAdapter.medium).toBe('slack')
    expect(teamsChannelMediumAdapter.medium).toBe('teams')
    expect(slackChannelMediumAdapter.claimsReflessBindingsByRow).toBe(true)
    expect(teamsChannelMediumAdapter.claimsReflessBindingsByRow).toBe(false)
    expect(slackChannelMediumAdapter.directRefDecisionByRow).toBe(true)
    expect(teamsChannelMediumAdapter.directRefDecisionByRow).toBe(false)
  })
})

describe('Slack adapter identityKey and accountRowKey', () => {
  it('builds the workspace and sender id key and returns null when the workspace is empty', () => {
    const key: ExternalChannelIdentityKey | null = slackChannelMediumAdapter.identityKey({
      providerWorkspaceId: ' T0FIXTURE1 ',
      providerUserId: 'U0SENDER1',
      providerDirectoryUserId: 'ignored-fixture-directory-id',
    })
    expect(key).toEqual({ providerScopeId: 'T0FIXTURE1', providerAccountId: 'U0SENDER1' })

    for (const providerWorkspaceId of [null, '', '   ']) {
      expect(
        slackChannelMediumAdapter.identityKey({
          providerWorkspaceId,
          providerUserId: 'U0SENDER1',
        })
      ).toBeNull()
    }
  })

  it('uses the provider_user_id column and the sender id as its value', () => {
    expect(slackChannelMediumAdapter.accountRowKey.column).toBe('provider_user_id')
    expect(
      slackChannelMediumAdapter.accountRowKey.value({
        providerWorkspaceId: 'T0FIXTURE1',
        providerUserId: 'U0SENDER1',
        providerDirectoryUserId: 'ignored-fixture-directory-id',
      })
    ).toBe('U0SENDER1')
  })
})

describe('Teams adapter identityKey and accountRowKey', () => {
  const OBJECT_ID_UPPER = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'
  const OBJECT_ID_LOWER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

  it('lower-cases the object id in the identity key and returns null when the tenant or object id is empty', () => {
    expect(
      teamsChannelMediumAdapter.identityKey({
        providerWorkspaceId: 'tenant-fixture',
        providerUserId: 'sender-fixture',
        providerDirectoryUserId: OBJECT_ID_UPPER,
      })
    ).toEqual({
      providerScopeId: 'tenant-fixture',
      providerAccountId: OBJECT_ID_LOWER,
    })

    const nullInputs = [
      { providerWorkspaceId: null, providerDirectoryUserId: OBJECT_ID_UPPER },
      { providerWorkspaceId: '', providerDirectoryUserId: OBJECT_ID_UPPER },
      { providerWorkspaceId: '   ', providerDirectoryUserId: OBJECT_ID_UPPER },
      { providerWorkspaceId: 'tenant-fixture', providerDirectoryUserId: undefined },
      { providerWorkspaceId: 'tenant-fixture', providerDirectoryUserId: null },
      { providerWorkspaceId: 'tenant-fixture', providerDirectoryUserId: '' },
      { providerWorkspaceId: 'tenant-fixture', providerDirectoryUserId: '   ' },
    ]
    for (const { providerWorkspaceId, providerDirectoryUserId } of nullInputs) {
      expect(
        teamsChannelMediumAdapter.identityKey({
          providerWorkspaceId,
          providerUserId: 'sender-fixture',
          providerDirectoryUserId,
        })
      ).toBeNull()
    }
  })

  it('uses the provider_directory_user_id column and the lower-cased object id as its value', () => {
    expect(teamsChannelMediumAdapter.accountRowKey.column).toBe('provider_directory_user_id')
    expect(
      teamsChannelMediumAdapter.accountRowKey.value({
        providerWorkspaceId: 'tenant-fixture',
        providerUserId: 'sender-fixture',
        providerDirectoryUserId: OBJECT_ID_UPPER,
      })
    ).toBe(OBJECT_ID_LOWER)

    for (const providerDirectoryUserId of [undefined, null, '', '   ']) {
      expect(
        teamsChannelMediumAdapter.accountRowKey.value({
          providerWorkspaceId: 'tenant-fixture',
          providerUserId: 'sender-fixture',
          providerDirectoryUserId,
        })
      ).toBeNull()
    }
  })
})

describe('Slack adapter member 5 kind mapping', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    [
      { kind: 'failed', retryAfterSeconds: 30 },
      { kind: 'failed', retryAfterSeconds: 30 },
    ],
    [
      { kind: 'failed', retryAfterSeconds: null },
      { kind: 'failed', retryAfterSeconds: null },
    ],
    [{ kind: 'permission_missing' }, { kind: 'permission_missing' }],
    [{ kind: 'workspace_mismatch' }, { kind: 'refused_unremembered' }],
    [{ kind: 'sender_not_found' }, { kind: 'refused_remembered' }],
    [{ kind: 'external_team' }, { kind: 'refused_remembered' }],
    [{ kind: 'not_email_linkable' }, { kind: 'refused_remembered' }],
    [{ kind: 'no_email' }, { kind: 'refused_remembered' }],
    [
      { kind: 'email', email: 'sender@example.test' },
      { kind: 'email', email: 'sender@example.test' },
    ],
  ])('maps the Slack outcome %o to %o', async (slackOutcome, expected) => {
    lookupSlackSenderEmail.mockResolvedValueOnce(slackOutcome)
    const ctx = lookupContext()

    await expect(slackChannelMediumAdapter.lookupSenderEmail(ctx)).resolves.toEqual(expected)

    expect(lookupSlackSenderEmail).toHaveBeenCalledTimes(1)
    expect(lookupSlackSenderEmail).toHaveBeenCalledWith(
      ctx.gateway,
      {
        hostRef: 'agent-fixture',
        namespace: 'channels',
        name: 'slack-fixture',
        ref: 'channels/slack-fixture',
      },
      'U0SENDER1',
      'T0FIXTURE1',
      null
    )
  })

  it('passes the trimmed workspace and refuses a message without a workspace before any Slack call', async () => {
    lookupSlackSenderEmail.mockResolvedValueOnce({ kind: 'email', email: 'sender@example.test' })
    const withWorkspace = lookupContext({ providerWorkspaceId: ' T0FIXTURE1 ' })

    await expect(slackChannelMediumAdapter.lookupSenderEmail(withWorkspace)).resolves.toEqual({
      kind: 'email',
      email: 'sender@example.test',
    })
    expect(lookupSlackSenderEmail).toHaveBeenCalledTimes(1)
    expect(lookupSlackSenderEmail.mock.calls[0]?.[3]).toBe('T0FIXTURE1')

    for (const providerWorkspaceId of [null, '', '   ']) {
      await expect(
        slackChannelMediumAdapter.lookupSenderEmail(lookupContext({ providerWorkspaceId }))
      ).resolves.toEqual({ kind: 'refused_unremembered' })
    }
    expect(lookupSlackSenderEmail).toHaveBeenCalledTimes(1)
  })
})

describe('adapter members 4, 5 and 6 delegate to the provider functions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('Slack adapter delegates access, lookup and association removal', async () => {
    const gateway = {} as never
    const accessParams = {
      gateway,
      userId: 'user-fixture',
      hostRef: 'agent-fixture',
      channelName: 'slack-fixture',
      channelNamespace: 'channels',
      providerScopeId: 'T0FIXTURE1',
    }
    const admitted = {
      allowed: true,
      channel: { metadata: { name: 'slack-fixture', namespace: 'channels' } },
    }
    readSlackCommunicationChannelAccess.mockResolvedValueOnce(admitted)
    await expect(slackChannelMediumAdapter.readChannelAccess(accessParams)).resolves.toBe(admitted)
    expect(readSlackCommunicationChannelAccess).toHaveBeenCalledWith(accessParams)

    const ctx = lookupContext()
    lookupSlackSenderEmail.mockResolvedValueOnce({ kind: 'no_email' })
    await expect(slackChannelMediumAdapter.lookupSenderEmail(ctx)).resolves.toEqual({
      kind: 'refused_remembered',
    })

    const removeParams = {
      gateway,
      userId: 'user-fixture',
      providerUserId: 'U0SENDER1',
      providerWorkspaceId: 'T0FIXTURE1',
      providerChannelId: 'D0CONV1',
    }
    removeSlackAssociations.mockResolvedValueOnce(undefined)
    await expect(
      slackChannelMediumAdapter.removeChannelAssociations(removeParams)
    ).resolves.toBeUndefined()
    expect(removeSlackAssociations).toHaveBeenCalledWith(removeParams)
  })

  it('Teams adapter delegates access, lookup and association removal', async () => {
    const gateway = {} as never
    const accessParams = {
      gateway,
      userId: 'user-fixture',
      hostRef: 'agent-fixture',
      channelName: 'teams-fixture',
      channelNamespace: 'channels',
      providerScopeId: '11111111-1111-4111-8111-111111111111',
    }
    readTeamsCommunicationChannelAccess.mockResolvedValueOnce({
      allowed: false,
      accessRefusal: 'agent_missing',
    })
    await expect(teamsChannelMediumAdapter.readChannelAccess(accessParams)).resolves.toEqual({
      allowed: false,
      accessRefusal: 'agent_missing',
    })
    expect(readTeamsCommunicationChannelAccess).toHaveBeenCalledWith(accessParams)

    const ctx = lookupContext({
      channelName: 'teams-fixture',
      communicationChannelRef: 'channels/teams-fixture',
      providerDirectoryUserId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      providerChannelId: '19:conversation-fixture@thread.tacv2',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
    })
    lookupTeamsMemberEmail.mockResolvedValueOnce({ kind: 'refused_remembered' })
    await expect(teamsChannelMediumAdapter.lookupSenderEmail(ctx)).resolves.toEqual({
      kind: 'refused_remembered',
    })
    expect(lookupTeamsMemberEmail).toHaveBeenCalledWith(ctx)

    const removeParams = {
      gateway,
      userId: 'user-fixture',
      providerUserId: 'sender-fixture',
      providerWorkspaceId: 'tenant-fixture',
      providerChannelId: '19:conversation-fixture@thread.tacv2',
    }
    removeTeamsAssociations.mockResolvedValueOnce(undefined)
    await expect(
      teamsChannelMediumAdapter.removeChannelAssociations(removeParams)
    ).resolves.toBeUndefined()
    expect(removeTeamsAssociations).toHaveBeenCalledWith(removeParams)
  })
})

// The real resolver, Slack lookup and channel access checks, over an in-memory
// store that answers the statements of this path and throws on any other. Slack
// itself and the Teams member lookup are the doubles.
describe('open channel sender resolution', () => {
  const MEMBER = 'user-member'
  const HOST = 'agent-fixture'
  const WORKSPACE = 'T0FIXTURE1'
  const TENANT = '11111111-1111-4111-8111-111111111111'
  const OBJECT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const DENIED_BY_IDENTITY = { ok: false, status: 404, error: 'medium_account_not_found' }

  /** Active identities, `medium/scope/account` to user; every person here is an active member. */
  const linked = new Map<string, string>()
  const unlinkedKeys = new Set<string>()
  const usersByEmail = new Map<string, string>()
  let accountRows: string[] = []
  let agentReads: string[] = []

  const channels: Record<string, Record<string, unknown>> = {
    'slack-fixture': { slackSettings: { workspaceId: WORKSPACE } },
    'teams-fixture': {
      teamsSettings: {
        appName: 'Teams fixture app',
        appId: '22222222-2222-4222-8222-222222222222',
        tenantId: TENANT,
      },
    },
  }
  const gateway = {
    getResource: vi.fn(async (_plural: string, name: string, namespace: string) => ({
      metadata: { name, namespace },
      spec: {
        hostRef: HOST,
        credentialsSecretRef: { name: `cc-${name}-credentials` },
        access: { mode: 'workspace' },
        ...channels[name],
      },
    })),
    getSecret: vi.fn(async () => ({
      data: { 'slack-bot-token': Buffer.from('xoxb-fixture-token').toString('base64') },
    })),
  }

  function answer(sql: string, params: unknown[]): unknown[] {
    const key = params.slice(0, 3).join('/')
    if (/^\s*INSERT INTO workflow_approval_medium_accounts/.test(sql)) {
      accountRows.push(String(params[0]))
      return []
    }
    if (/^\s*UPDATE workflow_approval_medium_accounts/.test(sql)) return []
    if (sql.includes('FROM workflow_approval_medium_accounts')) return []
    if (sql.includes('bool_or')) {
      const blockingReasons = params[5] as string[]
      return [
        {
          hasActive: linked.has(key),
          lastHolderExcluded: false,
          hasBlockingEnd: unlinkedKeys.has(key) && blockingReasons.includes('user_unlink'),
        },
      ]
    }
    if (sql.includes('FROM external_channel_identities')) {
      const userId = linked.get(key)
      return userId ? [{ userId }] : []
    }
    if (sql.includes('external_channel_unmatched_senders')) return []
    // No lookup of these channels is paused; a write of a pause still throws.
    if (/^\s*SELECT cause, paused_until.*FROM external_channel_lookup_pauses/s.test(sql)) return []
    if (sql.includes('AS "userIds"')) {
      const userId = usersByEmail.get(String(params[0]))
      return [{ lookedUpAt: '2026-01-01 00:00:00+00', userIds: userId ? [userId] : [] }]
    }
    if (sql.includes('FROM user_agents')) {
      agentReads.push(String(params[0]))
      return [{ agent_name: HOST }]
    }
    if (sql.includes('FROM team_members')) return []
    if (/FROM external_channel_exclusions\s+WHERE user_id = \$1/.test(sql)) return []
    if (/^\s*SELECT pg_advisory_xact_lock/.test(sql)) return []
    if (/^\s*SELECT 1 FROM users/.test(sql)) {
      return usersByEmail.get(String(params[1])) === params[0] ? [{}] : []
    }
    throw new Error(`unexpected statement: ${sql.replace(/\s+/g, ' ').slice(0, 120)}`)
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    linked.clear()
    unlinkedKeys.clear()
    usersByEmail.clear()
    accountRows = []
    agentReads = []
    dbQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const rows = answer(sql, params)
      return { rows, rowCount: rows.length }
    })
    slackAuthTest.mockResolvedValue({
      ok: true,
      userId: 'U0BOT',
      teamId: WORKSPACE,
      scopes: ['users:read.email'],
    })
    const identity = await vi.importActual<
      typeof import('../src/services/externalChannelIdentityService.js')
    >('../src/services/externalChannelIdentityService.js')
    const slack = await vi.importActual<
      typeof import('../src/services/workflowApprovalMediumSlackVerificationService.js')
    >('../src/services/workflowApprovalMediumSlackVerificationService.js')
    const teams = await vi.importActual<
      typeof import('../src/services/workflowApprovalMediumTeamsVerificationService.js')
    >('../src/services/workflowApprovalMediumTeamsVerificationService.js')
    lookupSlackSenderEmail.mockImplementation(identity.lookupSlackSenderEmail)
    readSlackCommunicationChannelAccess.mockImplementation(
      slack.readSlackCommunicationChannelAccess
    )
    readTeamsCommunicationChannelAccess.mockImplementation(
      teams.readTeamsCommunicationChannelAccess
    )
  })

  async function resolveSlack(providerUserId: string, providerWorkspaceId = WORKSPACE) {
    const { resolveExternalChannelSender } = await vi.importActual<
      typeof import('../src/services/externalChannelIdentityService.js')
    >('../src/services/externalChannelIdentityService.js')
    return resolveExternalChannelSender(
      {
        providerUserId,
        providerWorkspaceId,
        providerDirectoryUserId: null,
        serviceUrl: null,
        providerChannelId: 'D0CONV1',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'slack-fixture',
        },
      },
      { gateway: gateway as never },
      slackChannelMediumAdapter
    )
  }

  async function resolveTeams() {
    const { resolveExternalChannelSender } = await vi.importActual<
      typeof import('../src/services/externalChannelIdentityService.js')
    >('../src/services/externalChannelIdentityService.js')
    return resolveExternalChannelSender(
      {
        providerUserId: 'teams-sender-fixture',
        providerWorkspaceId: TENANT,
        providerDirectoryUserId: OBJECT_ID,
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        providerChannelId: '19:conversation-fixture@thread.tacv2',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-fixture',
        },
      },
      { gateway: gateway as never },
      teamsChannelMediumAdapter
    )
  }

  function slackPerson(overrides: Record<string, unknown> = {}) {
    return {
      ok: true,
      email: 'member@example.test',
      teamId: WORKSPACE,
      isGuest: false,
      isBot: false,
      isDeactivated: false,
      ...overrides,
    }
  }

  async function expectLinkedSenderEnters(): Promise<void> {
    linked.set(`slack/${WORKSPACE}/U0LINKED`, MEMBER)
    await expect(resolveSlack('U0LINKED')).resolves.toEqual(admittedSender(MEMBER, 'slack-fixture'))
    expect(agentReads).toEqual([MEMBER])
    expect(accountRows).toEqual([MEMBER])
  }

  it.each([
    ['a person whose email matches no member', slackPerson({ email: 'stranger@example.test' })],
    ['a bot', slackPerson({ isBot: true })],
    ['a deactivated account', slackPerson({ isDeactivated: true })],
    ['a person of another workspace in a shared channel', slackPerson({ teamId: 'T0OTHER' })],
  ])('refuses %s before the access check', async (_label, person) => {
    usersByEmail.set('member@example.test', MEMBER)
    slackUsersInfoEmail.mockResolvedValue(person)

    await expect(resolveSlack('U0SENDER1')).resolves.toEqual(DENIED_BY_IDENTITY)

    expect(slackUsersInfoEmail).toHaveBeenCalledWith('xoxb-fixture-token', 'U0SENDER1', {
      signal: null,
    })
    expect(agentReads).toEqual([])
    expect(accountRows).toEqual([])
    await expectLinkedSenderEnters()
  })

  it('refuses a message of another workspace before Slack is asked for the sender', async () => {
    usersByEmail.set('member@example.test', MEMBER)
    slackUsersInfoEmail.mockResolvedValue(slackPerson())

    await expect(resolveSlack('U0SENDER1', 'T0OTHER')).resolves.toEqual(DENIED_BY_IDENTITY)

    expect(lookupSlackSenderEmail.mock.calls[0]?.slice(2)).toEqual(['U0SENDER1', 'T0OTHER', null])
    expect(slackUsersInfoEmail).not.toHaveBeenCalled()
    expect(agentReads).toEqual([])
    expect(accountRows).toEqual([])
    await expectLinkedSenderEnters()
  })

  it('refuses a person whose account was unlinked, although the email matches', async () => {
    usersByEmail.set('member@example.test', MEMBER)
    slackUsersInfoEmail.mockResolvedValue(slackPerson())
    unlinkedKeys.add(`slack/${WORKSPACE}/U0SENDER1`)

    await expect(resolveSlack('U0SENDER1')).resolves.toEqual(DENIED_BY_IDENTITY)

    expect(dbQuery).toHaveBeenCalledWith(expect.stringContaining('bool_or'), [
      'slack',
      WORKSPACE,
      'U0SENDER1',
      'slack_workspace',
      WORKSPACE,
      expect.arrayContaining(['user_unlink', 'retire', 'email_revalidation']),
    ])
    expect(agentReads).toEqual([])
    expect(accountRows).toEqual([])
    await expectLinkedSenderEnters()
  })

  it('refuses a guest by the email match, and admits the same guest once linked', async () => {
    usersByEmail.set('member@example.test', MEMBER)
    slackUsersInfoEmail.mockResolvedValue(slackPerson({ isGuest: true }))

    await expect(resolveSlack('U0GUEST')).resolves.toEqual(DENIED_BY_IDENTITY)
    expect(slackUsersInfoEmail).toHaveBeenCalledWith('xoxb-fixture-token', 'U0GUEST', {
      signal: null,
    })
    expect(agentReads).toEqual([])
    expect(accountRows).toEqual([])

    linked.set(`slack/${WORKSPACE}/U0GUEST`, MEMBER)
    await expect(resolveSlack('U0GUEST')).resolves.toEqual(admittedSender(MEMBER, 'slack-fixture'))
    expect(agentReads).toEqual([MEMBER])
    expect(accountRows).toEqual([MEMBER])
  })

  it('refuses a Teams sender the member lookup cannot match, and admits them once linked', async () => {
    lookupTeamsMemberEmail.mockResolvedValue({ kind: 'refused_remembered' })

    await expect(resolveTeams()).resolves.toEqual(DENIED_BY_IDENTITY)
    expect(lookupTeamsMemberEmail).toHaveBeenCalledTimes(1)
    expect(lookupTeamsMemberEmail.mock.calls[0]?.[0]).toMatchObject({
      providerDirectoryUserId: OBJECT_ID,
    })
    expect(agentReads).toEqual([])
    expect(accountRows).toEqual([])

    linked.set(`teams/${TENANT}/${OBJECT_ID}`, MEMBER)
    await expect(resolveTeams()).resolves.toEqual(admittedSender(MEMBER, 'teams-fixture'))
    expect(agentReads).toEqual([MEMBER])
    expect(accountRows).toEqual([MEMBER])
  })
})
