import { describe, expect, it } from 'vitest'
import {
  type ChannelAccessState,
  type StoredChannelAccess,
  accessAfterAcceptedSave,
  buildAccessChange,
  changeAccessAgent,
  giveAccessToSubject,
  hasAccessEdits,
  opensAgentToEveryone,
  resetChannelAccess,
  startAccessList,
  storedChannelAccess,
} from '../communicationChannelAccess'
import {
  buildCommunicationChannelSpec,
  communicationChannelInitialTab,
  createCommunicationChannelDraft,
  hasSlackConfig,
  hasSlackProviderConfig,
  hasSlackSpecConfig,
} from '../communicationChannelEdit'
import type { CommunicationChannelItem } from '../communicationChannels'

function channel(overrides: CommunicationChannelItem): CommunicationChannelItem {
  return {
    metadata: { name: 'channel-a', namespace: 'channels' },
    spec: {
      hostRef: 'chatllm',
      access: { users: [], teams: [] },
    },
    ...overrides,
  }
}

const ACCESS: StoredChannelAccess = {
  hostRef: 'chatllm',
  mode: 'members',
  users: [],
  teams: [],
}

describe('communication channel edit helpers', () => {
  it('selects Slack when only Slack has real config', () => {
    const item = channel({
      spec: {
        hostRef: 'chatllm',
        telegramSettings: { replyOnlyWhenMentioned: false },
        slackSettings: {
          botHandle: 'Eventfire Test App',
          replyOnlyWhenMentioned: false,
        },
      },
    })

    expect(communicationChannelInitialTab(item)).toBe('slack')
  })

  it('selects Teams when Teams has real config and other providers only have defaults', () => {
    const item = channel({
      spec: {
        hostRef: 'chatllm',
        telegramSettings: { replyOnlyWhenMentioned: false },
        slackSettings: { replyOnlyWhenMentioned: false, replyInThreads: false },
        teamsSettings: {
          appName: 'evenfire',
          appId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
          tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
          replyOnlyWhenMentioned: true,
        },
      },
    })

    expect(communicationChannelInitialTab(item)).toBe('teams')
  })

  it('hydrates Telegram bot handle from the legacy annotation fallback', () => {
    const draft = createCommunicationChannelDraft(
      channel({
        metadata: {
          name: 'telegram-only',
          namespace: 'channels',
          annotations: { 'clerum.io/bot-username': 'legacy_bot' },
        },
        spec: {
          hostRef: 'chatllm',
          telegramSettings: { replyOnlyWhenMentioned: false },
        },
      })
    )

    expect(draft.telegramBotHandle).toBe('legacy_bot')
  })

  it('keeps the Slack label annotation out of the Slack provider gate and the saved spec', () => {
    // An annotation-only bot handle is not a Slack provider: the Request URL, the
    // app manifest and the saved spec all ignore it.
    // The field it fills and the tab the page opens on still honour it, so this
    // pins the split rather than the exclusion alone.
    const item = channel({
      metadata: {
        name: 'label-only',
        namespace: 'channels',
        annotations: { 'clerum.io/slack-bot-label': 'Evenfire' },
      },
      spec: { hostRef: 'chatllm', access: { users: [], teams: [] } },
    })
    const draft = createCommunicationChannelDraft(item)

    expect(draft.slackBotHandle).toBe('Evenfire')
    expect(draft.slackBotHandleFromAnnotation).toBe(true)
    expect(hasSlackProviderConfig(draft)).toBe(false)
    expect(communicationChannelInitialTab(item)).toBe('slack')
    expect(buildCommunicationChannelSpec(draft, ACCESS)).toEqual({
      hostRef: 'chatllm',
      access: { mode: 'members', users: [], teams: [] },
    })
  })

  it('saves a Telegram channel that carries a Slack label without Slack settings', () => {
    // Writing slackSettings from the label would make control-api count this
    // Telegram channel as a Slack channel.
    const draft = createCommunicationChannelDraft(
      channel({
        metadata: {
          name: 'telegram-labelled',
          namespace: 'channels',
          annotations: { 'clerum.io/slack-bot-label': 'Evenfire' },
        },
        spec: {
          hostRef: 'chatllm',
          access: { users: [], teams: [] },
          telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: false },
        },
      })
    )

    expect(draft.slackBotHandle).toBe('Evenfire')
    const spec = buildCommunicationChannelSpec(draft, ACCESS)
    // Witness: the spec was built with the Telegram provider.
    expect(spec.hostRef).toBe('chatllm')
    expect(spec.access).toEqual({ mode: 'members', users: [], teams: [] })
    expect(spec.telegram).toEqual([])
    expect(spec.telegramSettings?.botHandle).toBe('@ops_bot')
    expect(spec).not.toHaveProperty('slack')
    expect(spec).not.toHaveProperty('slackSettings')
  })

  it('carries a stored Slack list untouched and never reads it as a Slack provider', () => {
    const group = { channelId: 'C1', workspaceId: 'T1', userIds: ['U1'] }
    const item = channel({
      metadata: {
        name: 'slack-groups',
        namespace: 'channels',
        annotations: { 'clerum.io/slack-bot-label': 'Evenfire' },
      },
      spec: { hostRef: 'chatllm', slack: [group], teamsSettings: { appName: 'evenfire' } },
    })
    const draft = createCommunicationChannelDraft(item)

    expect(hasSlackConfig({ ...draft, slackBotHandle: '' })).toBe(false)
    expect(hasSlackProviderConfig(draft)).toBe(false)
    expect(hasSlackSpecConfig(draft)).toBe(false)
    const spec = buildCommunicationChannelSpec(draft, ACCESS)
    expect(spec.slack).toEqual([group])
    expect(spec).not.toHaveProperty('slackSettings')
    // Witness: the same channel is a Slack one as soon as it stores a workspace.
    const withWorkspace = { ...draft, slackWorkspaceId: 'T1' }
    expect(hasSlackConfig({ ...withWorkspace, slackBotHandle: '' })).toBe(true)
    expect(buildCommunicationChannelSpec(withWorkspace, ACCESS)).toMatchObject({
      slack: [group],
      slackSettings: { workspaceId: 'T1' },
    })
  })

  it('opens the tab of the configured provider, not of a leftover Slack list', () => {
    const spec = {
      hostRef: 'chatllm',
      slack: [{ channelId: 'C1', workspaceId: 'T1', userIds: ['U1'] }],
      teamsSettings: { appName: 'evenfire' },
    }

    expect(communicationChannelInitialTab(channel({ spec }))).toBe('teams')
    expect(
      communicationChannelInitialTab(
        channel({ spec: { ...spec, slackSettings: { workspaceId: 'T1' } } })
      )
    ).toBe('slack')
  })

  it('a Slack provider keeps a label-only handle in the saved spec', () => {
    const label = { 'clerum.io/slack-bot-label': 'Evenfire' }

    // A stored workspace id and the label.
    const withWorkspace = createCommunicationChannelDraft(
      channel({
        metadata: { name: 'slack-workspace', namespace: 'channels', annotations: label },
        spec: { hostRef: 'chatllm', slackSettings: { workspaceId: 'T1' } },
      })
    )
    expect(withWorkspace.slackBotHandleFromAnnotation).toBe(true)
    expect(hasSlackProviderConfig(withWorkspace)).toBe(true)
    const workspaceSpec = buildCommunicationChannelSpec(withWorkspace, ACCESS)
    expect(workspaceSpec.slackSettings?.botHandle).toBe('Evenfire')
    expect(workspaceSpec.slackSettings?.workspaceId).toBe('T1')

    // The label draft once the operator typed into the App Name field, which
    // clears the annotation flag.
    const labelOnly = createCommunicationChannelDraft(
      channel({
        metadata: { name: 'label-only', namespace: 'channels', annotations: label },
        spec: { hostRef: 'chatllm' },
      })
    )
    const typed = { ...labelOnly, slackBotHandleFromAnnotation: false }
    expect(hasSlackProviderConfig(typed)).toBe(true)
    expect(buildCommunicationChannelSpec(typed, ACCESS).slackSettings?.botHandle).toBe('Evenfire')
  })

  it('counts a Slack bot handle that came from the spec, not the annotation', () => {
    const draft = createCommunicationChannelDraft(
      channel({
        metadata: {
          name: 'slack-channel',
          namespace: 'channels',
          annotations: { 'clerum.io/slack-bot-label': 'Stale Label' },
        },
        spec: { hostRef: 'chatllm', slackSettings: { botHandle: 'Evenfire' } },
      })
    )

    expect(draft.slackBotHandle).toBe('Evenfire')
    expect(draft.slackBotHandleFromAnnotation).toBe(false)
    expect(hasSlackProviderConfig(draft)).toBe(true)
    expect(buildCommunicationChannelSpec(draft, ACCESS).slackSettings?.botHandle).toBe('Evenfire')
  })

  it('keeps the Slack settings of a label-seeded channel whose spec carries them (R3-M2)', () => {
    // control-api counts a channel with any Slack setting as Slack. Dropping the
    // settings on save removed its Slack provider and lost every flag toggled
    // on it. The Request URL gate still ignores the annotation.
    const draft = createCommunicationChannelDraft(
      channel({
        metadata: {
          name: 'slack-legacy',
          namespace: 'channels',
          annotations: { 'clerum.io/slack-bot-label': 'Evenfire' },
        },
        spec: {
          hostRef: 'chatllm',
          slackSettings: { replyOnlyWhenMentioned: true, replyInThreads: true },
        },
      })
    )

    expect(draft.slackBotHandleFromAnnotation).toBe(true)
    expect(draft.slackSettingsPersisted).toBe(true)
    expect(hasSlackSpecConfig(draft)).toBe(true)
    expect(hasSlackProviderConfig(draft)).toBe(false)
    const spec = buildCommunicationChannelSpec(draft, ACCESS)
    expect(spec).not.toHaveProperty('slack')
    expect(spec.slackSettings).toEqual({
      botHandle: 'Evenfire',
      replyOnlyWhenMentioned: true,
      replyInThreads: true,
    })
  })

  it('treats an empty slackSettings object as no Slack settings, as control-api does', () => {
    const draft = createCommunicationChannelDraft(
      channel({
        metadata: {
          name: 'slack-empty-settings',
          namespace: 'channels',
          annotations: { 'clerum.io/slack-bot-label': 'Evenfire' },
        },
        spec: { hostRef: 'chatllm', slackSettings: {} },
      })
    )

    // Witness: the label reached the draft.
    expect(draft.slackBotHandle).toBe('Evenfire')
    expect(draft.slackSettingsPersisted).toBe(false)
    expect(hasSlackSpecConfig(draft)).toBe(false)
    expect(buildCommunicationChannelSpec(draft, ACCESS)).toEqual({
      hostRef: 'chatllm',
      access: { mode: 'members', users: [], teams: [] },
    })
  })

  it('omits inactive provider settings from the saved spec', () => {
    const spec = buildCommunicationChannelSpec(
      {
        email: [],
        slack: [],
        slackBotHandle: 'Eventfire Test App',
        slackReplyOnlyWhenMentioned: false,
        slackReplyInThreads: false,
        slackReadableExternalBots: [],
        slackSettingsPersisted: false,
        slackWorkspaceId: '',
        teams: [],
        teamsAppName: '',
        teamsAppId: '',
        teamsTenantId: '',
        teamsReplyOnlyWhenMentioned: false,
        telegram: [],
        telegramBotHandle: '',
        telegramReplyOnlyWhenMentioned: false,
      },
      { ...ACCESS, hostRef: ' chatllm ', users: ['user-1'] }
    )

    expect(spec).toEqual({
      hostRef: 'chatllm',
      access: {
        mode: 'members',
        users: ['user-1'],
        teams: [],
      },
      slackSettings: {
        botHandle: 'Eventfire Test App',
        replyOnlyWhenMentioned: false,
        replyInThreads: false,
      },
    })
  })

  it('does not save providers that only have default boolean settings', () => {
    const spec = buildCommunicationChannelSpec(
      {
        email: [],
        slack: [],
        slackBotHandle: '',
        slackReplyOnlyWhenMentioned: true,
        slackReplyInThreads: true,
        slackReadableExternalBots: [],
        slackSettingsPersisted: false,
        slackWorkspaceId: '',
        teams: [],
        teamsAppName: '',
        teamsAppId: '',
        teamsTenantId: '',
        teamsReplyOnlyWhenMentioned: true,
        telegram: [],
        telegramBotHandle: '',
        telegramReplyOnlyWhenMentioned: true,
      },
      { ...ACCESS, users: ['user-1'] }
    )

    expect(spec).toEqual({
      hostRef: 'chatllm',
      access: {
        mode: 'members',
        users: ['user-1'],
        teams: [],
      },
    })
  })
})

describe('spec fields the edit page does not model', () => {
  // The edit page has no email controls, but the save is a full-spec PUT and
  // control-api preserves only credentialsSecretRef. So anything the draft drops
  // is deleted from the CR. Opening an email-backed channel and saving an
  // unrelated change used to delete spec.email and stop the inbox being polled,
  // with no error and nothing in the diff the operator looked at. See #386.
  const emailGroups = [{ channelId: 'INBOX', emails: ['someone@example.com'] }]

  it('round-trips spec.email through the draft untouched', () => {
    const item: CommunicationChannelItem = channel({
      spec: {
        hostRef: 'agent-a',
        access: { users: [], teams: [] },
        email: emailGroups,
        telegram: [{ channelId: '424242', chatType: 'private' }],
        telegramSettings: { botHandle: '@bot', replyOnlyWhenMentioned: true },
      },
    })

    const spec = buildCommunicationChannelSpec(createCommunicationChannelDraft(item), ACCESS)

    expect(spec.email).toEqual(emailGroups)
  })

  it('does not invent an empty email array on a channel that never had one', () => {
    // An empty array is not the same as absent: channel-reader guards on
    // `spec.email?.length`, and writing `email: []` onto every channel is what
    // put the provider arrays in that state in the first place.
    const item: CommunicationChannelItem = channel({
      spec: {
        hostRef: 'agent-a',
        access: { users: [], teams: [] },
        telegram: [{ channelId: '424242', chatType: 'private' }],
        telegramSettings: { botHandle: '@bot', replyOnlyWhenMentioned: true },
      },
    })

    const spec = buildCommunicationChannelSpec(createCommunicationChannelDraft(item), ACCESS)

    expect('email' in spec).toBe(false)
  })

  it('keeps email when the modelled providers are edited around it', () => {
    const item: CommunicationChannelItem = channel({
      spec: {
        hostRef: 'agent-a',
        access: { users: [], teams: [] },
        email: emailGroups,
        telegram: [{ channelId: '424242', chatType: 'private' }],
        telegramSettings: { botHandle: '@old', replyOnlyWhenMentioned: true },
      },
    })

    const draft = createCommunicationChannelDraft(item)
    const spec = buildCommunicationChannelSpec({ ...draft, telegramBotHandle: '@new' }, ACCESS)

    expect(spec.telegramSettings?.botHandle).toBe('@new')
    expect(spec.email).toEqual(emailGroups)
  })
})

describe('the access of a save', () => {
  const HOLDERS = { users: ['u1', 'u2'], teams: ['t1'] }
  const list = (users: string[]): StoredChannelAccess => ({ ...ACCESS, users, teams: ['t1'] })
  const open = (users: string[]): StoredChannelAccess => ({ ...list(users), mode: 'workspace' })
  const startIn = (state: ChannelAccessState) =>
    startAccessList({ ...state, mode: 'members' }, HOLDERS)

  it('reads a missing or unknown mode as a list', () => {
    const access = { users: ['u1'], teams: [] }
    const read = (mode?: string) =>
      storedChannelAccess({ spec: { access: { ...access, mode } } } as CommunicationChannelItem)
    expect(read().mode).toBe('members')
    expect(read('other').mode).toBe('members')
    expect(read('workspace').mode).toBe('workspace')
  })

  it.each<{
    edit: string
    from: StoredChannelAccess
    change: (state: ChannelAccessState) => ChannelAccessState
    access: object | undefined
    grants?: string[]
    stored: Partial<StoredChannelAccess>
    event: boolean
  }>([
    {
      edit: 'nothing',
      from: list(['u1']),
      change: state => state,
      access: undefined,
      stored: list(['u1']),
      event: false,
    },
    {
      edit: 'the same list in another order',
      from: list(['u1', 'u2']),
      change: state => ({ ...state, users: ['u2', 'u1'] }),
      access: undefined,
      stored: list(['u1', 'u2']),
      event: false,
    },
    {
      edit: 'the list',
      from: list(['u1']),
      change: state => ({ ...state, users: [] }),
      access: { mode: 'members', users: [], teams: ['t1'] },
      stored: list([]),
      event: false,
    },
    {
      edit: 'a mark only',
      from: list(['u9']),
      change: state => giveAccessToSubject(state, 'user', 'u9'),
      access: { mode: 'members', users: ['u9'], teams: ['t1'] },
      grants: ['u9'],
      stored: list(['u9']),
      event: false,
    },
    {
      edit: 'opening a list channel, with a mark left from the list',
      from: list(['u9']),
      change: state => ({ ...giveAccessToSubject(state, 'user', 'u9'), mode: 'workspace' }),
      access: { mode: 'workspace' },
      stored: open(['u9']),
      event: true,
    },
    {
      edit: 'moving an open channel to another agent',
      from: open(['u1']),
      change: state => changeAccessAgent(state, 'other'),
      access: { mode: 'workspace' },
      stored: { hostRef: 'other', mode: 'workspace', users: [], teams: [] },
      event: true,
    },
    {
      edit: 'restricting an open channel that still stores a list',
      from: open(['u9']),
      change: startIn,
      access: { mode: 'members', ...HOLDERS },
      stored: { ...ACCESS, ...HOLDERS },
      event: false,
    },
    {
      edit: 'opening, another agent and back',
      from: list(['u1']),
      change: state =>
        changeAccessAgent(changeAccessAgent({ ...state, mode: 'workspace' }, 'other'), 'chatllm'),
      access: { mode: 'workspace' },
      stored: open(['u1']),
      event: true,
    },
  ])('edit: $edit', ({ from, change, access, grants, stored, event }) => {
    const state = change(resetChannelAccess(from, false))
    expect(hasAccessEdits(state)).toBe(access !== undefined)
    expect(buildAccessChange(state)).toEqual(
      access === undefined
        ? {}
        : { base: from, access, ...(grants ? { grantUsers: grants, grantTeams: [] } : {}) }
    )
    expect(accessAfterAcceptedSave(state)).toEqual(stored)
    expect(opensAgentToEveryone(state)).toBe(event)
  })
})
