/**
 * Teams activities go through the approval reader's own normalizer, naming rule and
 * hand-off client, and the body it posts goes into ChannelReader.handleTeamsHandoff.
 * This file is outside src/ because the package's build compiles src/ alone and the
 * reader's sources are not under it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type TeamsTargetHandoffContext,
  handoffTeamsMessageToChannelReader,
} from '../../workflow-approval-request-reader/src/channelReaderClient.js'
import type { ReaderConfig } from '../../workflow-approval-request-reader/src/config.js'
import { normalizeTeamsMessage } from '../../workflow-approval-request-reader/src/decisionHandler.js'
import { planTeamsActivity } from '../../workflow-approval-request-reader/src/teamsAddressing.js'
import { teamsNaming, teamsQuotes } from '../../workflow-approval-request-reader/src/teamsNaming.js'
import {
  TEAMS_ACTIVITY,
  TEAMS_QUOTE_TAG,
  teamsCardPress,
  teamsGroupMessage,
  teamsMention,
  teamsOtherBotMention,
  teamsOwnMention,
  teamsPersonMention,
  teamsPersonalMessage,
  teamsQuoteOfBot,
  teamsQuoteOfPerson,
  teamsThreadReply,
} from '../../workflow-approval-request-reader/test/fixtures/teamsActivities.js'
import type { TeamsMessageHandoff } from '../src/handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../src/main'
import type { MessageResponse } from '../src/rpcClient'
import { awaitQueuedHandoffs } from '../src/testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../src/testSupport/channelAdapterBinding'
import { emptyTeamsRead, noTeamsSenderCheck } from '../src/testSupport/emptyTeamsRead'
import type { ChannelAdapter, SendMessageOptions } from '../src/types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const MENTION_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'
const OWN = `<at>${TEAMS_ACTIVITY.botName}</at>`
const OTHER = `<at>${TEAMS_ACTIVITY.otherBotName}</at>`

const answered: MessageResponse = { success: true, status: 'completed', response: 'ok' }
const waitingApproval: MessageResponse = {
  success: true,
  status: 'waiting_approval',
  approval: {
    taskId: 'task-fixture',
    requestId: 'approval-fixture',
    userId: 'user-fixture',
    notification: 'The agent wants to run a tool.',
  },
}

const READER_CONFIG = {
  channelReaderHandoffToken: 'fixture-handoff-token',
  channelReaderUrlTemplate: 'http://channel-reader-{host}.test',
  channelReaderHandoffTimeoutMs: 5_000,
} as ReaderConfig
const TARGET: TeamsTargetHandoffContext = {
  targetId: 'target-fixture',
  hostRef: 'test-host',
  communicationChannelRef: 'channels/teams-a',
  providerWorkspaceId: TEAMS_ACTIVITY.tenantId,
}

const handedBodies: TeamsMessageHandoff[] = []
beforeEach(() => {
  handedBodies.length = 0
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe('http://channel-reader-test-host.test/internal/teams/handoff')
      handedBodies.push(JSON.parse(String(init?.body)) as TeamsMessageHandoff)
      return new Response(JSON.stringify({ ok: true }))
    })
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The body the approval reader posts for `activity`. */
async function handedBody(activity: Record<string, unknown>): Promise<TeamsMessageHandoff> {
  const command = normalizeTeamsMessage(activity)
  const plan = planTeamsActivity(activity)
  if (!command || !('teamGroupId' in plan)) {
    throw new Error('the approval reader dropped the activity')
  }
  const before = handedBodies.length
  await expect(
    handoffTeamsMessageToChannelReader(
      READER_CONFIG,
      TARGET,
      {
        ...command,
        providerTeamGroupId: plan.teamGroupId,
        providerQuotes: teamsQuotes(activity),
      },
      teamsNaming(activity).named
    )
  ).resolves.toEqual({ ok: true })
  expect(handedBodies).toHaveLength(before + 1)
  return handedBodies.at(-1)!
}

let messageSeq = 0
const nextId = (): string => {
  messageSeq += 1
  return String(1700000001000 + messageSeq)
}

async function harness() {
  const rpc = {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async (_message: { content: string }): Promise<MessageResponse> => answered),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
    teamsContextSenders: noTeamsSenderCheck,
  }
  const posts: Array<{ content: string; options?: SendMessageOptions }> = []
  const adapter: ChannelAdapter = {
    ...emptyTeamsRead,
    channelType: 'teams',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    fetchMessages: vi.fn(async () => []),
    sendMessage: async (_channelId, content, _replyTo, _attachments, options) => {
      posts.push({ content, options })
      return `sent-${posts.length}`
    },
    editMessage: async () => undefined,
  }
  const channel = adapterTestChannel('teams', 'teams-a')
  const reader = new ChannelReader({
    rpcClient: rpc as unknown as NonNullable<ChannelReaderOptions['rpcClient']>,
    notificationDeliveryClient: null,
    adapters: new Map([[channelAdapterKey('teams', channel), adapter]]),
    channels: [channel],
  })
  await reader.initializeAdapters(channelCredentials([channel]))
  awaitQueuedHandoffs(reader)

  const send = async (activity: Record<string, unknown>): Promise<void> => {
    await expect(reader.handleTeamsHandoff(await handedBody(activity))).resolves.toEqual({
      ok: true,
    })
  }
  return {
    rpc,
    posts,
    send,
    agentTexts: () => rpc.sendMessage.mock.calls.map(call => call[0].content),
    notices: () => posts.filter(post => post.content === MENTION_NOTICE).length,
    /** Leaves a tool approval waiting and returns the value of its approve button. */
    async waitForApproval(trigger: Record<string, unknown>): Promise<string> {
      rpc.sendMessage.mockResolvedValueOnce(waitingApproval)
      await send(trigger)
      const value = posts
        .at(-1)
        ?.options?.teamsActions?.find(action => action.value.startsWith('tool:a:'))?.value
      if (!value) throw new Error('the prompt has no approve button')
      return value
    },
  }
}

const threadTrigger = () =>
  teamsThreadReply({ id: nextId(), text: `${OWN} run the tool`, entities: [teamsOwnMention()] })
const groupTrigger = () => teamsGroupMessage({ id: nextId(), text: `${OWN} run the tool` })
const personalTrigger = () => teamsPersonalMessage({ id: nextId(), text: 'run the tool' })

describe('approval commands typed in Teams', () => {
  it.each([
    [
      'its own mention, in a thread',
      threadTrigger,
      () =>
        teamsThreadReply({
          id: nextId(),
          text: `${OWN} /approve`,
          entities: [teamsOwnMention()],
        }),
    ],
    [
      'its own mention, in a group chat',
      groupTrigger,
      () => teamsGroupMessage({ id: nextId(), text: `${OWN} /approve` }),
    ],
    [
      'its own mention over a quote of a person',
      groupTrigger,
      () =>
        teamsGroupMessage({
          id: nextId(),
          text: `${TEAMS_QUOTE_TAG}${OWN} /approve`,
          entities: [teamsQuoteOfPerson(), teamsOwnMention()],
        }),
    ],
    [
      'a quote of the bot in a group chat',
      groupTrigger,
      () =>
        teamsGroupMessage({
          id: nextId(),
          text: `${TEAMS_QUOTE_TAG}/approve`,
          entities: [teamsQuoteOfBot()],
        }),
    ],
    [
      'a personal chat',
      personalTrigger,
      () => teamsPersonalMessage({ id: nextId(), text: '/approve' }),
    ],
  ])('decides: %s', async (_name, trigger, command) => {
    const h = await harness()
    await h.waitForApproval(trigger())

    await h.send(command())

    expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)
    expect(h.notices()).toBe(0)
  })

  it.each([
    ['a thread reply', threadTrigger, () => teamsThreadReply({ id: nextId(), text: '/approve' })],
    [
      'a group message',
      groupTrigger,
      () => teamsGroupMessage({ id: nextId(), text: '/approve', entities: [] }),
    ],
    [
      'a quote of a person',
      groupTrigger,
      () =>
        teamsGroupMessage({
          id: nextId(),
          text: `${TEAMS_QUOTE_TAG}/approve`,
          entities: [teamsQuoteOfPerson()],
        }),
    ],
  ])(
    'without the bot in it, %s gets the notice and decides nothing',
    async (_n, trigger, command) => {
      const h = await harness()
      await h.waitForApproval(trigger())

      await h.send(command())

      expect(h.notices()).toBe(1)
      expect(h.rpc.sendApproval).not.toHaveBeenCalled()
      expect(h.agentTexts()).toEqual(['run the tool'])
    }
  )

  it.each([
    [
      'a person named after the command',
      `${OWN} /approve <at>${TEAMS_ACTIVITY.personName}</at>`,
      [teamsOwnMention(), teamsPersonMention()],
      `/approve @${TEAMS_ACTIVITY.personName}`,
    ],
    [
      'another bot alone',
      `${OTHER} /approve`,
      [teamsOtherBotMention()],
      `@${TEAMS_ACTIVITY.otherBotName} /approve`,
    ],
    [
      'another bot beside this one',
      `${OWN} ${OTHER} /approve`,
      [teamsOwnMention(), teamsOtherBotMention()],
      `@${TEAMS_ACTIVITY.otherBotName} /approve`,
    ],
    [
      'another bot with the same name',
      `${OWN} ${OWN} /approve`,
      [teamsOwnMention(), teamsMention(TEAMS_ACTIVITY.otherBotId, TEAMS_ACTIVITY.botName)],
      `@${TEAMS_ACTIVITY.botName} /approve`,
    ],
  ])('a command that names %s is text for the agent', async (_name, text, entities, agentText) => {
    const h = await harness()
    await h.waitForApproval(threadTrigger())

    await h.send(teamsThreadReply({ id: nextId(), text, entities }))

    expect(h.agentTexts()).toEqual(['run the tool', agentText])
    expect(h.rpc.sendApproval).not.toHaveBeenCalled()
    expect(h.notices()).toBe(0)
  })
})

describe('tool approval values from Teams', () => {
  it.each([
    ['channel', threadTrigger],
    ['group', groupTrigger],
  ] as const)(
    'a typed value is text and the press executes (%s)',
    async (conversation, trigger) => {
      const h = await harness()
      const approve = await h.waitForApproval(trigger())
      const typedValue =
        conversation === 'channel'
          ? teamsThreadReply({ id: nextId(), text: approve })
          : teamsGroupMessage({ id: nextId(), text: approve, entities: [] })

      await h.send(typedValue)
      expect(h.agentTexts()).toEqual(['run the tool', approve])
      expect(h.rpc.sendApproval).not.toHaveBeenCalled()

      await h.send(teamsCardPress(approve, { conversation, id: nextId() }))
      expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)
    }
  )

  it('a press that names no card executes', async () => {
    const h = await harness()
    const approve = await h.waitForApproval(threadTrigger())

    await h.send(teamsCardPress(approve, { id: nextId(), cardMessageId: null }))

    expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)
  })
})
