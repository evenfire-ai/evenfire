import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkCommunicationChannelAccess,
  loadCommunicationChannelAccessSubject,
  readCommunicationChannelAccessMode,
} from '../src/services/communicationChannelAccess.js'
import { getTeamAgents, getUserAgents, listTeams } from '../src/services/directory/index.js'
import { userCanAccessSlackCommunicationChannel } from '../src/services/workflowApprovalMediumSlackVerificationService.js'
import { userCanAccessTeamsCommunicationChannel } from '../src/services/workflowApprovalMediumTeamsVerificationService.js'
import { userCanAccessTelegramCommunicationChannel } from '../src/services/workflowApprovalMediumTelegramVerificationService.js'

vi.mock('../src/db.js', () => ({
  pool: { query: vi.fn() },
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
    canAccess: userCanAccessSlackCommunicationChannel,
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
    canAccess: userCanAccessTeamsCommunicationChannel,
  },
  {
    medium: 'telegram',
    settings: { telegramSettings: { botHandle: 'fixture_bot' } },
    canAccess: userCanAccessTelegramCommunicationChannel,
  },
] as const

type Holder = 'none' | 'user' | 'team'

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

function channelAccess(provider: (typeof PROVIDERS)[number], spec: Record<string, unknown>) {
  const getResource = vi.fn(async () => ({
    metadata: { name: 'channel-fixture', namespace: 'channels' },
    spec: { credentialsSecretRef: { name: 'cc-channel-fixture' }, ...provider.settings, ...spec },
  }))
  return provider.canAccess({
    gateway: { getResource } as never,
    userId: USER,
    hostRef: String(spec.hostRef ?? ''),
    channelName: 'channel-fixture',
    channelNamespace: 'channels',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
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
    const verdicts = { admitted: 0, agent_missing: 0, channel_missing: 0 }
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

              expect(await channelAccess(provider, spec), label).toBe(expected)
              const refusal = checkCommunicationChannelAccess(
                spec,
                await loadCommunicationChannelAccessSubject(USER)
              )
              expect(refusal === null, label).toBe(expected)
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
    expect(verdicts.agent_missing).toBe(cases - verdicts.admitted - verdicts.channel_missing)
  })

  it('a channel without a usable access object is a list channel with an empty list', async () => {
    setHolder('user')
    const subject = await loadCommunicationChannelAccessSubject(USER)
    for (const access of [undefined, null, 'workspace', ['workspace']]) {
      const spec = { hostRef: AGENT, access }
      expect(reference({ spec }, USER, subject as never)).toBe(false)
      expect(checkCommunicationChannelAccess(spec, subject)).toBe('channel_missing')
    }
    expect(
      checkCommunicationChannelAccess({ hostRef: AGENT, access: { users: [USER] } }, subject)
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
    expect(checkCommunicationChannelAccess(spec, subject)).toBe(refusal)
    for (const provider of PROVIDERS) {
      expect(await channelAccess(provider, spec), provider.medium).toBe(refusal === null)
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
      expect(checkCommunicationChannelAccess(spec, subject)).toBe('agent_missing')
    }
    expect(checkCommunicationChannelAccess(open(), subject)).toBeNull()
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
      checkCommunicationChannelAccess({ hostRef: AGENT, access: access('workspace') }, subject)
    ).toBeNull()
    expect(reads).toEqual([])
    // The same list in a list channel is read, and does not name the user.
    expect(
      checkCommunicationChannelAccess({ hostRef: AGENT, access: access('members') }, subject)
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
