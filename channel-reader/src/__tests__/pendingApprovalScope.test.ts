import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import { caughtErrorSummary } from '../safeLog'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  type BindableMedium,
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type {
  ChannelAdapter,
  CommunicationChannelCRD,
  Message,
  ProviderTargetIdentity,
} from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
})

const NO_PENDING_REPLY =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'

const completedResponse: MessageResponse = {
  success: true,
  status: 'completed',
  response: 'ok',
}

function waitingApproval(requestId: string, taskId: string): MessageResponse {
  return {
    success: true,
    status: 'waiting_approval',
    approval: {
      taskId,
      requestId,
      userId: 'U0FIXTUREUSER',
      notification: 'The agent wants to run a tool.',
    },
  }
}

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => completedResponse),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => completedResponse),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({
      ok: true as const,
      accountId: 'account-1',
      userEmail: 'user@example.com',
    })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
  }
}

type SentReply = { content: string; options?: Parameters<ChannelAdapter['sendMessage']>[4] }

function fakeAdapter(channelType: ChannelAdapter['channelType']) {
  const sent: SentReply[] = []
  const adapter: ChannelAdapter = {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async (_channelId, content, _replyTo, _attachments, options) => {
      sent.push({ content, options })
      return `sent-${sent.length}`
    }),
    editMessage: vi.fn(async () => undefined),
  }
  return { adapter, sent }
}

/**
 * The CommunicationChannels each medium's messages name in their provider
 * target. One stub adapter serves all of them, as one bot token shared by
 * those channels does. Email messages carry no provider target.
 */
function receivingChannels(medium: BindableMedium): CommunicationChannelCRD[] {
  const names =
    medium === 'slack'
      ? [SLACK_BOT_A.communicationChannelName, SLACK_BOT_B.communicationChannelName]
      : medium === 'telegram'
        ? [TELEGRAM_BOT_A.channelName, TELEGRAM_BOT_A2.channelName, TELEGRAM_BOT_B.channelName]
        : medium === 'teams'
          ? ['teams-a', 'teams-b']
          : []
  return names.map(name => adapterTestChannel(medium, name))
}

async function readerFor(channelType: BindableMedium) {
  const rpc = rpcClient()
  const { adapter, sent } = fakeAdapter(channelType)
  const channels = receivingChannels(channelType)
  // The shared token groups the channels under the adapter key of the first
  // of them by name, so the stub adapter is injected under that key.
  const [firstChannel] = [...channels].sort((a, b) => a.name.localeCompare(b.name, 'en'))
  const adapterKey = firstChannel ? channelAdapterKey(channelType, firstChannel) : channelType
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map([[adapterKey, adapter]]),
    channels,
  })
  // Bind the channels to the injected adapter, as the production adapter pass does.
  if (channels.length > 0) {
    await reader.initializeAdapters(channelCredentials(channels, { sharedToken: true }))
  }
  awaitQueuedHandoffs(reader)
  return { reader, rpc, adapter, sent }
}

function target(name: string): ProviderTargetIdentity {
  return {
    hostRef: 'test-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: name,
  }
}

type TelegramGroupBot = { channelName: string; botId: number; username: string }

const TELEGRAM_BOT_A: TelegramGroupBot = {
  channelName: 'telegram-a',
  botId: 1001,
  username: 'bot_a',
}
/** Bot A again, received through a second CommunicationChannel that holds the same bot token. */
const TELEGRAM_BOT_A2: TelegramGroupBot = {
  channelName: 'telegram-a2',
  botId: 1001,
  username: 'bot_a',
}
const TELEGRAM_BOT_B: TelegramGroupBot = {
  channelName: 'telegram-b',
  botId: 1002,
  username: 'bot_b',
}
const TELEGRAM_SUPERGROUP_ID = -1009000
const TELEGRAM_SENDER_ID = 123456

/**
 * A Telegram supergroup message received through the given bot, built by the
 * adapter's producer from a Bot API update as `telegram.ts` does. A leading
 * `/command@username` carries the `bot_command` entity Telegram sends with it.
 */
function telegramGroupMessage(bot: TelegramGroupBot, messageId: number, text: string): Message {
  const command = /^\/[a-z]+(?:@[a-z0-9_]+)?/i.exec(text)
  const rawMessage = {
    message_id: messageId,
    date: 1764496800,
    chat: { id: TELEGRAM_SUPERGROUP_ID, type: 'supergroup', title: 'Ops' },
    from: {
      id: TELEGRAM_SENDER_ID,
      is_bot: false,
      first_name: 'Fixture',
      username: 'fixture_user',
    },
    text,
    ...(command
      ? { entities: [{ type: 'bot_command', offset: 0, length: command[0].length }] }
      : {}),
  }
  const message = buildTelegramOperationalMessage({
    text,
    chatId: String(TELEGRAM_SUPERGROUP_ID),
    chatType: 'supergroup',
    senderId: String(TELEGRAM_SENDER_ID),
    senderUsername: 'fixture_user',
    senderIsBot: false,
    hasSenderChat: false,
    messageId,
    date: rawMessage.date,
    // The update carries no is_topic_message: not a forum topic message.
    isTopicMessage: false,
    rawMessage,
    allowedSenders: null,
    expectedChatType: 'supergroup',
    requireMention: false,
    botId: bot.botId,
    botUsernameLower: bot.username,
    providerTarget: target(bot.channelName),
  })
  if (message === null) throw new Error(`the producer dropped "${text}" for ${bot.channelName}`)
  return message
}

const SLACK_BOT_A = target('slack-a')
const SLACK_BOT_B = target('slack-b')

/**
 * A Slack hand-off received through the given bot. Both bots sit in the same
 * Slack conversation and thread, and the same user writes to both.
 */
function slackHandoff(
  providerTarget: ProviderTargetIdentity,
  eventSuffix: string,
  content: string,
  mentionedTargetBot: boolean
): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: `slack:T0FIXTURE:C0FIXTURE:${eventSuffix}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: '1764500000.000001',
    providerTarget,
    mentionedTargetBot,
  }
}

function approveButtonValue(reply: SentReply | undefined): string {
  const values: string[] = []
  for (const block of reply?.options?.slackBlocks ?? []) {
    if (block.type !== 'actions') continue
    for (const element of block.elements) values.push(element.value)
  }
  const approve = values.find(value => value.startsWith('tool:a:'))
  expect(approve).toBeDefined()
  return approve!
}

async function primeSlackApproval(
  reader: ChannelReader,
  rpc: ReturnType<typeof rpcClient>,
  providerTarget: ProviderTargetIdentity,
  requestId: string
): Promise<void> {
  vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval(requestId, `task-${requestId}`))
  await expect(
    reader.handleSlackHandoff(
      slackHandoff(providerTarget, `prime-${requestId}`, 'run the tool', true)
    )
  ).resolves.toEqual({ ok: true })
}

/**
 * One chat message seen by bots A and B in one Slack conversation and thread.
 * mcp-host answers the second delivery with the task id of the first
 * (mcp-host/src/messageHandler.ts:414-421): the two bots are two deliveries
 * into one mcp-host session, so both prompts carry one task and one request.
 */
async function primeSlackApprovalThroughBothBots(
  reader: ChannelReader,
  rpc: ReturnType<typeof rpcClient>,
  requestId: string
): Promise<void> {
  for (const bot of [SLACK_BOT_A, SLACK_BOT_B]) {
    vi.mocked(rpc.sendMessage).mockResolvedValueOnce(
      waitingApproval(requestId, `task-${requestId}`)
    )
    await expect(
      reader.handleSlackHandoff(slackHandoff(bot, `prime-${requestId}`, 'run the tool', true))
    ).resolves.toEqual({ ok: true })
  }
}

function approvedRequestIds(rpc: ReturnType<typeof rpcClient>): unknown[] {
  return vi.mocked(rpc.sendApproval).mock.calls.map(call => call[1])
}

const PROCESSING_STATUS = '⏳ Processing your request...'

function progressStreamUrl(taskId: string): string {
  return `http://mcp-host.test/v1/runtime/tasks/${taskId}/progress/stream`
}

const PROGRESS_STREAM_URL_RE =
  /^http:\/\/mcp-host\.test\/v1\/runtime\/tasks\/([^/]+)\/progress\/stream$/

/**
 * The progress stream mcp-host serves for a task that suspends on a tool
 * approval. Each frame is what `writeSseEvent` writes
 * (mcp-host/src/server/routes.ts:589-592), in mcp-host's order: `waiting`
 * (routes.ts:2085), `open` once the reporter registers (routes.ts:2103), then
 * the `suspended` event SseProgressReporter builds when it is given no options
 * (mcp-host/src/progress/sseProgressReporter.ts:178-194, type
 * progress/types.ts:102-116). The frame text follows the shape of
 * channel-reader's own progress tests (progressClient.test.ts:131-185).
 */
function suspendedProgressFrames(taskId: string, requestId: string): string[] {
  const ts = '2026-12-01T10:00:00.000Z'
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  return [
    frame('waiting', { taskId, ts }),
    frame('open', { taskId, ts }),
    frame('suspended', {
      taskId,
      requestId,
      displayName: 'Shell',
      reason: 'approval_required',
    }),
  ]
}

/**
 * The error @slack/web-api raises when chat.postMessage fails
 * (`platformErrorFromResult`), which SlackAdapter.sendMessage logs and
 * rethrows (channels/slack.ts:717-720).
 */
function slackPlatformError(error: string): Error {
  return Object.assign(new Error(`An API error occurred: ${error}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error },
  })
}

type EditCall = Parameters<ChannelAdapter['editMessage']>

function editsOf(adapter: ChannelAdapter, messageId: string): EditCall[] {
  return vi.mocked(adapter.editMessage).mock.calls.filter(call => call[1] === messageId)
}

describe('pending tool approvals are scoped to the receiving bot', () => {
  it("a mentioned /approve to bot A decides A's approval and leaves B's pending", async () => {
    const { reader, rpc } = await readerFor('slack')
    // One mcp-host session holds one waiting request, so bot B's request of
    // another task can only be raised after A's is decided.
    await primeSlackApproval(reader, rpc, SLACK_BOT_A, 'approval-a')

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'approve-a', '/approve', true))

    expect(approvedRequestIds(rpc)).toEqual(['approval-a'])

    await primeSlackApproval(reader, rpc, SLACK_BOT_B, 'approval-b')
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'approve-b', '/approve', true))

    expect(approvedRequestIds(rpc)).toEqual(['approval-a', 'approval-b'])
  })

  it("bot B's pending approval does not replace bot A's", async () => {
    const { reader, rpc, sent } = await readerFor('slack')
    await primeSlackApprovalThroughBothBots(reader, rpc, 'approval-shared')

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'deny-b', '/deny', true))
    expect(vi.mocked(rpc.sendDenial).mock.calls.map(call => call[1])).toEqual(['approval-shared'])

    // A's entry was not replaced by B's prompt and survived B's decision: A's
    // command reaches mcp-host, which refuses it with the code of X13 because
    // the request is already decided.
    vi.mocked(rpc.sendApproval).mockResolvedValueOnce({
      success: false,
      error: 'No pending approval for request approval-shared',
      code: 'approval_not_pending',
      outcomeUnknown: false,
    })
    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'approve-a', '/approve', true))
    expect(approvedRequestIds(rpc)).toEqual(['approval-shared'])
    expect(sent.at(-1)?.content).toBe(
      'Failed to send approval: No pending approval for request approval-shared'
    )

    // The refusal removed A's entry: the next command finds nothing.
    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'approve-a-2', '/approve', true))
    expect(sent.at(-1)?.content).toBe(NO_PENDING_REPLY)
    expect(approvedRequestIds(rpc)).toEqual(['approval-shared'])
  })

  it("a mentioned /approve to bot A decides nothing when only bot B's approval is pending", async () => {
    const { reader, rpc, sent } = await readerFor('slack')
    await primeSlackApproval(reader, rpc, SLACK_BOT_B, 'approval-b')

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'approve-a', '/approve', true))

    // The command reached the approval handler, which found nothing for bot A.
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(sent.at(-1)?.content).toBe(NO_PENDING_REPLY)
    expect(rpc.sendApproval).not.toHaveBeenCalled()

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'approve-b', '/approve', true))

    expect(approvedRequestIds(rpc)).toEqual(['approval-b'])
  })

  it("a button press picks the receiving channel's pending approval", async () => {
    const { reader, rpc, sent } = await readerFor('slack')
    // One mcp-host session holds one waiting request, so bot B's request of
    // another task can only be raised after A's is decided.
    await primeSlackApproval(reader, rpc, SLACK_BOT_A, 'approval-a')
    const approveA = approveButtonValue(sent.at(-1))

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'button-a', approveA, false))

    expect(approvedRequestIds(rpc)).toEqual(['approval-a'])

    await primeSlackApproval(reader, rpc, SLACK_BOT_B, 'approval-b')
    const approveB = approveButtonValue(sent.at(-1))
    expect(approveA).not.toBe(approveB)
    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'button-b', approveB, false))

    expect(approvedRequestIds(rpc)).toEqual(['approval-a', 'approval-b'])
  })

  it("bot A's approve button token sent through bot B decides nothing", async () => {
    const { reader, rpc, sent } = await readerFor('slack')
    await primeSlackApprovalThroughBothBots(reader, rpc, 'approval-a')
    // The first prompt is bot A's.
    const approveA = approveButtonValue(sent.at(-2))
    expect(approveA).not.toBe(approveButtonValue(sent.at(-1)))

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'button-cross', approveA, false))

    // Witness: the token reached the approval handler, which found no entry of
    // bot B for it.
    expect(sent.at(-1)?.content).toBe(NO_PENDING_REPLY)
    expect(rpc.sendApproval).not.toHaveBeenCalled()

    // Witness: the token was live. The same value through bot A decides A's approval.
    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'button-a', approveA, false))
    expect(approvedRequestIds(rpc)).toEqual(['approval-a'])
  })

  it('two bots in one Telegram group each decide their own pending approval', async () => {
    const { reader, rpc } = await readerFor('telegram')

    // One mcp-host session holds one waiting request, so bot B's request of
    // another task can only be raised after A's is decided.
    vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval('approval-a', 'task-a'))
    await reader.handleMessages([telegramGroupMessage(TELEGRAM_BOT_A, 71, 'run the tool')])

    await reader.handleMessages([telegramGroupMessage(TELEGRAM_BOT_A, 73, '/approve@bot_a')])

    expect(approvedRequestIds(rpc)).toEqual(['approval-a'])

    vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval('approval-b', 'task-b'))
    await reader.handleMessages([telegramGroupMessage(TELEGRAM_BOT_B, 72, 'run the tool')])
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    await reader.handleMessages([telegramGroupMessage(TELEGRAM_BOT_B, 74, '/approve@bot_b')])

    expect(approvedRequestIds(rpc)).toEqual(['approval-a', 'approval-b'])
  })

  it('channels that share a bot share its pending approval', async () => {
    const { reader, rpc, sent } = await readerFor('telegram')

    vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval('approval-a', 'task-a'))
    await reader.handleMessages([telegramGroupMessage(TELEGRAM_BOT_A, 81, 'run the tool')])
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)

    // Another bot id is another bot: its addressed command finds nothing pending.
    await reader.handleMessages([telegramGroupMessage(TELEGRAM_BOT_B, 82, '/approve@bot_b')])
    expect(sent.at(-1)?.content).toBe(NO_PENDING_REPLY)
    expect(rpc.sendApproval).not.toHaveBeenCalled()

    // Bot A through its second channel decides the approval raised through the first.
    await reader.handleMessages([telegramGroupMessage(TELEGRAM_BOT_A2, 83, '/approve@bot_a')])
    expect(approvedRequestIds(rpc)).toEqual(['approval-a'])
  })

  it('a pending approval and a command without a provider target still match', async () => {
    // Email messages carry no provider identity, so neither the pending entry
    // nor the command has a receiving channel in its scope.
    const { reader, rpc } = await readerFor('email')
    const emailMessage = (messageId: string, content: string): Message => ({
      channelType: 'email',
      channelId: 'agent@example.com',
      sender: 'user@example.com',
      content,
      timestamp: new Date('2026-11-30T10:00:00.000Z'),
      messageId,
    })

    vi.mocked(rpc.sendMessage).mockResolvedValueOnce(
      waitingApproval('approval-email', 'task-email')
    )
    await reader.handleMessages([emailMessage('email-1', 'run the tool')])
    expect(rpc.sendMessage).toHaveBeenCalledOnce()

    await reader.handleMessages([emailMessage('email-2', '/approve')])

    expect(approvedRequestIds(rpc)).toEqual(['approval-email'])
  })

  describe('entries written by the production approval paths', () => {
    // The state of each task as mcp-host would report it. getTaskResult reads
    // it by taskId, because the Slack and Teams polling fallback also calls
    // getTaskResult (main.ts startResultPollingFallback).
    type McpHostTask = { state: 'waiting' | 'running'; requestId: string; userId: string }
    let tasks: Map<string, McpHostTask>
    let streamControllers: ReadableStreamDefaultController<Uint8Array>[]
    let fetchStub: Mock<typeof fetch>

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      tasks = new Map()
      streamControllers = []
      fetchStub = vi.fn<typeof fetch>(async input => {
        const url = input instanceof Request ? input.url : String(input)
        const match = PROGRESS_STREAM_URL_RE.exec(url)
        const taskId = match ? decodeURIComponent(match[1]) : undefined
        const task = taskId ? tasks.get(taskId) : undefined
        // A fetch to any other URL gets a 404, which channel-reader reports
        // through onError (progressClient.ts:109-111). Each test asserts the
        // URL of every fetch call, which is what catches a wrong URL.
        if (!taskId || !task) return new Response('not found', { status: 404 })
        const encoder = new TextEncoder()
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamControllers.push(controller)
            for (const frame of suspendedProgressFrames(taskId, task.requestId)) {
              controller.enqueue(encoder.encode(frame))
            }
            // Left open, as mcp-host keeps it open after `suspended`.
          },
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      })
      vi.stubGlobal('fetch', fetchStub)
    })

    afterEach(() => {
      for (const controller of streamControllers) controller.close()
      vi.unstubAllGlobals()
      // Discards the pending fake setTimeout of every polling loop.
      vi.useRealTimers()
    })

    /** Answers getTaskResult and sendApproval the way mcp-host does. */
    function answerAsMcpHost(rpc: ReturnType<typeof rpcClient>): void {
      vi.mocked(rpc.getTaskResult).mockImplementation(async taskId => {
        const task = tasks.get(taskId)
        if (task?.state === 'waiting') {
          // mcp-host/src/main.ts:2471-2478, projectTaskResultApproval
          // (mcp-host/src/messageHandler.ts:62-78).
          return {
            success: true,
            status: 'waiting_approval',
            approval: {
              taskId,
              requestId: task.requestId,
              userId: task.userId,
              notification: `The agent wants to run Shell (${task.requestId}).`,
            },
            model: 'fixture-model',
          }
        }
        // A task that is processing, or unknown (mcp-host/src/main.ts:2508-2512).
        return { success: true, status: 'pending' }
      })
      const decided = new Set<string>()
      vi.mocked(rpc.sendApproval).mockImplementation(async (_userId, requestId) => {
        // mcp-host deletes the entry of a decided request
        // (mcp-host/src/agent/stateMachine.ts:1230), so a second decision of
        // it is refused (:1204-1206) with the code of X13.
        if (decided.has(requestId)) {
          return {
            success: false,
            error: `No pending approval for request ${requestId}`,
            code: 'approval_not_pending',
            outcomeUnknown: false,
          }
        }
        decided.add(requestId)
        for (const task of tasks.values()) {
          if (task.requestId === requestId) task.state = 'running'
        }
        return { success: true }
      })
    }

    /**
     * Primes one pending approval the way production does: mcp-host accepts
     * the async send (mcp-host/src/messageHandler.ts:343-347) and its progress
     * stream suspends, so channel-reader registers the entry in
     * deliverApprovalPrompt. Returns the status message id and the first edit
     * of that status message, which carries the prompt.
     */
    async function primeAsync(
      reader: ChannelReader,
      rpc: ReturnType<typeof rpcClient>,
      adapter: ChannelAdapter,
      handoff: SlackMessageHandoff | TeamsMessageHandoff,
      requestId: string
    ): Promise<{ statusMessageId: string; prompt: EditCall }> {
      const taskId = `task-${requestId}`
      tasks.set(taskId, { state: 'waiting', requestId, userId: handoff.providerUserId })
      vi.mocked(rpc.sendMessage).mockResolvedValueOnce({
        success: true,
        taskId,
        status: 'pending',
      })
      const postsBefore = vi.mocked(adapter.sendMessage).mock.calls.length
      const delivered =
        'serviceUrl' in handoff
          ? reader.handleTeamsHandoff(handoff)
          : reader.handleSlackHandoff(handoff)
      await expect(delivered).resolves.toEqual({ ok: true })

      const posts = vi.mocked(adapter.sendMessage).mock
      expect(posts.calls).toHaveLength(postsBefore + 1)
      expect(posts.calls.at(-1)?.[1]).toBe(PROCESSING_STATUS)
      const statusMessageId = await posts.results.at(-1)?.value
      expect(statusMessageId).toEqual(expect.any(String))

      // Liveness witness: onSuspended ran deliverApprovalPrompt for this task,
      // the only caller that edits the status with the prompt. The text holds
      // this prompt's own requestId, so B's prime cannot pass on A's edit.
      await vi.waitFor(() => {
        expect(editsOf(adapter, statusMessageId).map(call => call[2])).toContainEqual(
          expect.stringContaining(`(${requestId})`)
        )
      })
      const prompt = editsOf(adapter, statusMessageId)[0]
      expect(prompt[2]).toContain(`(${requestId})`)
      return { statusMessageId, prompt }
    }

    it('Slack entries written when the progress stream suspends are scoped to the receiving bot', async () => {
      const { reader, rpc, adapter, sent } = await readerFor('slack')
      answerAsMcpHost(rpc)
      // One chat message seen by both bots: mcp-host answers the second
      // delivery with the task of the first (mcp-host/src/messageHandler.ts:414-421).
      await primeAsync(
        reader,
        rpc,
        adapter,
        slackHandoff(SLACK_BOT_A, 'prime-approval', 'run the tool', true),
        'approval-shared'
      )
      await primeAsync(
        reader,
        rpc,
        adapter,
        slackHandoff(SLACK_BOT_B, 'prime-approval', 'run the tool', true),
        'approval-shared'
      )

      await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'approve-a', '/approve', true))

      expect(approvedRequestIds(rpc)).toEqual(['approval-shared'])

      // B's command decides B's own entry, which A's decision left in place;
      // mcp-host refuses it because the request is already decided.
      await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'approve-b', '/approve', true))

      expect(approvedRequestIds(rpc)).toEqual(['approval-shared', 'approval-shared'])
      expect(sent.at(-1)?.content).toBe(
        'Failed to send approval: No pending approval for request approval-shared'
      )
      // Both entries came from the async path: one stream per delivery,
      // opened on the producer's URL, after an async send.
      expect(fetchStub.mock.calls.map(call => String(call[0]))).toEqual([
        progressStreamUrl('task-approval-shared'),
        progressStreamUrl('task-approval-shared'),
      ])
      expect(vi.mocked(rpc.sendMessage).mock.calls.map(call => call[1])).toEqual([
        expect.objectContaining({ async: true }),
        expect.objectContaining({ async: true }),
      ])
    })

    it('Slack entries written by the synchronous fallback are scoped to the receiving bot', async () => {
      const { reader, rpc, adapter, sent } = await readerFor('slack')
      answerAsMcpHost(rpc)
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const statusPostErrors: Error[] = []

      // One chat message seen by both bots: mcp-host answers the second
      // delivery with the task of the first (mcp-host/src/messageHandler.ts:414-421).
      for (const bot of [SLACK_BOT_A, SLACK_BOT_B]) {
        const requestId = 'approval-shared'
        const taskId = `task-${requestId}`
        // mcp-host accepts the async send, the status post fails, and
        // channel-reader resends synchronously (main.ts handleMessages fallback).
        vi.mocked(rpc.sendMessage)
          .mockResolvedValueOnce({ success: true, taskId, status: 'pending' })
          .mockResolvedValueOnce(waitingApproval(requestId, taskId))
        const statusPostError = slackPlatformError('channel_not_found')
        statusPostErrors.push(statusPostError)
        vi.mocked(adapter.sendMessage).mockRejectedValueOnce(statusPostError)
        await expect(
          reader.handleSlackHandoff(slackHandoff(bot, `prime-${requestId}`, 'run the tool', true))
        ).resolves.toEqual({ ok: true })
      }

      await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'approve-a', '/approve', true))

      expect(approvedRequestIds(rpc)).toEqual(['approval-shared'])

      // B's command decides B's own entry, which A's decision left in place;
      // mcp-host refuses it because the request is already decided.
      await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'approve-b', '/approve', true))

      expect(approvedRequestIds(rpc)).toEqual(['approval-shared', 'approval-shared'])
      expect(sent.at(-1)?.content).toBe(
        'Failed to send approval: No pending approval for request approval-shared'
      )
      // Witnesses that each entry came from the fallback write: an async send,
      // the logged fallback, then a synchronous resend.
      expect(vi.mocked(rpc.sendMessage).mock.calls.map(call => call[1]?.async === true)).toEqual([
        true,
        false,
        true,
        false,
      ])
      // The fallback logs through logCaughtError (safeLog.ts): one JSON line
      // with the error's summary, not the raw error.
      expect(
        consoleError.mock.calls
          .filter(call => String(call[0]).includes('"msg":"progress_flow_failed"'))
          .map(call => JSON.parse(String(call[0])))
      ).toEqual([
        { level: 'error', msg: 'progress_flow_failed', ...caughtErrorSummary(statusPostErrors[0]) },
        { level: 'error', msg: 'progress_flow_failed', ...caughtErrorSummary(statusPostErrors[1]) },
      ])
      // No progress stream opened, so no entry came from deliverApprovalPrompt.
      expect(fetchStub).not.toHaveBeenCalled()
    })

    const TEAMS_BOT_A = target('teams-a')
    const TEAMS_BOT_B = target('teams-b')

    /**
     * A Teams hand-off with the fields the real producer always sends,
     * handoffTeamsMessageToChannelReader
     * (workflow-approval-request-reader/src/channelReaderClient.ts:209-244),
     * except providerThreadRootId: the producer sends it as a string or null,
     * and this helper leaves it out, so channel-reader reads the thread from
     * providerConversationId. The user, tenant, channel, conversation, channel
     * type, reply-to and serviceUrl values are those of the reader's test
     * (workflow-approval-request-reader/test/server.test.ts:1126-1177). Both bots
     * sit in the same Teams channel thread and the same user writes to both.
     */
    function teamsHandoff(
      providerTarget: ProviderTargetIdentity,
      activityId: string,
      content: string
    ): TeamsMessageHandoff {
      return {
        kind: 'teams.message',
        content,
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: '19:channel-1@thread.tacv2',
        providerConversationId: '19:channel-1@thread.tacv2;messageid=root-post-1',
        providerReplyToMessageId: 'root-post-1',
        providerChannelType: 'channel',
        providerEventId: `teams:tenant-1:19:channel-1@thread.tacv2:${activityId}`,
        providerMessageId: activityId,
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        providerTarget,
      }
    }

    function teamsApproveValue(prompt: EditCall): string {
      const approve = prompt[3]?.teamsActions?.find(action => action.value.startsWith('tool:a:'))
      expect(approve).toBeDefined()
      return approve!.value
    }

    it("Teams card buttons decide the receiving bot's entry written when the progress stream suspends", async () => {
      const { reader, rpc, adapter, sent } = await readerFor('teams')
      answerAsMcpHost(rpc)
      // One chat message seen by both bots: mcp-host answers the second
      // delivery with the task of the first (mcp-host/src/messageHandler.ts:414-421).
      // Each approve value is read once, from the first edit of that bot's
      // status message right after its own prime. A later read could pick up
      // a token a poll registered again (main.ts deliverApprovalPrompt).
      const primeA = await primeAsync(
        reader,
        rpc,
        adapter,
        teamsHandoff(TEAMS_BOT_A, 'prime-activity', 'run the tool'),
        'approval-shared'
      )
      const approveA = teamsApproveValue(primeA.prompt)
      const primeB = await primeAsync(
        reader,
        rpc,
        adapter,
        teamsHandoff(TEAMS_BOT_B, 'prime-activity', 'run the tool'),
        'approval-shared'
      )
      const approveB = teamsApproveValue(primeB.prompt)
      expect(primeA.statusMessageId).not.toBe(primeB.statusMessageId)
      expect(approveA).not.toBe(approveB)

      // The WARR Teams parser passes a tool-approval button value through as
      // the message content (workflow-approval-request-reader/src/decisionHandler.ts:255-262).
      await expect(
        reader.handleTeamsHandoff(teamsHandoff(TEAMS_BOT_A, 'button-activity-a', approveA))
      ).resolves.toEqual({ ok: true })

      expect(approvedRequestIds(rpc)).toEqual(['approval-shared'])

      // B's button decides B's own entry, which A's decision left in place;
      // mcp-host refuses it because the request is already decided.
      await expect(
        reader.handleTeamsHandoff(teamsHandoff(TEAMS_BOT_B, 'button-activity-b', approveB))
      ).resolves.toEqual({ ok: true })

      expect(approvedRequestIds(rpc)).toEqual(['approval-shared', 'approval-shared'])
      expect(sent.at(-1)?.content).toBe(
        'Failed to send approval: No pending approval for request approval-shared'
      )
      expect(fetchStub.mock.calls.map(call => String(call[0]))).toEqual([
        progressStreamUrl('task-approval-shared'),
        progressStreamUrl('task-approval-shared'),
      ])
      expect(vi.mocked(rpc.sendMessage).mock.calls.map(call => call[1])).toEqual([
        expect.objectContaining({ async: true }),
        expect.objectContaining({ async: true }),
      ])
    })
  })
})
