import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter } from '../types'
import approvalCommandCases from './fixtures/approval-command-cases.json'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
})

type ApprovalCommandCase = { text: string; isCommand: boolean }

const CASES: ApprovalCommandCase[] = approvalCommandCases

const MENTION_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'

// The reply of the tool approval handler when no tool approval is pending
// (`handleApprovalCommand` in `../main.ts`).
const NO_PENDING =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'

const completedResponse: MessageResponse = {
  success: true,
  status: 'completed',
  response: 'ok',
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

type ApprovalEntryPoints = {
  handleApprovalCommand: (...args: unknown[]) => Promise<void>
  workflowApprovalCoordinator: { handleDecisionCommand: (...args: unknown[]) => Promise<void> }
}

/** The Slack CommunicationChannel the hand-offs name, in their workspace. */
const SLACK_CHANNEL = adapterTestChannel('slack', 'slack-a', {
  spec: { slackSettings: { workspaceId: 'T0FIXTURE' } },
})

async function instrumentedReader() {
  const rpc = rpcClient()
  const sent: string[] = []
  const adapter: ChannelAdapter = {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    lookUpNames: noSlackNames,
    fetchMessages: vi.fn(async () => []),
    // The Slack context read (PR11) of a mention finds an empty conversation.
    readHistory: vi.fn(async () => []),
    readThread: vi.fn(async () => undefined),
    sendMessage: vi.fn(async (_channelId, content) => {
      sent.push(content)
      return `sent-${sent.length}`
    }),
    editMessage: vi.fn(async () => undefined),
  }
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map([[channelAdapterKey('slack', SLACK_CHANNEL), adapter]]),
    channels: [SLACK_CHANNEL],
  })
  // Bind the channel to the injected adapter, as the production adapter pass does.
  await reader.initializeAdapters(channelCredentials([SLACK_CHANNEL]))
  const internals = reader as unknown as ApprovalEntryPoints
  // Call-through spies: the real handlers run, the spies only count entries.
  const handleApprovalCommand = vi.spyOn(internals, 'handleApprovalCommand')
  const handleDecisionCommand = vi.spyOn(
    internals.workflowApprovalCoordinator,
    'handleDecisionCommand'
  )
  return { reader, rpc, sent, handleApprovalCommand, handleDecisionCommand }
}

function slackHandoff(
  index: number,
  content: string,
  mentionedTargetBot: boolean
): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: `slack:T0FIXTURE:C0FIXTURE:case-${index}-${mentionedTargetBot}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: null,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-a',
    },
    mentionedTargetBot,
  }
}

describe('channel-reader approval command set', () => {
  it('a mentioned Slack hand-off reaches an approval handler exactly when the shared case list says it is a command', async () => {
    let casesRun = 0
    let toolHandlerCases = 0
    let workflowHandlerCases = 0
    for (const [index, { text, isCommand }] of CASES.entries()) {
      const { reader, rpc, sent, handleApprovalCommand, handleDecisionCommand } =
        await instrumentedReader()

      await reader.handleSlackHandoff(slackHandoff(index, text, true))
      // The hand-off returns at enqueue; a chat message's job now awaits the
      // Slack context read (PR11) before it forwards, so wait for the queue.
      await reader.flushConversationQueues()

      expect(rpc.authorizeProviderMessage, text).toHaveBeenCalledOnce()
      const handlerCalls =
        handleApprovalCommand.mock.calls.length + handleDecisionCommand.mock.calls.length
      expect(handlerCalls, text).toBe(isCommand ? 1 : 0)
      expect(vi.mocked(rpc.sendMessage).mock.calls.length, text).toBe(isCommand ? 0 : 1)
      expect(sent, text).not.toContain(MENTION_NOTICE)
      // Outcomes, not only entries: the tool handler ran to its no-pending
      // reply, and the workflow handler asked mcp-host for the pending approval.
      expect(sent.includes(NO_PENDING), text).toBe(handleApprovalCommand.mock.calls.length === 1)
      expect(vi.mocked(rpc.resolveWorkflowApproval).mock.calls.length, text).toBe(
        handleDecisionCommand.mock.calls.length
      )
      toolHandlerCases += handleApprovalCommand.mock.calls.length
      workflowHandlerCases += handleDecisionCommand.mock.calls.length
      casesRun += 1
    }
    expect(casesRun).toBe(CASES.length)
    expect(casesRun).toBeGreaterThan(0)
    // Witness: each handler branch was taken by at least one case, so the two
    // outcome assertions above were not all satisfied by absent calls.
    expect(toolHandlerCases).toBeGreaterThan(0)
    expect(workflowHandlerCases).toBeGreaterThan(0)
  })

  it('an unmentioned Slack hand-off gets the notice exactly when the shared case list says it is a command', async () => {
    let casesRun = 0
    for (const [index, { text, isCommand }] of CASES.entries()) {
      const { reader, rpc, sent, handleApprovalCommand, handleDecisionCommand } =
        await instrumentedReader()

      await reader.handleSlackHandoff(slackHandoff(index, text, false))
      await reader.flushConversationQueues()

      expect(rpc.authorizeProviderMessage, text).toHaveBeenCalledOnce()
      expect(handleApprovalCommand, text).not.toHaveBeenCalled()
      expect(handleDecisionCommand, text).not.toHaveBeenCalled()
      expect(sent.filter(content => content === MENTION_NOTICE).length, text).toBe(
        isCommand ? 1 : 0
      )
      expect(vi.mocked(rpc.sendMessage).mock.calls.length, text).toBe(isCommand ? 0 : 1)
      casesRun += 1
    }
    expect(casesRun).toBe(CASES.length)
    expect(casesRun).toBeGreaterThan(0)
  })
})
