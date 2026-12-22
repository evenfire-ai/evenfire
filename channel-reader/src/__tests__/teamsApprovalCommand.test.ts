import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, SendMessageOptions } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const MENTION_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'
const WORKFLOW_APPROVAL_REQUEST_ID = '0b9d2f1e-4c3a-4b8e-9f00-5a1c2d3e4f50'
const CHANNEL_ID = '19:channel-fixture@thread.tacv2'
const ROOT_ID = '1764500000001'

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

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

const CONVERSATIONS = {
  channel: {
    providerChannelId: CHANNEL_ID,
    providerConversationId: `${CHANNEL_ID};messageid=${ROOT_ID}`,
    providerThreadRootId: ROOT_ID,
    providerChannelType: 'channel',
  },
  groupChat: {
    providerChannelId: '19:group-fixture@thread.v2',
    providerConversationId: '19:group-fixture@thread.v2',
    providerThreadRootId: null,
    providerChannelType: 'groupChat',
  },
  'untyped chat': {
    providerChannelId: '19:untyped-fixture@thread.v2',
    providerConversationId: '19:untyped-fixture@thread.v2',
    providerThreadRootId: null,
    providerChannelType: null,
  },
  personal: {
    providerChannelId: 'a:personal-fixture',
    providerConversationId: 'a:personal-fixture',
    providerThreadRootId: null,
    providerChannelType: 'personal',
  },
} as const
type Conversation = keyof typeof CONVERSATIONS
const SHARED: Conversation[] = ['channel', 'groupChat', 'untyped chat']

let activitySeq = 0
/** The body the approval reader posts for a typed Teams message. */
function typed(
  conversation: Conversation,
  content: string,
  mentionedTargetBot: boolean | undefined
): TeamsMessageHandoff {
  activitySeq += 1
  const activityId = `17645000010${activitySeq}`
  return {
    kind: 'teams.message',
    content,
    providerUserId: '29:user-fixture',
    providerWorkspaceId: 'tenant-1',
    ...CONVERSATIONS[conversation],
    providerReplyToMessageId: activityId,
    providerSourceMessageId: activityId,
    providerEventId: `teams:tenant-1:${conversation}:${activityId}`,
    providerMessageId: activityId,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-a',
    },
    ...(mentionedTargetBot === undefined ? {} : { mentionedTargetBot }),
  }
}

/** The same body for a pressed button; `card` is the message that holds the button. */
function pressed(conversation: Conversation, value: string, card?: string): TeamsMessageHandoff {
  const { providerSourceMessageId: _typedSource, ...body } = typed(conversation, value, false)
  return card === undefined ? body : { ...body, providerSourceMessageId: card }
}

async function harness() {
  const rpc = {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async (): Promise<MessageResponse> => answered),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async (): Promise<MessageResponse> => answered),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => ({
      approvalRequestId: WORKFLOW_APPROVAL_REQUEST_ID,
    })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
  }
  const posts: Array<{ content: string; options?: SendMessageOptions }> = []
  const adapter: ChannelAdapter = {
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

  const deliver = async (handoff: TeamsMessageHandoff): Promise<void> => {
    await expect(reader.handleTeamsHandoff(handoff)).resolves.toEqual({ ok: true })
  }
  return {
    rpc,
    posts,
    deliver,
    /** The texts the agent received. */
    agentTexts: () =>
      rpc.sendMessage.mock.calls.map(call => (call as unknown as [{ content: string }])[0].content),
    decisions: () =>
      rpc.sendApproval.mock.calls.length +
      rpc.sendDenial.mock.calls.length +
      rpc.sendWorkflowApprovalDecision.mock.calls.length,
    notices: () => posts.filter(post => post.content === MENTION_NOTICE).length,
    /** Leaves a tool approval waiting and returns the value of its approve button. */
    async waitForApproval(conversation: Conversation): Promise<string> {
      rpc.sendMessage.mockResolvedValueOnce(waitingApproval)
      await deliver(typed(conversation, 'run the tool', true))
      const value = posts
        .at(-1)
        ?.options?.teamsActions?.find(action => action.value.startsWith('tool:a:'))?.value
      if (!value) throw new Error('the prompt has no approve button')
      return value
    },
  }
}

describe('typed approval commands in a Teams conversation', () => {
  it.each(SHARED)('a command that names the bot decides (%s)', async conversation => {
    const h = await harness()
    await h.waitForApproval(conversation)

    await h.deliver(typed(conversation, '/approve', true))
    expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)

    await h.waitForApproval(conversation)
    await h.deliver(typed(conversation, '/deny', true))
    expect(h.rpc.sendDenial).toHaveBeenCalledTimes(1)

    await h.deliver(typed(conversation, '/approve weekly-report', true))
    expect(h.rpc.sendWorkflowApprovalDecision).toHaveBeenCalledTimes(1)
    expect(h.notices()).toBe(0)
  })

  it.each(SHARED)(
    'a command that does not name the bot gets the notice and decides nothing (%s)',
    async conversation => {
      const h = await harness()
      await h.waitForApproval(conversation)
      const submitted = h.agentTexts().length

      const commands = [
        '/approve',
        '/approve always',
        '/deny',
        '\\approve',
        '/approve weekly-report',
      ]
      for (const command of commands) await h.deliver(typed(conversation, command, false))

      expect(h.notices()).toBe(commands.length)
      expect(h.decisions()).toBe(0)
      expect(h.agentTexts()).toHaveLength(submitted)

      // The approval is still waiting: the same command decides it once it names the bot.
      await h.deliver(typed(conversation, '/approve', true))
      expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)
    }
  )

  it('a bare command decides in a personal chat', async () => {
    const h = await harness()
    await h.waitForApproval('personal')

    await h.deliver(typed('personal', '/approve', false))

    expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)
    expect(h.notices()).toBe(0)
  })

  it.each(['/approve @Ana', '@Ana /approve', '@OtherBot /approve'])(
    'a command next to another name is text for the agent: %s',
    async text => {
      const h = await harness()
      await h.waitForApproval('channel')

      await h.deliver(typed('channel', text, true))

      expect(h.agentTexts().at(-1)).toBe(text)
      expect(h.decisions()).toBe(0)
      expect(h.notices()).toBe(0)
    }
  )
})

describe('version skew', () => {
  it.each(SHARED)(
    'a hand-off without the naming field gets the notice; the button still decides (%s)',
    async conversation => {
      const h = await harness()
      const approve = await h.waitForApproval(conversation)

      await h.deliver(typed(conversation, '/approve', undefined))
      expect(h.notices()).toBe(1)
      expect(h.decisions()).toBe(0)

      await h.deliver(pressed(conversation, approve, 'sent-1'))
      expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)
    }
  )

  it('a naming field that is not a boolean counts as absent', async () => {
    const h = await harness()
    await h.waitForApproval('channel')

    await h.deliver({
      ...typed('channel', '/approve', undefined),
      mentionedTargetBot: 'true',
    } as unknown as TeamsMessageHandoff)

    expect(h.notices()).toBe(1)
    expect(h.decisions()).toBe(0)
  })
})

describe('tool approval values in a Teams conversation', () => {
  it.each(SHARED)(
    'a typed value that does not name the bot is text for the agent; the press executes (%s)',
    async conversation => {
      const h = await harness()
      const approve = await h.waitForApproval(conversation)

      await h.deliver(typed(conversation, approve, false))
      expect(h.agentTexts().at(-1)).toBe(approve)
      expect(h.decisions()).toBe(0)

      await h.deliver(pressed(conversation, approve, 'sent-1'))
      expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)
    }
  )

  it('a typed value from a reader without the naming field is text for the agent', async () => {
    const h = await harness()
    const approve = await h.waitForApproval('channel')

    await h.deliver(typed('channel', approve, undefined))

    expect(h.agentTexts().at(-1)).toBe(approve)
    expect(h.decisions()).toBe(0)
  })

  it('a typed value of an unknown kind is text for the agent, not a refused choice', async () => {
    const h = await harness()
    const unknown = `tool:z:${'A'.repeat(16)}`

    await h.deliver(typed('channel', unknown, false))
    expect(h.agentTexts()).toEqual([unknown])

    await h.deliver(pressed('channel', unknown, 'sent-1'))
    expect(h.posts.at(-1)?.content).toBe('That approval choice is not supported.')
    expect(h.agentTexts()).toEqual([unknown])
  })

  it('a press that names no card executes', async () => {
    const h = await harness()
    const approve = await h.waitForApproval('channel')

    await h.deliver(pressed('channel', approve))

    expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['channel', true],
    ['personal', false],
  ] as const)(
    'a typed value executes when named or in a personal chat (%s)',
    async (where, named) => {
      const h = await harness()
      const approve = await h.waitForApproval(where)

      await h.deliver(typed(where, approve, named))

      expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1)
    }
  )
})
