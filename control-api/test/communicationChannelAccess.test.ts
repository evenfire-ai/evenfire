import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type CommunicationChannelAccessResult,
  checkCommunicationChannelAccess,
  loadCommunicationChannelAccessSubject,
  readCommunicationChannelAccessMode,
} from '../src/services/communicationChannelAccess.js'
import { getTeamAgents, getUserAgents, listTeams } from '../src/services/directory/index.js'
import {
  readSlackCommunicationChannelAccess,
  resolveSlackProviderEventTarget,
} from '../src/services/workflowApprovalMediumSlackVerificationService.js'
import {
  listTeamsApprovalTargets,
  readTeamsCommunicationChannelAccess,
  resolveTeamsProviderEventTarget,
} from '../src/services/workflowApprovalMediumTeamsVerificationService.js'
import {
  listTelegramApprovalTargets,
  readTelegramCommunicationChannelAccess,
  telegramApprovalTargetIdOrNull,
  telegramProviderEventTargetFromChannel,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import { encodeSlackTargetId } from '../src/utils/slackTargetId.js'
import { encodeTeamsTargetId } from '../src/utils/teamsTargetId.js'

const db = vi.hoisted(() => ({ query: vi.fn() }))

vi.mock('../src/db.js', () => ({
  pool: { query: db.query },
  withTransaction: vi.fn(),
}))

vi.mock('../src/services/directory/index.js', () => ({
  getTeamAgents: vi.fn(),
  getUserAgents: vi.fn(),
  listTeams: vi.fn(),
}))

const USER = 'user-1'
const TEAM = 'team-1'
const AGENT = 'agent-a'

const PROVIDERS = [
  {
    medium: 'slack',
    settings: { slackSettings: { workspaceId: 'T0FIXTURE1' } },
    providerScopeId: 'T0FIXTURE1',
    readAccess: readSlackCommunicationChannelAccess,
  },
  {
    medium: 'teams',
    settings: {
      teamsSettings: {
        appName: 'Teams fixture app',
        appId: '22222222-2222-4222-8222-222222222222',
        tenantId: '11111111-1111-4111-8111-111111111111',
      },
    },
    providerScopeId: '11111111-1111-4111-8111-111111111111',
    readAccess: readTeamsCommunicationChannelAccess,
  },
  {
    medium: 'telegram',
    settings: { telegramSettings: { botHandle: 'fixture_bot' } },
    providerScopeId: null,
    readAccess: readTelegramCommunicationChannelAccess,
  },
] as const

type Holder = 'none' | 'user' | 'team'

function receivingFrom(provider: (typeof PROVIDERS)[number]) {
  return { medium: provider.medium, providerScopeId: provider.providerScopeId }
}

/** The active exclusions of the user, as rows of the table. */
function setExclusions(...scopes: Array<[kind: string, providerScopeId: string | null]>): void {
  db.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (!sql.includes('FROM external_channel_exclusions') || params[0] !== USER) {
      throw new Error(`unexpected statement: ${sql}`)
    }
    const rows = scopes.map(([kind, providerScopeId], index) => ({
      id: `exclusion-${index}`,
      kind,
      providerScopeId,
    }))
    return { rows, rowCount: rows.length }
  })
}

/** The user is always in the team; `holder` says who has the agent. */
function setHolder(holder: Holder): void {
  vi.mocked(getUserAgents).mockResolvedValue({
    userId: USER,
    agentNames: holder === 'user' ? [AGENT] : ['agent-other'],
  })
  vi.mocked(listTeams).mockResolvedValue({
    currentTeamId: '',
    items: [{ id: TEAM, name: 'Fixture team', role: 'member' }],
  })
  vi.mocked(getTeamAgents).mockResolvedValue({
    teamId: TEAM,
    agentNames: holder === 'team' ? [AGENT] : [],
  })
}

/** Where a message comes from, for the cases that hold for every provider. */
const RECEIVING = receivingFrom(PROVIDERS[0])

function channelFixture(provider: (typeof PROVIDERS)[number], spec: Record<string, unknown>) {
  return {
    metadata: { name: 'channel-fixture', namespace: 'channels' },
    spec: { credentialsSecretRef: { name: 'cc-channel-fixture' }, ...provider.settings, ...spec },
  }
}

/** The answer of the provider's read. The channel that Slack and Teams add to a yes is left out. */
async function channelAccess(
  provider: (typeof PROVIDERS)[number],
  spec: Record<string, unknown>
): Promise<CommunicationChannelAccessResult> {
  const getResource = vi.fn(async () => channelFixture(provider, spec))
  const access: CommunicationChannelAccessResult = await provider.readAccess({
    gateway: { getResource } as never,
    userId: USER,
    hostRef: String(spec.hostRef ?? ''),
    channelName: 'channel-fixture',
    channelNamespace: 'channels',
    providerScopeId: provider.providerScopeId,
  })
  return access.allowed ? { allowed: true } : access
}

/** A channel that names no agent belongs to no Host, so its refusal says nothing about the person. */
function verdict(
  spec: Record<string, unknown>,
  refusal: ReturnType<typeof checkCommunicationChannelAccess>
): CommunicationChannelAccessResult {
  if (refusal === null) return { allowed: true }
  return { allowed: false, accessRefusal: String(spec.hostRef ?? '').trim() ? refusal : null }
}

beforeEach(() => {
  vi.clearAllMocks()
  setExclusions()
})

// The check the three providers had before channels got an access mode, copied
// verbatim as the reference. It is also what an older control-api answers for a
// channel that has a mode.
const reference = (() => {
  type CommunicationChannelAccess = { users: string[]; teams: string[] }
  type CommunicationChannelResource = { spec?: { access?: unknown; hostRef?: unknown } }
  type UserSlackTargetAccess = { agentNames: Set<string>; teamIds: Set<string> }

  function optionalString(value: unknown): string | null {
    if (value === undefined || value === null) return null
    const normalized = String(value).trim()
    return normalized ? normalized : null
  }

  function normalizeStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    const seen = new Set<string>()
    const items: string[] = []
    for (const raw of value) {
      const normalized = String(raw ?? '').trim()
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      items.push(normalized)
    }
    return items
  }

  function normalizeChannelAccess(value: unknown): CommunicationChannelAccess {
    const access = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
    return {
      users: normalizeStringArray(access.users),
      teams: normalizeStringArray(access.teams),
    }
  }

  function userCanAccessChannel(
    channel: CommunicationChannelResource,
    userId: string,
    access: UserSlackTargetAccess
  ): boolean {
    const hostRef = optionalString(channel.spec?.hostRef)
    if (!hostRef || !access.agentNames.has(hostRef)) return false
    const channelAccess = normalizeChannelAccess(channel.spec?.access)
    if (channelAccess.users.includes(userId)) return true
    return channelAccess.teams.some(teamId => access.teamIds.has(teamId))
  }

  return userCanAccessChannel
})()

const HOLDERS: Holder[] = ['none', 'user', 'team']
const HOST_REFS: Array<Record<string, unknown>> = [
  { hostRef: AGENT },
  { hostRef: '' },
  { hostRef: '   ' },
  {},
]
const LISTS: Array<Record<string, unknown>> = [
  {},
  { users: [], teams: [] },
  { users: ['user-2'], teams: ['team-2'] },
  { users: [USER], teams: [] },
  { users: [` ${USER} `, '', null], teams: [] },
  { users: [], teams: [TEAM] },
  { users: ['user-2'], teams: ['team-2', ` ${TEAM} `] },
  { users: [USER], teams: [TEAM] },
  { users: USER, teams: TEAM },
]
const LIST_MODES: Array<Record<string, unknown>> = [
  {},
  { mode: 'members' },
  { mode: 'everyone' },
  { mode: 'Workspace' },
  { mode: ' workspace ' },
  { mode: null },
  { mode: ['workspace'] },
]

describe('list channels keep the previous verdict', () => {
  it('for every holder, list, mode and hostRef, on the three providers', async () => {
    const verdicts = { admitted: 0, excluded: 0, agent_missing: 0, channel_missing: 0 }
    let cases = 0
    for (const provider of PROVIDERS) {
      for (const holder of HOLDERS) {
        setHolder(holder)
        const agentNames = new Set(holder === 'none' ? ['agent-other'] : ['agent-other', AGENT])
        for (const host of HOST_REFS) {
          for (const list of LISTS) {
            for (const mode of LIST_MODES) {
              const spec = { ...host, access: { ...mode, ...list } }
              const label = JSON.stringify({ medium: provider.medium, holder, spec })
              const expected = reference({ spec }, USER, { agentNames, teamIds: new Set([TEAM]) })

              const refusal = checkCommunicationChannelAccess(
                spec,
                await loadCommunicationChannelAccessSubject(USER),
                receivingFrom(provider)
              )
              expect(refusal === null, label).toBe(expected)
              expect(await channelAccess(provider, spec), label).toEqual(verdict(spec, refusal))
              if (refusal !== null) {
                const holdsAgent = holder !== 'none' && host.hostRef === AGENT
                expect(refusal, label).toBe(holdsAgent ? 'channel_missing' : 'agent_missing')
              }
              verdicts[refusal ?? 'admitted'] += 1
              cases += 1
            }
          }
        }
      }
    }
    expect(cases).toBe(
      PROVIDERS.length * HOLDERS.length * HOST_REFS.length * LISTS.length * LIST_MODES.length
    )
    // Five of the nine lists name the user or the team, for the two holders of the agent.
    expect(verdicts.admitted).toBe(PROVIDERS.length * 2 * 5 * LIST_MODES.length)
    expect(verdicts.channel_missing).toBe(PROVIDERS.length * 2 * 4 * LIST_MODES.length)
    expect(verdicts.excluded).toBe(0)
    expect(verdicts.agent_missing).toBe(cases - verdicts.admitted - verdicts.channel_missing)
  })

  it('a channel without a usable access object is a list channel with an empty list', async () => {
    setHolder('user')
    const subject = await loadCommunicationChannelAccessSubject(USER)
    for (const access of [undefined, null, 'workspace', ['workspace']]) {
      const spec = { hostRef: AGENT, access }
      expect(reference({ spec }, USER, subject as never)).toBe(false)
      expect(checkCommunicationChannelAccess(spec, subject, RECEIVING)).toBe('channel_missing')
    }
    expect(
      checkCommunicationChannelAccess(
        { hostRef: AGENT, access: { users: [USER] } },
        subject,
        RECEIVING
      )
    ).toBeNull()
  })
})

describe('open channels ask only for the agent', () => {
  const open = (list: Record<string, unknown> = {}, hostRef: unknown = AGENT) => ({
    hostRef,
    access: { mode: 'workspace', ...list },
  })

  async function expectVerdict(
    spec: Record<string, unknown>,
    refusal: ReturnType<typeof checkCommunicationChannelAccess>
  ): Promise<void> {
    const subject = await loadCommunicationChannelAccessSubject(USER)
    expect(checkCommunicationChannelAccess(spec, subject, RECEIVING)).toBe(refusal)
    for (const provider of PROVIDERS) {
      expect(await channelAccess(provider, spec), provider.medium).toEqual(verdict(spec, refusal))
    }
    expect(getUserAgents).toHaveBeenCalledWith(USER)
    expect(listTeams).toHaveBeenCalledWith(USER, '')
  }

  it('admits a direct holder who is not listed', async () => {
    setHolder('user')
    await expectVerdict(open(), null)
  })

  it('admits a person who has the agent only through a team that is not listed', async () => {
    setHolder('team')
    await expectVerdict(open(), null)
  })

  it('refuses a person without the agent, also when the stored list still names them', async () => {
    setHolder('none')
    await expectVerdict(open({ users: [USER], teams: [TEAM] }), 'agent_missing')
  })

  it('refuses a user whose reads return nothing', async () => {
    vi.mocked(getUserAgents).mockResolvedValue({ userId: USER, agentNames: [] })
    vi.mocked(listTeams).mockResolvedValue({ currentTeamId: '', items: [] })
    await expectVerdict(open({ users: [USER], teams: [TEAM] }), 'agent_missing')
  })

  it('refuses everyone when the channel names no agent', async () => {
    setHolder('user')
    const subject = await loadCommunicationChannelAccessSubject(USER)
    for (const hostRef of ['', '  ', null, undefined]) {
      const spec = { ...open({ users: [USER] }), hostRef }
      expect(checkCommunicationChannelAccess(spec, subject, RECEIVING)).toBe('agent_missing')
    }
    expect(checkCommunicationChannelAccess(open(), subject, RECEIVING)).toBeNull()
  })

  it('does not read the stored list', async () => {
    setHolder('user')
    const subject = await loadCommunicationChannelAccessSubject(USER)
    const reads: string[] = []
    const access = (mode: string) => ({
      mode,
      get users() {
        reads.push('users')
        return ['user-2']
      },
      get teams() {
        reads.push('teams')
        return ['team-2']
      },
    })
    expect(
      checkCommunicationChannelAccess(
        { hostRef: AGENT, access: access('workspace') },
        subject,
        RECEIVING
      )
    ).toBeNull()
    expect(reads).toEqual([])
    // The same list in a list channel is read, and does not name the user.
    expect(
      checkCommunicationChannelAccess(
        { hostRef: AGENT, access: access('members') },
        subject,
        RECEIVING
      )
    ).toBe('channel_missing')
    expect(reads).toEqual(['users', 'teams'])
  })

  it('propagates a failed read of the agents or the teams', async () => {
    const failure = new Error('grants store unavailable fixture')
    for (const read of [getUserAgents, listTeams, getTeamAgents]) {
      setHolder('user')
      vi.mocked(read).mockRejectedValueOnce(failure)
      await expect(loadCommunicationChannelAccessSubject(USER)).rejects.toBe(failure)
      for (const provider of PROVIDERS) {
        vi.mocked(read).mockRejectedValueOnce(failure)
        await expect(channelAccess(provider, open()), provider.medium).rejects.toBe(failure)
      }
    }
  })
})

describe('an exclusion from the external channels', () => {
  const [SLACK, TEAMS, TELEGRAM] = PROVIDERS
  const OPEN = { hostRef: AGENT, access: { mode: 'workspace' } }
  const LISTED = { hostRef: AGENT, access: { mode: 'members', users: [USER], teams: [TEAM] } }

  const EXCLUSIONS: Array<{
    name: string
    row: [kind: string, providerScopeId: string | null]
    covers: ReadonlyArray<(typeof PROVIDERS)[number]>
  }> = [
    { name: 'all channels', row: ['all_channels', null], covers: PROVIDERS },
    { name: 'the workspace', row: ['slack_workspace', SLACK.providerScopeId], covers: [SLACK] },
    { name: 'the tenant', row: ['teams_tenant', TEAMS.providerScopeId], covers: [TEAMS] },
    { name: 'Telegram', row: ['telegram', null], covers: [TELEGRAM] },
    { name: 'another workspace', row: ['slack_workspace', 'T0FIXTURE2'], covers: [] },
    {
      name: 'another tenant',
      row: ['teams_tenant', '33333333-3333-4333-8333-333333333333'],
      covers: [],
    },
  ]

  it.each(EXCLUSIONS)('from $name refuses there and nowhere else', async ({ row, covers }) => {
    for (const holder of ['user', 'team'] as const) {
      setHolder(holder)
      for (const spec of [OPEN, LISTED]) {
        for (const provider of PROVIDERS) {
          const label = JSON.stringify({ medium: provider.medium, holder, spec })
          const refusal = async () =>
            checkCommunicationChannelAccess(
              spec,
              await loadCommunicationChannelAccessSubject(USER),
              receivingFrom(provider)
            )

          setExclusions()
          expect(await refusal(), label).toBeNull()
          expect(await channelAccess(provider, spec), label).toEqual({ allowed: true })

          setExclusions(row)
          expect(await refusal(), label).toBe(covers.includes(provider) ? 'excluded' : null)
          expect(await channelAccess(provider, spec), label).toEqual(
            covers.includes(provider)
              ? { allowed: false, accessRefusal: 'excluded' }
              : { allowed: true }
          )
        }
      }
    }
  })

  it('comes before the agent and the list', async () => {
    const refusal = async (spec: unknown) =>
      checkCommunicationChannelAccess(
        spec,
        await loadCommunicationChannelAccessSubject(USER),
        RECEIVING
      )
    const unlisted = { hostRef: AGENT, access: { mode: 'members' } }

    setHolder('none')
    expect(await refusal(OPEN)).toBe('agent_missing')
    setHolder('user')
    expect(await refusal(unlisted)).toBe('channel_missing')

    setExclusions(['all_channels', null])
    expect(await refusal(unlisted)).toBe('excluded')
    setHolder('none')
    expect(await refusal(OPEN)).toBe('excluded')
  })

  it('from one workspace leaves a Slack channel of an unknown workspace open', async () => {
    setHolder('user')
    const refusal = async () =>
      checkCommunicationChannelAccess(OPEN, await loadCommunicationChannelAccessSubject(USER), {
        medium: 'slack',
        providerScopeId: null,
      })

    setExclusions(['slack_workspace', SLACK.providerScopeId])
    expect(await refusal()).toBeNull()
    setExclusions(['all_channels', null])
    expect(await refusal()).toBe('excluded')
  })

  it('that cannot be read is a failure, not an admission', async () => {
    const failure = new Error('exclusions store unavailable fixture')
    setHolder('user')
    for (const provider of PROVIDERS) {
      expect(await channelAccess(provider, OPEN), provider.medium).toEqual({ allowed: true })
      db.query.mockRejectedValueOnce(failure)
      await expect(channelAccess(provider, OPEN), provider.medium).rejects.toBe(failure)
    }
  })
})

describe('open channels in the target lists and provider event targets', () => {
  const [SLACK, TEAMS, TELEGRAM] = PROVIDERS
  const SLACK_TARGET = encodeSlackTargetId('channels', 'channel-fixture')
  const TEAMS_TARGET = encodeTeamsTargetId('channels', 'channel-fixture')
  const TELEGRAM_TARGET = telegramApprovalTargetIdOrNull('channels', 'channel-fixture')!

  type Channel = ReturnType<typeof channelFixture>
  type TargetReader = {
    name: string
    provider: (typeof PROVIDERS)[number]
    target: string
    /** The gateway read the function makes, or null when it receives the channel. */
    read: 'listResource' | 'getResource' | null
    /** The error of a refusal, or null when the target is left out of the list. */
    refusal: string | null
    run: (gateway: never, channel: Channel) => Promise<string[]>
  }

  const READERS: TargetReader[] = [
    {
      name: 'listTeamsApprovalTargets',
      provider: TEAMS,
      target: TEAMS_TARGET,
      read: 'listResource',
      refusal: null,
      run: async gateway =>
        (await listTeamsApprovalTargets({ gateway, userId: USER })).items.map(item => item.id),
    },
    {
      name: 'resolveTeamsProviderEventTarget',
      provider: TEAMS,
      target: TEAMS_TARGET,
      read: 'getResource',
      refusal: 'teams_target_not_found',
      run: async gateway => [
        (await resolveTeamsProviderEventTarget({ gateway, userId: USER, targetId: TEAMS_TARGET }))
          .id,
      ],
    },
    {
      name: 'resolveSlackProviderEventTarget',
      provider: SLACK,
      target: SLACK_TARGET,
      read: 'getResource',
      refusal: 'slack_target_not_found',
      run: async gateway => [
        (await resolveSlackProviderEventTarget({ gateway, userId: USER, targetId: SLACK_TARGET }))
          .id,
      ],
    },
    {
      name: 'listTelegramApprovalTargets',
      provider: TELEGRAM,
      target: TELEGRAM_TARGET,
      read: 'listResource',
      refusal: null,
      run: async gateway =>
        (await listTelegramApprovalTargets({ gateway, userId: USER })).items.map(item => item.id),
    },
    {
      name: 'telegramProviderEventTargetFromChannel',
      provider: TELEGRAM,
      target: TELEGRAM_TARGET,
      read: null,
      refusal: 'telegram_target_not_found',
      run: async (_gateway, channel) => [
        (
          await telegramProviderEventTargetFromChannel({
            channel,
            userId: USER,
            targetId: TELEGRAM_TARGET,
          })
        ).id,
      ],
    },
  ]

  describe.each(READERS)('$name', ({ provider, target, read, refusal, run }) => {
    const OTHERS = { users: ['user-2'], teams: ['team-2'] }

    async function expectTarget(access: Record<string, unknown>, admitted: boolean) {
      const channel = channelFixture(provider, { hostRef: AGENT, access })
      const gateway = {
        listResource: vi.fn(async () => [channel]),
        getResource: vi.fn(async () => channel),
      }
      const result = run(gateway as never, channel)
      if (admitted) expect(await result).toEqual([target])
      else if (refusal === null) expect(await result).toEqual([])
      else await expect(result).rejects.toThrow(refusal)

      expect(getUserAgents).toHaveBeenCalledWith(USER)
      expect(gateway.listResource).toHaveBeenCalledTimes(read === 'listResource' ? 1 : 0)
      expect(gateway.getResource).toHaveBeenCalledTimes(read === 'getResource' ? 1 : 0)
    }

    it('returns the target of an open channel to a direct holder who is not listed', async () => {
      setHolder('user')
      await expectTarget({ mode: 'workspace', ...OTHERS }, true)
    })

    it('returns the target of an open channel to a holder through a team that is not listed', async () => {
      setHolder('team')
      await expectTarget({ mode: 'workspace', ...OTHERS }, true)
    })

    it('refuses a listed person without the agent on an open channel', async () => {
      setHolder('none')
      await expectTarget({ mode: 'workspace', users: [USER], teams: [TEAM] }, false)
    })

    it('refuses a holder who is not listed on a list channel', async () => {
      setHolder('user')
      await expectTarget({ mode: 'members', ...OTHERS }, false)
    })
  })
})

describe('readCommunicationChannelAccessMode', () => {
  it('reads only the exact value workspace as open', () => {
    expect(readCommunicationChannelAccessMode({ access: { mode: 'workspace' } })).toBe('workspace')
    for (const spec of [
      undefined,
      null,
      'workspace',
      {},
      { mode: 'workspace' },
      ...LIST_MODES.map(access => ({ access })),
    ]) {
      expect(readCommunicationChannelAccessMode(spec)).toBe('members')
    }
  })
})
