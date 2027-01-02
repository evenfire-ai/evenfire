import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterPlansEqual, planAdapters, telegramChatsToDrop } from '../src/adapterPlan'
import { EmailAdapter } from '../src/channels/email'
import { SlackAdapter } from '../src/channels/slack'
import { TeamsAdapter } from '../src/channels/teams'
import { TelegramAdapter } from '../src/channels/telegram'
import { config } from '../src/config'
import type { ResolvedCredentials } from '../src/credentials'
import { ChannelReader } from '../src/main'
import { RPCClient } from '../src/rpcClient'
import type { ChannelAdapter, CommunicationChannelCRD } from '../src/types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const MCP_HOST_BASE_URL = `http://${['mcp-host', 'test'].join('.')}`
const SERVICE_URL_AMER = 'https://smba.trafficmanager.net/amer/'
const SERVICE_URL_EMEA = 'https://smba.trafficmanager.net/emea/'

type Entry = { channel: CommunicationChannelCRD; credentials?: ResolvedCredentials }

function entry(
  name: string,
  spec: Partial<CommunicationChannelCRD['spec']>,
  credentials?: ResolvedCredentials
): Entry {
  return {
    channel: { name, namespace: 'channels', spec: { hostRef: 'host-a', ...spec } },
    credentials,
  }
}

function telegram(name: string, token: string | undefined, chatIds: string[] = []): Entry {
  return entry(
    name,
    {
      telegramSettings: {},
      telegram: chatIds.map(channelId => ({ channelId, chatType: 'private' as const })),
    },
    token ? { telegramBotToken: token } : undefined
  )
}

function email(name: string, emailUsername?: string, emailPassword?: string): Entry {
  return entry(
    name,
    { email: [{ channelId: 'INBOX', emails: [`${name}@example.com`] }] },
    { emailUsername, emailPassword }
  )
}

function slack(name: string, token: string | undefined, channelIds: string[] = []): Entry {
  return entry(
    name,
    {
      slackSettings: { workspaceId: 'T1' },
      slack: channelIds.map(channelId => ({ workspaceId: 'T1', channelId, userIds: ['U1'] })),
    },
    token ? { slackBotToken: token } : undefined
  )
}

type TeamsOptions = {
  appId?: string
  tenantId?: string
  password?: string
  conversations?: Array<[conversationId: string, serviceUrl?: string]>
}

function teams(name: string, options: TeamsOptions = {}): Entry {
  return entry(
    name,
    {
      teamsSettings: {
        appId: options.appId ?? 'app-1',
        tenantId: options.tenantId ?? 'tenant-1',
      },
      teams: (options.conversations ?? []).map(([channelId, serviceUrl]) => ({
        tenantId: options.tenantId ?? 'tenant-1',
        channelId,
        serviceUrl,
        userIds: ['user-1'],
      })),
    },
    { teamsAppPassword: options.password ?? 'fixture-teams-secret' }
  )
}

function credentialsOf(entries: Entry[]): Map<string, ResolvedCredentials> {
  return new Map(
    entries.flatMap(({ channel, credentials }) =>
      credentials ? [[channel.name, credentials] as const] : []
    )
  )
}

function plan(...entries: Entry[]) {
  return planAdapters(
    entries.map(({ channel }) => channel),
    credentialsOf(entries)
  )
}

function target(communicationChannelName: string) {
  return { hostRef: 'host-a', communicationChannelNamespace: 'channels', communicationChannelName }
}

/** Two credential groups per medium, not in name order, and one channel without credentials. */
const MIXED_SET: Entry[] = [
  telegram('tg-c', 'fixture-tg-1', ['300']),
  telegram('tg-b', 'fixture-tg-2', ['200']),
  telegram('tg-none', undefined, ['900']),
  telegram('tg-a', 'fixture-tg-1', ['100', ' 300 ', '100']),
  email('mail-b', 'fixture-user-b', 'fixture-password-b'),
  email('mail-none'),
  email('mail-a', 'fixture-user-a', 'fixture-password-a'),
  slack('sl-c', 'fixture-sl-1', ['C3']),
  slack('sl-b', 'fixture-sl-2', ['C2']),
  slack('sl-none', undefined, ['C9']),
  slack('sl-a', 'fixture-sl-1', ['C1']),
  teams('ms-c', { conversations: [['19:c', SERVICE_URL_AMER], ['19:no-url']] }),
  teams('ms-b', {
    password: 'fixture-teams-secret-2',
    conversations: [['19:b', SERVICE_URL_EMEA]],
  }),
  teams('ms-a', { appId: ' app-1 ', conversations: [[' 19:a ', ` ${SERVICE_URL_EMEA} `]] }),
  teams('ms-none', { password: '' }),
]

describe('planAdapters', () => {
  it('groups the channels of a medium by credential under the first channel by name', () => {
    const planned = plan(...MIXED_SET)

    expect(
      planned.adapters.map(({ channels, ...rest }) => ({
        ...rest,
        channels: channels.map(channel => channel.name),
      }))
    ).toStrictEqual([
      {
        key: 'telegram:channels/tg-a',
        channelType: 'telegram',
        connect: {
          telegramBotToken: 'fixture-tg-1',
          providerTarget: target('tg-a'),
          providerTargets: [target('tg-a'), target('tg-c')],
        },
        channels: ['tg-a', 'tg-c'],
        telegramChatIds: ['100', '300'],
      },
      {
        key: 'telegram:channels/tg-b',
        channelType: 'telegram',
        connect: {
          telegramBotToken: 'fixture-tg-2',
          providerTarget: target('tg-b'),
          providerTargets: [target('tg-b')],
        },
        channels: ['tg-b'],
        telegramChatIds: ['200'],
      },
      {
        key: 'email',
        channelType: 'email',
        connect: { emailUsername: 'fixture-user-a', emailPassword: 'fixture-password-a' },
        channels: ['mail-b', 'mail-none', 'mail-a'],
        telegramChatIds: [],
      },
      {
        key: 'slack:channels/sl-a',
        channelType: 'slack',
        connect: {
          slackBotToken: 'fixture-sl-1',
          providerTarget: target('sl-a'),
          providerTargets: [target('sl-a'), target('sl-c')],
        },
        channels: ['sl-a', 'sl-c'],
        telegramChatIds: [],
      },
      {
        key: 'slack:channels/sl-b',
        channelType: 'slack',
        connect: {
          slackBotToken: 'fixture-sl-2',
          providerTarget: target('sl-b'),
          providerTargets: [target('sl-b')],
        },
        channels: ['sl-b'],
        telegramChatIds: [],
      },
      {
        key: 'teams:channels/ms-a',
        channelType: 'teams',
        connect: {
          teamsAppId: 'app-1',
          teamsTenantId: 'tenant-1',
          teamsAppPassword: 'fixture-teams-secret',
          teamsServiceUrlsByConversationId: new Map([
            ['19:a', SERVICE_URL_EMEA],
            ['19:c', SERVICE_URL_AMER],
          ]),
          providerTarget: target('ms-a'),
          providerTargets: [target('ms-a'), target('ms-c')],
        },
        channels: ['ms-a', 'ms-c'],
        telegramChatIds: [],
      },
      {
        key: 'teams:channels/ms-b',
        channelType: 'teams',
        connect: {
          teamsAppId: 'app-1',
          teamsTenantId: 'tenant-1',
          teamsAppPassword: 'fixture-teams-secret-2',
          teamsServiceUrlsByConversationId: new Map([['19:b', SERVICE_URL_EMEA]]),
          providerTarget: target('ms-b'),
          providerTargets: [target('ms-b')],
        },
        channels: ['ms-b'],
        telegramChatIds: [],
      },
    ])
    expect(Object.fromEntries(planned.defaultKeys)).toEqual({
      telegram: 'telegram:channels/tg-a',
      email: 'email',
      slack: 'slack:channels/sl-a',
      teams: 'teams:channels/ms-a',
    })
    expect(planned.channelCounts).toEqual({ telegram: 4, email: 3, slack: 4, teams: 4 })
  })

  it('reports two email credentials and the channel whose credentials are used', () => {
    expect(plan(...MIXED_SET).emailCredentialConflict).toEqual({
      used: 'mail-a',
      ignored: ['mail-b'],
    })
    expect(
      plan(email('mail-a', 'fixture-user', 'p1'), email('mail-b', 'fixture-user', 'p1'))
        .emailCredentialConflict
    ).toBeNull()
  })

  it('plans no email adapter when the first channel with a user name has no password', () => {
    const planned = plan(
      email('mail-a', 'fixture-user-a'),
      email('mail-b', 'fixture-user-b', 'fixture-password-b')
    )
    expect(planned.adapters).toEqual([])
    expect(planned.defaultKeys.size).toBe(0)
    expect(planned.channelCounts.email).toBe(2)
    expect(planned.emailCredentialConflict).toEqual({ used: 'mail-a', ignored: ['mail-b'] })
  })

  it.each<[string, CommunicationChannelCRD['spec']['slackSettings'], boolean]>([
    ['no Slack settings', undefined, false],
    ['blank Slack settings', { workspaceId: ' ', botHandle: '' }, false],
    ['only reply settings', { replyInThreads: true }, false],
    ['a workspace', { workspaceId: 'T1' }, true],
    ['a bot handle', { botHandle: 'evenfire' }, true],
  ])('decides Slack by the settings of a channel that stores a list: %s', (_, settings, on) => {
    const stored = entry(
      'sl-a',
      {
        ...(settings ? { slackSettings: settings } : {}),
        slack: [{ workspaceId: 'T1', channelId: 'C1', userIds: ['U1'] }],
      },
      { slackBotToken: 'fixture-sl' }
    )
    const planned = plan(stored, telegram('tg-a', 'fixture-tg', ['100']))
    expect(planned.adapters.map(({ key }) => key)).toEqual([
      'telegram:channels/tg-a',
      ...(on ? ['slack:channels/sl-a'] : []),
    ])
    expect(planned.channelCounts).toMatchObject({ telegram: 1, slack: on ? 1 : 0 })
  })
})

describe('planAdapters against the adapters the reader builds', () => {
  type ReaderInternals = {
    adapters: Map<string, ChannelAdapter>
    adapterKeysByCommunicationChannel: Map<string, string>
    defaultAdapterKeyByChannelType: Map<string, string>
  }
  const connected: Array<{ adapter: unknown; connect: unknown }> = []
  let savedToken: string

  beforeEach(() => {
    connected.length = 0
    savedToken = config.channelReaderHandoffToken
    config.channelReaderHandoffToken = ''
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    for (const adapterClass of [TelegramAdapter, EmailAdapter, SlackAdapter, TeamsAdapter]) {
      vi.spyOn(
        adapterClass.prototype as { connect(credentials?: unknown): Promise<void> },
        'connect'
      ).mockImplementation(async function (this: unknown, connect?: unknown) {
        connected.push({ adapter: this, connect })
      })
    }
  })

  afterEach(() => {
    config.channelReaderHandoffToken = savedToken
    vi.restoreAllMocks()
  })

  it.each([
    ['a mixed set', MIXED_SET],
    ['an email channel without a password first', [email('a', 'u-a'), email('b', 'u-b', 'p-b')]],
    ['an empty set', []],
  ])('has the same keys, connect arguments, routes and log conditions: %s', async (_, entries) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reader = new ChannelReader({
      rpcClient: new RPCClient(MCP_HOST_BASE_URL),
      notificationDeliveryClient: null,
      channels: entries.map(({ channel }) => channel),
    })
    await reader.initializeAdapters(credentialsOf(entries))
    const built = reader as unknown as ReaderInternals
    const planned = plan(...entries)

    const keyOf = new Map([...built.adapters].map(([key, adapter]) => [adapter as unknown, key]))
    expect(planned.adapters.map(({ key, connect }) => ({ key, connect }))).toStrictEqual(
      connected.map(({ adapter, connect }) => ({ key: keyOf.get(adapter), connect }))
    )
    expect(planned.defaultKeys).toEqual(built.defaultAdapterKeyByChannelType)
    expect(
      new Map(
        planned.adapters.flatMap(({ key, channelType, channels }) =>
          channels.map(channel => [`${channelType}:${channel.namespace}/${channel.name}`, key])
        )
      )
    ).toEqual(built.adapterKeysByCommunicationChannel)

    const { slack: slackChannels, teams: teamsChannels } = planned.channelCounts
    const tokenMissing = error.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.includes('handoff_token_missing'))
      .map(line => JSON.parse(line))
    expect(tokenMissing).toEqual(
      slackChannels + teamsChannels > 0
        ? [{ level: 'error', msg: 'handoff_token_missing', slackChannels, teamsChannels }]
        : []
    )
    const conflict = planned.emailCredentialConflict
    const conflictLines = warn.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.includes('different credentialsSecretRef for email'))
    expect(conflictLines).toHaveLength(conflict ? 1 : 0)
    if (conflict) {
      expect(conflictLines[0]).toContain(`using ${conflict.used}'s token`)
      expect(conflictLines[0]).toContain(`(losers: ${conflict.ignored.join(', ')})`)
    }
  })
})

describe('adapterPlansEqual', () => {
  const tg = telegram('tg-a', 'fixture-tg', ['100'])
  const mail = email('mail-a', 'fixture-user', 'fixture-password')
  const sl = slack('sl-a', 'fixture-sl', ['C1'])
  const ms = teams('ms-a', {
    conversations: [
      ['19:a', SERVICE_URL_AMER],
      ['19:b', SERVICE_URL_EMEA],
    ],
  })
  const otherHost = (source: Entry): Entry => ({
    ...source,
    channel: {
      ...source.channel,
      spec: { ...source.channel.spec, hostRef: 'host-b' },
    },
  })

  it('is equal for two empty sets', () => {
    expect(adapterPlansEqual(plan(), plan())).toBe(true)
    expect(adapterPlansEqual(plan(), plan(sl))).toBe(false)
    expect(adapterPlansEqual(plan(sl), plan())).toBe(false)
  })

  it('is equal when only conversations, users, titles or reply settings change', () => {
    const changed = plan(
      telegram('tg-a', 'fixture-tg', ['100', '200']),
      mail,
      entry(
        'sl-a',
        {
          slackSettings: { workspaceId: 'T1', replyInThreads: false },
          slack: [
            { workspaceId: 'T1', channelId: 'C1', userIds: ['U1', 'U2'], title: 'renamed' },
            { workspaceId: 'T1', channelId: 'C2', userIds: ['U1'] },
          ],
        },
        { slackBotToken: 'fixture-sl' }
      ),
      entry(
        'ms-a',
        {
          ...ms.channel.spec,
          teams: ms.channel.spec.teams!.map(group => ({
            ...group,
            replyInThreads: false,
            confirmedAt: '2026-12-01T00:00:00.000Z',
          })),
        },
        ms.credentials
      )
    )
    expect(adapterPlansEqual(plan(tg, mail, sl, ms), changed)).toBe(true)
  })

  it('is equal when the same channels or service URLs come in another order', () => {
    const second = slack('sl-b', 'fixture-sl')
    const reorderedTeams = teams('ms-a', {
      conversations: [
        ['19:b', SERVICE_URL_EMEA],
        ['19:a', SERVICE_URL_AMER],
      ],
    })
    expect(
      adapterPlansEqual(plan(tg, mail, sl, second, ms), plan(reorderedTeams, second, mail, sl, tg))
    ).toBe(true)
  })

  it.each<[string, Entry[], Entry[]]>([
    ['Telegram bot token', [tg], [telegram('tg-a', 'fixture-tg-new', ['100'])]],
    ['Telegram first provider target', [tg], [otherHost(tg)]],
    ['Telegram provider targets', [tg], [tg, telegram('tg-b', 'fixture-tg')]],
    ['Slack bot token', [sl], [slack('sl-a', 'fixture-sl-new', ['C1'])]],
    ['Slack first provider target', [sl], [otherHost(sl)]],
    ['Slack provider targets', [sl], [sl, slack('sl-b', 'fixture-sl')]],
    ['Teams app id', [ms], [teams('ms-a', { appId: 'app-2' })]],
    ['Teams tenant', [teams('ms-a')], [teams('ms-a', { tenantId: 'tenant-2' })]],
    ['Teams secret', [teams('ms-a')], [teams('ms-a', { password: 'fixture-teams-secret-new' })]],
    ['Teams provider targets', [teams('ms-a')], [teams('ms-a'), teams('ms-b')]],
    [
      'Teams service URL of a conversation',
      [teams('ms-a', { conversations: [['19:a', SERVICE_URL_AMER]] })],
      [teams('ms-a', { conversations: [['19:a', SERVICE_URL_EMEA]] })],
    ],
    [
      'Teams conversation with a service URL',
      [teams('ms-a', { conversations: [['19:a', SERVICE_URL_AMER]] })],
      [ms],
    ],
    ['email user name', [mail], [email('mail-a', 'fixture-user-new', 'fixture-password')]],
    ['email password', [mail], [email('mail-a', 'fixture-user', 'fixture-password-new')]],
    ['credentials of a channel', [sl], [slack('sl-a', undefined, ['C1'])]],
    ['name of a channel', [sl], [slack('sl-renamed', 'fixture-sl', ['C1'])]],
    [
      'first channel by name of a group',
      [slack('sl-b', 'fixture-sl')],
      [slack('sl-a', 'fixture-sl'), slack('sl-b', 'fixture-sl')],
    ],
  ])('is not equal after a change of: %s', (_, before, after) => {
    expect(adapterPlansEqual(plan(...before), plan(...before))).toBe(true)
    expect(adapterPlansEqual(plan(...before), plan(...after))).toBe(false)
    expect(adapterPlansEqual(plan(...after), plan(...before))).toBe(false)
  })

  it('is not equal after a key change alone', () => {
    // Without a Host reference the connect arguments do not name the channel.
    const unbound = (name: string) =>
      entry(
        name,
        { hostRef: '', slackSettings: { workspaceId: 'T1' } },
        { slackBotToken: 'fixture-sl' }
      )
    const before = plan(unbound('sl-a'))
    const after = plan(unbound('sl-renamed'))
    expect(after.adapters.map(planned => planned.connect)).toEqual(
      before.adapters.map(planned => planned.connect)
    )
    expect(adapterPlansEqual(before, plan(unbound('sl-a')))).toBe(true)
    expect(adapterPlansEqual(before, after)).toBe(false)
  })

  it('is not equal when the provider targets of an adapter change places', () => {
    const before = plan(sl, slack('sl-b', 'fixture-sl'), slack('sl-c', 'fixture-sl'))
    const after = structuredClone(before)
    after.adapters[0]!.connect.providerTargets!.reverse()
    expect(after.adapters[0]!.connect.providerTargets).toHaveLength(3)
    expect(adapterPlansEqual(before, structuredClone(before))).toBe(true)
    expect(adapterPlansEqual(before, after)).toBe(false)
  })
})

describe('telegramChatsToDrop', () => {
  it('returns the chats that left their adapter', () => {
    const before = plan(
      telegram('tg-a', 'fixture-tg-1', ['100', '101']),
      telegram('tg-b', 'fixture-tg-1', ['102']),
      telegram('tg-c', 'fixture-tg-2', ['200'])
    )
    const after = plan(
      telegram('tg-a', 'fixture-tg-1', ['100', '103']),
      telegram('tg-b', 'fixture-tg-1', []),
      telegram('tg-c', 'fixture-tg-2', ['200'])
    )
    expect(telegramChatsToDrop(before, after)).toEqual(
      new Map([['telegram:channels/tg-a', ['101', '102']]])
    )
  })

  it('keeps a chat that moves between two channels of one adapter', () => {
    const before = plan(
      telegram('tg-a', 'fixture-tg', ['100', '101']),
      telegram('tg-b', 'fixture-tg', [])
    )
    const after = plan(telegram('tg-a', 'fixture-tg', []), telegram('tg-b', 'fixture-tg', ['100']))
    expect(telegramChatsToDrop(before, after)).toEqual(
      new Map([['telegram:channels/tg-a', ['101']]])
    )
  })
})
