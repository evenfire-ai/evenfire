import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../src/handoffServer'
import { ChannelReader } from '../src/main'
import type { ProgressStreamOptions } from '../src/progressClient'
import { adapterTestChannel } from '../src/testSupport/channelAdapterBinding'
import type { CommunicationChannelCRD } from '../src/types'
import {
  type FakeAdapter,
  connectCalls,
  disconnectCalls,
  fireWatch,
  gate,
  internals,
  loopDriver,
  makeResolver,
  makeRpc,
  ownSecret,
  resetState,
  secretReads,
  state,
  telegramMessage,
  until,
  useProductionConfig,
} from './readerHarness'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const streams = vi.hoisted(() => [] as ProgressStreamOptions[])
vi.mock('../src/progressClient', () => ({
  createProgressStream: (options: ProgressStreamOptions) => {
    streams.push(options)
    return { close: vi.fn(), steps: [] }
  },
}))
vi.mock('../src/k8sClient', async () => (await import('./readerHarness')).fakeWatcherModule())
vi.mock('../src/channels', async () => (await import('./readerHarness')).fakeChannelsModule())

/*
 * A CommunicationChannel change that asks for the connections the reader already
 * has is applied to the running adapters: none is disconnected or connected, no
 * queue is drained, and the routes answer for the new set. Any other change
 * swaps the adapters.
 */

let restoreConfig: () => void
let output: string[]

beforeEach(() => {
  resetState()
  streams.length = 0
  output = []
  restoreConfig = useProductionConfig()
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      output.push(args.map(String).join(' '))
    })
  }
})

afterEach(() => {
  vi.useRealTimers()
  restoreConfig()
  vi.restoreAllMocks()
})

type Spec = CommunicationChannelCRD['spec']
type Medium = FakeAdapter['channelType']

function channelOf(medium: Medium, name: string, spec: Partial<Spec> = {}) {
  return adapterTestChannel(medium, name, {
    spec: { credentialsSecretRef: { name: ownSecret(name) }, ...spec },
  })
}

const telegramChat = (channelId: string, userIds = ['111']) => ({
  channelId,
  chatType: 'private' as const,
  userIds,
})
const slackGroup = (channelId: string) => ({ channelId, workspaceId: 'T1', userIds: ['U1'] })
const teamsGroup = (channelId: string, serviceUrl?: string) => ({
  channelId,
  tenantId: 'tenant-1',
  userIds: ['teams-user-1'],
  ...(serviceUrl ? { serviceUrl } : {}),
})

const TG = channelOf('telegram', 'tg', { telegram: [telegramChat('chat-tg')] })
const MAIL = channelOf('email', 'mail')
const SL = channelOf('slack', 'sl', { slack: [slackGroup('C0OLD')] })
const MS = channelOf('teams', 'ms', {
  teams: [teamsGroup('19:ms@thread.v2', 'https://smba.example/amer/')],
})

const withSpec = (channel: CommunicationChannelCRD, spec: Partial<Spec>) => ({
  ...channel,
  spec: { ...channel.spec, ...spec },
})

/** Who may use the channel, as control-api writes it; the reader's spec type has no such field. */
type Access = { mode: 'workspace' | 'members'; users: string[]; teams: string[] }
const withAccess = (channel: CommunicationChannelCRD, access: Access) =>
  withSpec(channel, { access } as Partial<Spec>)

function lines(msg: string): Array<Record<string, unknown>> {
  return output
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(entry => entry.msg === msg)
}

/** A reader in its polling loop on `view`, every Secret granted unless the test said otherwise. */
async function running(view: CommunicationChannelCRD[], rpc = makeRpc()) {
  state.view = view
  for (const { name } of view) {
    if (!state.secrets.has(ownSecret(name))) state.secrets.set(ownSecret(name), 'granted')
  }
  const reader = new ChannelReader({
    rpcClient: rpc as never,
    credentialsResolver: makeResolver(),
  })
  const loop = loopDriver(reader)
  await loop.start()
  const before = new Map(internals(reader).adapters)
  const connects = connectCalls()
  expect(connects).toBe(before.size)
  return { reader, loop, rpc, before, connects }
}

type Running = Awaited<ReturnType<typeof running>>

function expectKept({ reader, before, connects }: Running, changes = 1): void {
  const adapters = internals(reader).adapters
  expect([...adapters.keys()]).toEqual([...before.keys()])
  for (const [key, adapter] of adapters) expect(adapter).toBe(before.get(key))
  expect(connectCalls()).toBe(connects)
  expect(disconnectCalls()).toBe(0)
  expect(lines('adapter_set_unchanged')).toHaveLength(changes)
}

function expectSwapped({ reader, before }: Running): void {
  const adapters = internals(reader).adapters
  expect([...adapters.keys()]).toEqual([...before.keys()])
  for (const [key, adapter] of adapters) {
    expect(adapter).not.toBe(before.get(key))
    expect(adapter.connect).toHaveBeenCalledTimes(1)
    expect(adapter.canDeliver()).toBe(true)
  }
  for (const adapter of before.values()) expect(adapter.disconnect).toHaveBeenCalledTimes(1)
  expect(lines('adapter_set_unchanged')).toEqual([])
}

const target = (communicationChannelName: string) => ({
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName,
})

let handoffSeq = 0
function slackHandoff(channel: string, providerChannelId: string): SlackMessageHandoff {
  handoffSeq += 1
  return {
    kind: 'slack.message',
    mentionedTargetBot: true,
    content: `slack message ${handoffSeq}`,
    providerUserId: 'U1',
    providerWorkspaceId: 'T1',
    providerChannelId,
    providerEventId: `slack:T1:${providerChannelId}:Ev${handoffSeq}`,
    providerMessageTs: `1700.${1000 + handoffSeq}`,
    slackEventKind: 'event_callback',
    providerTarget: target(channel),
  }
}

function teamsHandoff(channel: string, conversation: string): TeamsMessageHandoff {
  handoffSeq += 1
  return {
    kind: 'teams.message',
    content: `teams message ${handoffSeq}`,
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: conversation,
    providerConversationId: conversation,
    providerChannelType: 'personal',
    providerEventId: `teams:tenant-1:${channel}:activity-${handoffSeq}`,
    providerMessageId: `activity-${handoffSeq}`,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: target(channel),
  }
}

describe('a channel change that needs no other connection', () => {
  it.each<[string, (view: CommunicationChannelCRD[]) => CommunicationChannelCRD[]]>([
    [
      'a Slack association is added',
      ([tg, mail, sl, ms]) => [
        tg!,
        mail!,
        withSpec(sl!, { slack: [...sl!.spec.slack!, slackGroup('C0NEW')] }),
        ms!,
      ],
    ],
    [
      'a Slack association is confirmed again with another title',
      ([tg, mail, sl, ms]) => [
        tg!,
        mail!,
        withSpec(sl!, {
          slack: [
            { ...sl!.spec.slack![0]!, title: 'general', confirmedAt: '2026-12-01T00:00:00.000Z' },
          ],
        }),
        ms!,
      ],
    ],
    [
      'a stored Slack entry has no stable channel id',
      ([tg, mail, sl, ms]) => [tg!, mail!, withSpec(sl!, { slack: [slackGroup('#general')] }), ms!],
    ],
    [
      'the Slack thread setting changes',
      ([tg, mail, sl, ms]) => [
        tg!,
        mail!,
        withSpec(sl!, { slackSettings: { workspaceId: 'T1', replyInThreads: true } }),
        ms!,
      ],
    ],
    [
      'a Teams conversation without a service URL is added',
      ([tg, mail, sl, ms]) => [
        tg!,
        mail!,
        sl!,
        withSpec(ms!, { teams: [...ms!.spec.teams!, teamsGroup('19:new@thread.v2')] }),
      ],
    ],
    [
      'the users of a Telegram chat change',
      ([tg, ...rest]) => [withSpec(tg!, { telegram: [telegramChat('chat-tg', ['222'])] }), ...rest],
    ],
    [
      'an email sender is added',
      ([tg, mail, ...rest]) => [
        tg!,
        withSpec(mail!, {
          email: [{ channelId: 'INBOX', emails: ['a@example.com', 'b@example.com'] }],
        }),
        ...rest,
      ],
    ],
  ])('keeps every adapter when %s', async (_, edit) => {
    const world = await running([TG, MAIL, SL, MS])
    expect(world.before.size).toBe(4)
    const next = edit([TG, MAIL, SL, MS])

    fireWatch(next)
    await world.loop.cycle()

    expect(world.loop.outcomes).toEqual([{ ok: true }])
    expectKept(world)
    expect(internals(world.reader).channels).toEqual(next)
    expect(lines('adapter_set_unchanged')).toEqual([
      { level: 'info', msg: 'adapter_set_unchanged', communicationChannels: 4, adapters: 4 },
    ])
    await world.loop.end()
  })

  it('polls a Telegram chat that was added', async () => {
    const world = await running([TG])
    const adapter = world.before.get('telegram:channels/tg')!
    const next = withSpec(TG, { telegram: [telegramChat('chat-tg'), telegramChat('chat-new')] })
    const message = telegramMessage(TG, 'm-new')
    state.pendingMessages.set('chat-new', [
      {
        ...message,
        channelId: 'chat-new',
        providerIdentity: { ...message.providerIdentity!, providerChannelId: 'chat-new' },
      },
    ])

    fireWatch([next])
    await world.loop.cycle()
    await world.reader.flushConversationQueues()

    expectKept(world)
    expect(adapter.sendMessage.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['chat-new', 'fixture reply'],
    ])
    await world.loop.end()
  })

  it('claims workflow approvals for the conversations of the new set', async () => {
    const world = await running([TG, MS])
    const claims = () =>
      (
        world.reader as unknown as {
          notificationPollTargets: Array<{
            adapter: FakeAdapter
            claim: {
              medium: string
              providerChannelIds: string[]
              communicationChannelRef?: string
            }
          }>
        }
      ).notificationPollTargets.map(({ adapter, claim }) => ({ adapter, ...claim }))
    const telegram = world.before.get('telegram:channels/tg')!
    const teams = world.before.get('teams:channels/ms')!
    expect(claims()).toMatchObject([
      { medium: 'telegram', providerChannelIds: ['chat-tg'] },
      {
        medium: 'teams',
        providerChannelIds: [],
        communicationChannelRef: 'channels/ms',
      },
    ])

    fireWatch([withSpec(TG, { telegram: [telegramChat('chat-tg'), telegramChat('chat-new')] }), MS])
    await world.loop.cycle()

    expectKept(world)
    const after = claims()
    expect(after.map(claim => claim.providerChannelIds)).toEqual([['chat-tg', 'chat-new'], []])
    expect(after[1]).toMatchObject({ communicationChannelRef: 'channels/ms' })
    expect(after[0]!.adapter).toBe(telegram)
    expect(after[1]!.adapter).toBe(teams)
    await world.loop.end()
  })

  it('forgets only the Telegram chat that was removed', async () => {
    const both = withSpec(TG, { telegram: [telegramChat('chat-tg'), telegramChat('chat-old')] })
    const world = await running([both])
    const adapter = world.before.get('telegram:channels/tg')!
    // A chat a verification primed: the adapter knows it and no channel lists it yet.
    adapter.chats.add('chat-primed')
    expect([...adapter.chats].sort()).toEqual(['chat-old', 'chat-primed', 'chat-tg'])

    fireWatch([TG])
    await world.loop.cycle()

    expectKept(world)
    expect(adapter.dropChats.mock.calls.map(([chats]) => [...chats])).toEqual([['chat-old']])
    expect([...adapter.chats].sort()).toEqual(['chat-primed', 'chat-tg'])
    await world.loop.end()
  })

  it('accepts a hand-off of the new association during and after the change, without a wait', async () => {
    const world = await running([SL, MS])
    const slack = world.before.get('slack:channels/sl')!
    const teams = world.before.get('teams:channels/ms')!
    const next = [
      withSpec(SL, { slack: [...SL.spec.slack!, slackGroup('C0NEW')] }),
      withSpec(MS, { teams: [...MS.spec.teams!, teamsGroup('19:new@thread.v2')] }),
    ]
    const held = gate()
    state.heldSecrets.set(ownSecret('ms'), held.promise)
    fireWatch(next)
    const parked = world.loop.sleeps + 1
    world.loop.release()
    await until(() => secretReads(ownSecret('ms')) === 2, 'the pass to read the last Secret')

    await expect(world.reader.handleSlackHandoff(slackHandoff('sl', 'C0OLD'))).resolves.toEqual({
      ok: true,
    })
    await until(() => slack.sendMessage.mock.calls.length === 1, 'the answer during the pass')
    expect(lines('adapter_set_unchanged')).toEqual([])

    held.release()
    await world.loop.untilSleep(parked)
    expectKept(world)
    await expect(world.reader.handleSlackHandoff(slackHandoff('sl', 'C0NEW'))).resolves.toEqual({
      ok: true,
    })
    await expect(
      world.reader.handleTeamsHandoff(teamsHandoff('ms', '19:new@thread.v2'))
    ).resolves.toEqual({ ok: true })
    await world.reader.flushConversationQueues()
    expect(slack.sendMessage.mock.calls.map(([channelId]) => channelId)).toEqual(['C0OLD', 'C0NEW'])
    expect(teams.sendMessage.mock.calls.map(([channelId]) => channelId)).toEqual([
      '19:new@thread.v2',
    ])
    await world.loop.end()
  })

  it('lets a job that is running finish on its adapter', async () => {
    const held = gate()
    const rpc = makeRpc({
      authorizeProviderMessage: vi.fn(async () => {
        await held.promise
        return { authorized: true }
      }),
    })
    const world = await running([TG], rpc)
    const adapter = world.before.get('telegram:channels/tg')!
    state.pendingMessages.set('chat-tg', [telegramMessage(TG, 'm1')])
    await world.loop.cycle()
    await until(() => rpc.authorizeProviderMessage.mock.calls.length === 1, 'the job to start')

    fireWatch([withSpec(TG, { telegram: [telegramChat('chat-tg', ['111', '222'])] })])
    // A drain would wait for the held job, and this cycle with it.
    await world.loop.cycle()
    expectKept(world)
    expect(adapter.sendMessage).not.toHaveBeenCalled()

    held.release()
    await world.reader.flushConversationQueues()
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.sendMessage.mock.calls[0]!.slice(0, 2)).toEqual(['chat-tg', 'fixture reply'])
    await world.loop.end()
  })

  it('delivers the answer of a run that was in flight', async () => {
    const rpc = makeRpc({
      sendMessage: vi.fn(async () => ({ success: true, status: 'pending', taskId: 'task-1' })),
      getTaskResult: vi.fn(async () => ({
        success: true,
        status: 'completed' as const,
        response: 'the answer of the run',
      })),
    })
    const world = await running([SL], rpc)
    const slack = world.before.get('slack:channels/sl')!
    await world.reader.handleSlackHandoff(slackHandoff('sl', 'C0OLD'))
    await until(() => streams.length === 1, 'the run to open its stream')

    fireWatch([withSpec(SL, { slack: [...SL.spec.slack!, slackGroup('C0NEW')] })])
    await world.loop.cycle()
    expectKept(world)

    const texts = () => [
      ...slack.sendMessage.mock.calls.map(call => call[1]),
      ...slack.editMessage.mock.calls.map(call => call[2]),
    ]
    expect(texts()).not.toContain('the answer of the run')
    streams[0]!.onTerminal({ taskId: 'task-1', status: 'completed' })
    await until(() => texts().includes('the answer of the run'), 'the answer')
    await world.loop.end()
  })

  it('reports the missing hand-off token and the second email user again, and no credential', async () => {
    const second = channelOf('email', 'mail-two')
    const world = await running([MAIL, second, SL])
    const emailWarnings = () =>
      output.filter(line => line.includes('different credentialsSecretRef for email'))
    expect(lines('handoff_token_missing')).toHaveLength(1)
    expect(emailWarnings()).toHaveLength(1)

    fireWatch([
      MAIL,
      second,
      withSpec(SL, { slackSettings: { workspaceId: 'T1', replyInThreads: true } }),
    ])
    await world.loop.cycle()

    expectKept(world)
    expect(lines('handoff_token_missing')).toHaveLength(2)
    expect(lines('handoff_token_missing')[1]).toEqual(lines('handoff_token_missing')[0])
    expect(emailWarnings()).toHaveLength(2)
    expect(emailWarnings()[1]).toBe(emailWarnings()[0])
    expect(output.join('\n')).not.toMatch(/fixture-(telegram|slack|teams|email)-/)
    await world.loop.end()
  })

  it('logs a channel without an adapter once more for the new set', async () => {
    state.secrets.set(ownSecret('sl-bare'), 404)
    const bare = channelOf('slack', 'sl-bare')
    const world = await running([SL, bare])
    const refuse = async () =>
      expect(await world.reader.handleSlackHandoff(slackHandoff('sl-bare', 'C0BARE'))).toEqual({
        ok: false,
        status: 503,
        error: 'slack_adapter_unavailable',
      })
    await refuse()
    await refuse()
    expect(lines('channel_adapter_missing')).toHaveLength(1)

    fireWatch([SL, withSpec(bare, { slackSettings: { workspaceId: 'T2' } })])
    await world.loop.cycle()
    expectKept(world)
    await refuse()
    expect(lines('channel_adapter_missing')).toHaveLength(2)
    await world.loop.end()
  })
})

describe('a channel change that needs other connections', () => {
  it('swaps the adapters when a token changed with the channel', async () => {
    const world = await running([TG, SL])
    state.credentialVersions.set(ownSecret('tg'), 1)
    fireWatch([withSpec(TG, { telegram: [telegramChat('chat-tg', ['222'])] }), SL])
    await world.loop.cycle()
    expectSwapped(world)
    await world.loop.end()
  })

  it('swaps the adapters when a Teams conversation brings a service URL', async () => {
    const world = await running([MS])
    fireWatch([
      withSpec(MS, {
        teams: [...MS.spec.teams!, teamsGroup('19:new@thread.v2', 'https://smba.example/emea/')],
      }),
    ])
    await world.loop.cycle()
    expectSwapped(world)
    await world.loop.end()
  })

  it.each(['telegram:channels/tg', 'email', 'slack:channels/sl', 'teams:channels/ms'])(
    'swaps the adapters when %s lost its client',
    async key => {
      const world = await running([TG, MAIL, SL, MS])
      world.before.get(key)!.loseClient()
      fireWatch([withSpec(TG, { telegram: [telegramChat('chat-tg', ['222'])] }), MAIL, SL, MS])
      await world.loop.cycle()
      expect(world.loop.outcomes).toEqual([{ ok: true }])
      expectSwapped(world)
      await world.loop.end()
    }
  )

  it('fails on a channel that does not validate, and retries', async () => {
    const world = await running([TG, SL])
    const invalid = withSpec(TG, { telegram: [telegramChat('')] })
    fireWatch([invalid, SL])
    await world.loop.cycle()

    const [failed] = world.loop.outcomes
    expect(failed!.ok).toBe(false)
    expect(String((failed as { error: unknown }).error)).toContain('channelId cannot be empty')
    expect(internals(world.reader).needsRestart).toBe(true)
    expect(lines('adapter_set_unchanged')).toEqual([])
    for (const adapter of world.before.values()) {
      expect(adapter.disconnect).toHaveBeenCalledTimes(1)
    }

    // The set it ran before comes back: the adapters are connected again.
    fireWatch([TG, SL])
    await world.loop.cycle()
    expect(world.loop.outcomes[1]).toEqual({ ok: true })
    expectSwapped(world)
    await world.loop.end()
  })
})

describe('an edit of who may use a channel', () => {
  it.each<[string, Access, Access]>([
    [
      'the mode',
      { mode: 'workspace', users: [], teams: [] },
      { mode: 'members', users: [], teams: [] },
    ],
    [
      'the selected people',
      { mode: 'members', users: ['person-1', 'person-2'], teams: [] },
      { mode: 'members', users: ['person-2'], teams: [] },
    ],
    [
      'the teams',
      { mode: 'members', users: [], teams: ['team-1'] },
      { mode: 'members', users: [], teams: ['team-2'] },
    ],
  ])(
    'applies a change of %s to the next message and reconnects no bot',
    async (_, before, after) => {
      // The reader does not read the access: mcp-host answers for each message.
      let admitted = true
      const rpc = makeRpc({
        authorizeProviderMessage: vi.fn(async () =>
          admitted
            ? { authorized: true }
            : { authorized: false, reason: 'unresolved', noticeReason: 'missing_channel_grant' }
        ),
      })
      const wide = [TG, SL, MS].map(channel => withAccess(channel, before))
      const narrow = [TG, SL, MS].map(channel => withAccess(channel, after))
      const world = await running(wide, rpc)
      expect(world.before.size).toBe(3)
      const send = async () => {
        await expect(world.reader.handleSlackHandoff(slackHandoff('sl', 'C0OLD'))).resolves.toEqual(
          {
            ok: true,
          }
        )
        await world.reader.flushConversationQueues()
      }
      const expectRunningOn = (view: CommunicationChannelCRD[]) => {
        const { channels } = internals(world.reader)
        expect(channels).toHaveLength(view.length)
        view.forEach((channel, index) => expect(channels[index]).toBe(channel))
      }

      await send()
      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)

      fireWatch(narrow)
      admitted = false
      await world.loop.cycle()
      expectKept(world)
      expectRunningOn(narrow)
      await send()
      // Asked again, refused, and no run started.
      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)

      fireWatch(wide)
      admitted = true
      await world.loop.cycle()
      expectKept(world, 2)
      expectRunningOn(wide)
      await send()
      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(3)
      expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
      await world.loop.end()
    }
  )
})

describe('a stored list of Slack conversations', () => {
  it('starts no Slack adapter for a channel that has only the list', async () => {
    const listOnly: CommunicationChannelCRD = {
      name: 'old-list',
      namespace: 'channels',
      spec: {
        hostRef: 'test-host',
        credentialsSecretRef: { name: ownSecret('old-list') },
        slack: [slackGroup('C0LIST')],
      },
    }
    const world = await running([listOnly, SL])

    expect([...world.before.keys()]).toEqual(['slack:channels/sl'])
    // The pass read this channel's credentials too, so a token was there to connect with.
    expect(secretReads(ownSecret('old-list'))).toBe(1)
    await expect(
      world.reader.handleSlackHandoff(slackHandoff('old-list', 'C0LIST'))
    ).resolves.toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })
    await expect(world.reader.handleSlackHandoff(slackHandoff('sl', 'C0OLD'))).resolves.toEqual({
      ok: true,
    })
    await world.reader.flushConversationQueues()
    expect(world.rpc.sendMessage).toHaveBeenCalledTimes(1)
    await world.loop.end()
  })

  it('does not stop a channel with Slack settings when an entry is invalid', async () => {
    const invalid = withSpec(SL, { slack: [slackGroup('#general'), { channelId: '' }] })
    const world = await running([TG, invalid])

    expect([...world.before.keys()]).toEqual(['telegram:channels/tg', 'slack:channels/sl'])
    await expect(world.reader.handleSlackHandoff(slackHandoff('sl', 'C0ANY'))).resolves.toEqual({
      ok: true,
    })
    await world.reader.flushConversationQueues()
    const slack = world.before.get('slack:channels/sl')!
    expect(slack.sendMessage.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['C0ANY', 'fixture reply'],
    ])
    await world.loop.end()
  })

  it('does not find the Host of a hand-off that names none', async () => {
    const world = await running([SL])
    const named = slackHandoff('sl', 'C0OLD')
    await expect(
      world.reader.handleSlackHandoff({
        ...named,
        providerTarget: { ...named.providerTarget, hostRef: '' },
      })
    ).resolves.toEqual({ ok: false, status: 400, error: 'invalid_slack_message_handoff' })
    // The same hand-off with its Host is accepted, so only the Host was missing.
    await expect(world.reader.handleSlackHandoff(named)).resolves.toEqual({ ok: true })
    await world.reader.flushConversationQueues()
    expect(world.rpc.sendMessage).toHaveBeenCalledTimes(1)
    await world.loop.end()
  })
})
