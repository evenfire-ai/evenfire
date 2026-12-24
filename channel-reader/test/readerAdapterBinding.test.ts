import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../src/handoffServer'
import { ChannelReader, RESTART_QUEUE_DRAIN_TIMEOUT_MS } from '../src/main'
import { adapterTestChannel } from '../src/testSupport/channelAdapterBinding'
import type { CommunicationChannelCRD, Message } from '../src/types'
import {
  type FakeAdapter,
  bindDirect,
  channelNames,
  fireWatch,
  gate,
  internals,
  makeResolver,
  makeRpc,
  ownSecret,
  resetState,
  secretReads,
  state,
  telegramAdapterOf,
  telegramChannel,
  telegramMessage,
  tokenOf,
  until,
  useProductionConfig,
} from './readerHarness'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

vi.mock('../src/k8sClient', async () => (await import('./readerHarness')).fakeWatcherModule())
vi.mock('../src/channels', async () => (await import('./readerHarness')).fakeChannelsModule())

const S0 = ownSecret('c0')
const S1 = ownSecret('c1')

let restoreConfig: () => void
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  resetState()
  restoreConfig = useProductionConfig()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  restoreConfig()
  vi.restoreAllMocks()
})

function newReader(rpc = makeRpc()): ChannelReader {
  return new ChannelReader({
    rpcClient: rpc as never,
    credentialsResolver: makeResolver(),
  })
}

function warnings(): string[] {
  return warnSpy.mock.calls.map(([line]: unknown[]) => String(line))
}

/** The fields of every warning logged under `event`, in order. */
function warnedEvents(event: string): Array<Record<string, unknown>> {
  return warnings()
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(entry => entry.msg === event)
}

function missingAdapter(channelType: string, channel: string, adapterKeyBound = false) {
  return expect.objectContaining({
    level: 'warn',
    msg: 'channel_adapter_missing',
    channelType,
    communicationChannel: `channels/${channel}`,
    adapterKeyBound,
  })
}

type Lookups = {
  adapterForCommunicationChannelRef: (
    medium: string,
    channel: { namespace: string; name: string }
  ) => FakeAdapter | undefined
  adapterForChannel: (medium: string, channel: CommunicationChannelCRD) => FakeAdapter | undefined
  adapterForMessage: (message: Message) => FakeAdapter | undefined
  adapterForChannelType: (medium: string) => FakeAdapter | undefined
  rememberTeamsConversation: (...args: unknown[]) => void
}

function lookups(reader: ChannelReader): Lookups {
  return reader as unknown as Lookups
}

function slackChannel(name: string): CommunicationChannelCRD {
  return adapterTestChannel('slack', name, {
    spec: { credentialsSecretRef: { name: ownSecret(name) } },
  })
}

function teamsChannel(name: string): CommunicationChannelCRD {
  return adapterTestChannel('teams', name, {
    spec: { credentialsSecretRef: { name: ownSecret(name) } },
  })
}

let handoffSeq = 0
function slackHandoff(
  channel: string,
  overrides: Partial<SlackMessageHandoff> = {}
): SlackMessageHandoff {
  handoffSeq += 1
  return {
    kind: 'slack.message',
    mentionedTargetBot: false,
    content: `slack message ${handoffSeq}`,
    providerUserId: 'U1',
    providerWorkspaceId: 'T1',
    providerChannelId: `C-${channel}`,
    providerEventId: `slack:T1:C-${channel}:Ev${handoffSeq}`,
    providerMessageTs: `1700.${1000 + handoffSeq}`,
    slackEventKind: 'event_callback',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: channel,
    },
    ...overrides,
  }
}

function teamsHandoff(
  channel: string,
  overrides: Partial<TeamsMessageHandoff> = {}
): TeamsMessageHandoff {
  handoffSeq += 1
  return {
    kind: 'teams.message',
    content: `teams message ${handoffSeq}`,
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: `19:${channel}@thread.v2`,
    providerConversationId: `19:${channel}@thread.v2`,
    providerChannelType: 'personal',
    providerEventId: `teams:tenant-1:${channel}:activity-${handoffSeq}`,
    providerMessageId: `activity-${handoffSeq}`,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: channel,
    },
    ...overrides,
  }
}

describe('reader adapter binding', () => {
  it.each([
    ['a sibling of the medium is bound', true],
    ['no adapter of the medium is bound', false],
  ])(
    'a handoff for a CC with no adapter of its own is refused before it is enqueued (%s)',
    async (_label, withSibling) => {
      const slackA = slackChannel('slack-a')
      const slackB = slackChannel('slack-b')
      const teamsA = teamsChannel('teams-a')
      const teamsB = teamsChannel('teams-b')
      state.secrets
        .set(ownSecret('slack-a'), 'granted')
        .set(ownSecret('slack-b'), 404)
        .set(ownSecret('teams-a'), 'granted')
        .set(ownSecret('teams-b'), 404)
      const rpc = makeRpc()
      const reader = newReader(rpc)
      await bindDirect(reader, withSibling ? [slackA, slackB, teamsA, teamsB] : [slackB, teamsB])
      const remember = vi.spyOn(lookups(reader), 'rememberTeamsConversation')
      const siblings = state.adapters.slice()
      expect(siblings).toHaveLength(withSibling ? 2 : 0)

      const refusedLine = (channelType: string, handoffKind: string, providerEventId: unknown) => ({
        level: 'warn',
        msg: 'provider_handoff_refused_no_adapter',
        channelType,
        handoffKind,
        providerEventId,
        communicationChannel: `channels/${channelType}-b`,
        name: 'Error',
        code: 'Error',
        message: 'CommunicationChannel has no adapter of its own',
      })
      const refusedLines: unknown[] = []
      for (const workflowRunId of [undefined, 'run-fixture-1']) {
        const slack = slackHandoff('slack-b', workflowRunId ? { workflowRunId } : {})
        await expect(reader.handleSlackHandoff(slack)).resolves.toEqual({
          ok: false,
          status: 503,
          error: 'slack_adapter_unavailable',
        })
        refusedLines.push(refusedLine('slack', 'slack.message', slack.providerEventId))
        const teams = teamsHandoff('teams-b', workflowRunId ? { workflowRunId } : {})
        await expect(reader.handleTeamsHandoff(teams)).resolves.toEqual({
          ok: false,
          status: 503,
          error: 'teams_adapter_unavailable',
        })
        refusedLines.push(refusedLine('teams', 'teams.message', teams.providerEventId))
      }
      await reader.flushConversationQueues()
      expect(rpc.authorizeProviderMessage).not.toHaveBeenCalled()
      expect(rpc.sendMessage).not.toHaveBeenCalled()
      expect(remember).not.toHaveBeenCalled()
      for (const adapter of siblings) expect(adapter.sendMessage).not.toHaveBeenCalled()
      expect(internals(reader).conversationQueues.size).toBe(0)

      if (withSibling) {
        // Witness: the sibling's own handoffs are accepted and reach authorization.
        await expect(reader.handleSlackHandoff(slackHandoff('slack-a'))).resolves.toEqual({
          ok: true,
        })
        await expect(reader.handleTeamsHandoff(teamsHandoff('teams-a'))).resolves.toEqual({
          ok: true,
        })
        await reader.flushConversationQueues()
        expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
        expect(remember).toHaveBeenCalledTimes(1)
      } else {
        expect(warnedEvents('channel_adapter_missing')).toEqual([
          missingAdapter('slack', 'slack-b'),
          missingAdapter('teams', 'teams-b'),
        ])
      }
      // One line per refused handoff, with every field of it, and none for the
      // sibling's accepted ones.
      expect(warnedEvents('provider_handoff_refused_no_adapter')).toEqual(refusedLines)
    }
  )

  it('an enrollment or a file consent for a CC with no adapter is refused and logged', async () => {
    const slackB = slackChannel('slack-b')
    const teamsB = teamsChannel('teams-b')
    state.secrets.set(ownSecret('slack-b'), 404).set(ownSecret('teams-b'), 404)
    const confirmSlackLinkSession = vi.fn()
    const confirmTeamsLinkSession = vi.fn()
    const reader = newReader(makeRpc({ confirmSlackLinkSession, confirmTeamsLinkSession }))
    await bindDirect(reader, [slackB, teamsB])

    const slack = slackHandoff('slack-b')
    const teams = { ...teamsHandoff('teams-b'), providerReplyToMessageId: 'activity-root' }
    const outcomes = [
      await reader.handleSlackHandoff({
        ...slack,
        kind: 'slack.enrollment',
        nonce: 'fixture-nonce',
        providerEventId: null,
      }),
      await reader.handleTeamsHandoff({
        ...teams,
        kind: 'teams.enrollment',
        nonce: 'fixture-nonce',
      }),
      await reader.handleTeamsHandoff({
        ...teams,
        kind: 'teams.file-consent',
        action: 'accept',
        workflowRunId: 'run-fixture-1',
        artifactName: 'report.txt',
      }),
    ]

    expect(outcomes).toEqual([
      { ok: false, status: 503, error: 'slack_adapter_unavailable' },
      { ok: false, status: 503, error: 'teams_adapter_unavailable' },
      { ok: false, status: 503, error: 'teams_adapter_unavailable' },
    ])
    expect(
      warnedEvents('provider_handoff_refused_no_adapter').map(line => [
        line.handoffKind,
        line.providerEventId,
        line.communicationChannel,
      ])
    ).toEqual([
      ['slack.enrollment', null, 'channels/slack-b'],
      ['teams.enrollment', teams.providerEventId, 'channels/teams-b'],
      ['teams.file-consent', teams.providerEventId, 'channels/teams-b'],
    ])
    expect(warnings().join('\n')).not.toContain('fixture-nonce')
    expect(confirmSlackLinkSession).not.toHaveBeenCalled()
    expect(confirmTeamsLinkSession).not.toHaveBeenCalled()
  })

  it("a message without a channel ref never gets the medium's default adapter", async () => {
    const c0 = telegramChannel('c0', S0)
    state.secrets.set(S0, 'granted')
    const reader = newReader()
    await bindDirect(reader, [c0])
    const c0Adapter = telegramAdapterOf(reader, 'c0')
    const withRef = telegramMessage(c0, 'm-c0')

    expect(lookups(reader).adapterForMessage({ ...withRef, providerIdentity: undefined })).toBe(
      undefined
    )
    // Witnesses: the same message with its ref gets the channel's adapter, which
    // is also the default one the lookup above could have returned.
    expect(c0Adapter).toBeDefined()
    expect(lookups(reader).adapterForMessage(withRef)).toBe(c0Adapter)
    expect(lookups(reader).adapterForChannelType('telegram')).toBe(c0Adapter)
  })

  describe('a queued job whose CC lost its adapter is skipped before the agent runs', () => {
    async function excludedWhileHeld(content: string, authorization = { authorized: true }) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const c0 = telegramChannel('c0', S0)
      const c1 = telegramChannel('c1', S1)
      state.secrets.set(S0, 'granted').set(S1, 'granted')
      const held = gate()
      const rpc = makeRpc({
        authorizeProviderMessage: vi.fn(async (identity: { providerChannelId: string }) => {
          if (identity.providerChannelId === 'chat-c1') await held.promise
          return authorization
        }),
      })
      const reader = newReader(rpc)
      await bindDirect(reader, [c0, c1])
      const c0Adapter = telegramAdapterOf(reader, 'c0')!
      const c1Adapter = telegramAdapterOf(reader, 'c1')!
      const job: Message = { ...telegramMessage(c1, 'm-c1'), content }
      return { c0, c1, held, rpc, reader, c0Adapter, c1Adapter, job }
    }

    async function swapExcludingC1(setup: Awaited<ReturnType<typeof excludedWhileHeld>>) {
      const { c0, c1, held, rpc, reader } = setup
      state.pendingMessages.set('chat-c1', [setup.job])
      await reader.pollCycle()
      await until(() => rpc.authorizeProviderMessage.mock.calls.length === 1, 'the job to start')

      state.secrets.set(S1, 403)
      fireWatch([c0, c1])
      const restarting = reader.restart()
      await until(() => secretReads(S1) === 2, 'the pass to read s1')
      await vi.advanceTimersByTimeAsync(RESTART_QUEUE_DRAIN_TIMEOUT_MS)
      await restarting
      expect(warnings().some(line => line.includes('Conversation queue drain timed_out'))).toBe(
        true
      )
      expect(channelNames(reader)).toEqual(['c0'])

      held.release()
      await reader.flushConversationQueues()
    }

    it('skips an agent message and logs the provider event once', async () => {
      const setup = await excludedWhileHeld('message m-c1')
      await swapExcludingC1(setup)
      const { rpc, reader, c0, c0Adapter, c1Adapter } = setup

      // Every field of the line: no message body, token or sender.
      expect(warnedEvents('provider_event_skipped_no_adapter')).toEqual([
        {
          level: 'warn',
          msg: 'provider_event_skipped_no_adapter',
          channelType: 'telegram',
          providerEventId: 'telegram:chat-c1:m-c1',
          communicationChannel: 'channels/c1',
          name: 'Error',
          code: 'Error',
          message: 'CommunicationChannel has no adapter of its own',
        },
      ])
      expect(warnedEvents('channel_adapter_missing')).toEqual([missingAdapter('telegram', 'c1')])
      const adapterLines = warnings().filter(line => line.includes('_adapter'))
      expect(adapterLines).toHaveLength(2)
      for (const line of adapterLines) {
        expect(line).not.toContain(tokenOf(S1))
        expect(line).not.toContain('message m-c1')
      }
      expect(rpc.sendMessage).not.toHaveBeenCalled()
      expect(c0Adapter.sendMessage).not.toHaveBeenCalled()
      expect(c1Adapter.sendMessage).not.toHaveBeenCalled()
      expect(rpc.authorizeProviderMessage).toHaveBeenCalledWith(
        expect.objectContaining({ providerChannelId: 'chat-c1' }),
        { id: 'm-c1', text: 'message m-c1' }
      )

      // Witness: the remaining channel's polled message still reaches the agent.
      const c0Now = telegramAdapterOf(reader, 'c0')!
      state.pendingMessages.set('chat-c0', [telegramMessage(c0, 'm-c0')])
      await reader.pollCycle()
      await reader.flushConversationQueues()
      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
      expect(c0Now.sendMessage).toHaveBeenCalledTimes(1)
    })

    it('an approval decision is sent and its confirmation is not', async () => {
      const setup = await excludedWhileHeld('/approve')
      const { rpc, reader, c1, c0Adapter, c1Adapter, job } = setup
      ;(
        reader as unknown as { storePendingApproval: (msg: Message, entry: unknown) => void }
      ).storePendingApproval(job, {
        taskId: 'task-fixture-1',
        requestId: 'request-fixture-1',
        userId: '111',
        channelType: 'telegram',
        channelId: 'chat-c1',
        originalMessage: telegramMessage(c1, 'm-prompt'),
        createdAt: new Date(),
        actionToken: 'fixture-token-01',
      })
      await swapExcludingC1(setup)

      expect(rpc.sendApproval.mock.calls.length + rpc.sendDenial.mock.calls.length).toBe(1)
      expect(c1Adapter.sendMessage).not.toHaveBeenCalled()
      expect(c0Adapter.sendMessage).not.toHaveBeenCalled()
      expect(warnings()).toContain('[Main] No adapter found for telegram, cannot send reply')
      expect(rpc.sendMessage).not.toHaveBeenCalled()
    })

    it('an unresolved-sender notice for an unbound CC is not sent', async () => {
      const setup = await excludedWhileHeld('message m-c1', {
        authorized: false,
        reason: 'unresolved',
      } as never)
      await swapExcludingC1(setup)
      const { c0Adapter, c1Adapter, rpc } = setup

      expect(warnedEvents('unresolved_sender_notice_skipped_no_adapter')).toEqual([
        {
          level: 'warn',
          msg: 'unresolved_sender_notice_skipped_no_adapter',
          channelType: 'telegram',
          communicationChannel: 'channels/c1',
          name: 'Error',
          code: 'Error',
          message: 'CommunicationChannel has no adapter of its own',
        },
      ])
      expect(warnedEvents('channel_adapter_missing')).toEqual([missingAdapter('telegram', 'c1')])
      expect(c0Adapter.sendMessage).not.toHaveBeenCalled()
      expect(c1Adapter.sendMessage).not.toHaveBeenCalled()
      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
    })

    it('sends the unresolved-sender notice once the CC has its adapter again', async () => {
      const setup = await excludedWhileHeld('message m-c1', {
        authorized: false,
        reason: 'unresolved',
      } as never)
      await swapExcludingC1(setup)
      const { c0, c1, rpc, reader } = setup

      // Witness: the notice path ran while c1 had no adapter.
      expect(warnedEvents('unresolved_sender_notice_skipped_no_adapter')).toHaveLength(1)
      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)

      state.secrets.set(S1, 'granted')
      fireWatch([c0, c1])
      await reader.restart()
      expect(channelNames(reader)).toEqual(['c0', 'c1'])
      const c1Now = telegramAdapterOf(reader, 'c1')!

      // A new provider message id: m-c1 was recorded as processed before the notice.
      state.pendingMessages.set('chat-c1', [telegramMessage(c1, 'm-c1b')])
      await reader.pollCycle()
      await reader.flushConversationQueues()
      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(c1Now.sendMessage).toHaveBeenCalledTimes(1)
      expect(c1Now.sendMessage).toHaveBeenCalledWith(
        'chat-c1',
        "I can't accept messages from this account. If you think that is wrong, contact your administrator."
      )

      // The limiter still holds the sender once the notice was attempted.
      state.pendingMessages.set('chat-c1', [telegramMessage(c1, 'm-c1c')])
      await reader.pollCycle()
      await reader.flushConversationQueues()
      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(3)
      expect(c1Now.sendMessage).toHaveBeenCalledTimes(1)
    })
  })

  it('a Telegram CC with no Secret is not polled through a sibling', async () => {
    const ta = telegramChannel('t-a', ownSecret('t-a'), { chatType: 'group' })
    const tb = telegramChannel('t-b', undefined, { chatType: 'group' })
    state.secrets.set(ownSecret('t-a'), 'granted')
    const reader = newReader()
    await bindDirect(reader, [ta, tb])
    const taAdapter = telegramAdapterOf(reader, 't-a')!
    const pollLookup = vi.spyOn(lookups(reader), 'adapterForChannel')
    const refLookup = vi.spyOn(lookups(reader), 'adapterForCommunicationChannelRef')

    for (let cycle = 1; cycle <= 2; cycle += 1) {
      await reader.pollCycle()
      const fetched = taAdapter.fetchMessages.mock.calls.map(([chat]) => chat)
      expect(fetched.filter(chat => chat === 'chat-t-a')).toHaveLength(cycle)
      expect(fetched).not.toContain('chat-t-b')
      // The poll's lookup for t-b finds nothing, once per cycle.
      const tbPollLookups = pollLookup.mock.calls
        .map((call, index) => ({ call, result: pollLookup.mock.results[index]!.value }))
        .filter(({ call }) => call[0] === 'telegram' && call[1].name === 't-b')
      expect(tbPollLookups).toHaveLength(cycle)
      expect(tbPollLookups.every(({ result }) => result === undefined)).toBe(true)
      // The poll's lookup is the only one that names t-b: the workflow
      // notification poll reads targets built when the adapters were bound, and
      // t-b has none. Only the first lookup of the test logs the miss.
      expect(
        refLookup.mock.calls.filter(([medium, ref]) => medium === 'telegram' && ref.name === 't-b')
      ).toHaveLength(cycle)
      expect(warnedEvents('channel_adapter_missing')).toEqual([missingAdapter('telegram', 't-b')])
    }
    expect(state.adapters).toHaveLength(1)
  })

  it('a missing adapter is logged once per adapter set', async () => {
    const ta = telegramChannel('t-a', ownSecret('t-a'), { chatType: 'group' })
    const tb = telegramChannel('t-b', ownSecret('t-b'), { chatType: 'group' })
    state.secrets.set(ownSecret('t-a'), 'granted').set(ownSecret('t-b'), 404)
    const reader = newReader()
    const fetchedChats = () =>
      state.adapters.flatMap(adapter => adapter.fetchMessages.mock.calls.map(([chat]) => chat))

    await bindDirect(reader, [ta, tb])
    for (let cycle = 0; cycle < 3; cycle += 1) await reader.pollCycle()
    expect(warnedEvents('channel_adapter_missing')).toEqual([missingAdapter('telegram', 't-b')])
    // Witness: the three polls ran and fetched the channel that has an adapter.
    expect(fetchedChats()).toEqual(['chat-t-a', 'chat-t-a', 'chat-t-a'])

    await bindDirect(reader, [ta, tb])
    await reader.pollCycle()
    expect(warnedEvents('channel_adapter_missing')).toEqual([
      missingAdapter('telegram', 't-b'),
      missingAdapter('telegram', 't-b'),
    ])
    expect(fetchedChats()).toEqual(['chat-t-a', 'chat-t-a', 'chat-t-a', 'chat-t-a'])
  })

  it('email keeps its one bound adapter', async () => {
    const ea = adapterTestChannel('email', 'e-a', {
      spec: { credentialsSecretRef: { name: ownSecret('e-a') } },
    })
    const eb = adapterTestChannel('email', 'e-b', {
      spec: { credentialsSecretRef: { name: ownSecret('e-b') } },
    })
    state.secrets.set(ownSecret('e-a'), 'granted').set(ownSecret('e-b'), 'granted')
    const rpc = makeRpc()
    const reader = newReader(rpc)
    await bindDirect(reader, [ea, eb])
    const emailAdapter = internals(reader).adapters.get('email')!
    expect(state.adapters).toEqual([emailAdapter])

    const message: Message = {
      channelType: 'email',
      channelId: 'INBOX',
      sender: 'sender-e-a@example.com',
      content: 'an email question',
      timestamp: new Date('2026-12-01T00:00:00.000Z'),
      messageId: 'email-1',
    }
    state.pendingMessages.set('INBOX', [message])
    await reader.pollCycle()
    expect(emailAdapter.fetchMessages).toHaveBeenCalled()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(emailAdapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(lookups(reader).adapterForChannel('email', ea)).toBe(emailAdapter)
    expect(lookups(reader).adapterForChannel('email', eb)).toBe(emailAdapter)
  })

  it('the missing-adapter line says whether a key is bound and is not repeated', async () => {
    const c1 = telegramChannel('c1', S1)
    const e1 = adapterTestChannel('email', 'e-1', {
      spec: { credentialsSecretRef: { name: ownSecret('e-1') } },
    })
    state.secrets.set(S1, 'granted').set(ownSecret('e-1'), 404)
    state.connectFailures.set(tokenOf(S1), 1)
    const reader = newReader()
    // c1's key is bound before its connect, and the connect fails: the key has
    // no initialized adapter. e-1's Secret is missing, so it has no key at all.
    await expect(bindDirect(reader, [c1, e1])).rejects.toThrow('fixture connect failure')
    const lookup = vi.spyOn(lookups(reader), 'adapterForCommunicationChannelRef')

    expect(lookups(reader).adapterForChannel('telegram', c1)).toBeUndefined()
    expect(warnedEvents('channel_adapter_missing')).toEqual([
      missingAdapter('telegram', 'c1', true),
    ])
    expect(lookups(reader).adapterForChannel('email', e1)).toBeUndefined()
    const bothMissing = [missingAdapter('telegram', 'c1', true), missingAdapter('email', 'e-1')]
    expect(warnedEvents('channel_adapter_missing')).toEqual(bothMissing)

    lookup.mockClear()
    internals(reader).channels = [e1]
    await reader.pollCycle()
    expect(lookup).toHaveBeenCalledWith('email', e1)
    expect(lookup.mock.results.map(result => result.value)).toEqual([undefined])
    expect(warnedEvents('channel_adapter_missing')).toEqual(bothMissing)
    expect(state.adapters.every(adapter => adapter.fetchMessages.mock.calls.length === 0)).toBe(
      true
    )
    expect(warnings().some(line => line.includes('using default adapter'))).toBe(false)
  })
})
