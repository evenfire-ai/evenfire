import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff, TeamsHandoffRequest } from '../src/handoffServer'
import type { ChannelReaderOptions } from '../src/main'
import type { MessageResponse } from '../src/rpcClient'
import type { ChannelAdapter, Message } from '../src/types'

/**
 * SEC-P1 (T-SEC-1): the text of a workflow result is posted to Slack as plain
 * `text`, where `<!channel>`, `<!here>`, `<@U…>` and `<#C…>` are live. The
 * reader escapes it on Slack only; Teams and Telegram receive it as it is. The
 * Slack case runs the real SlackAdapter over a fake Web client, from the
 * hand-off of the result button press.
 */

const providers = vi.hoisted(() => ({
  slack: { postMessage: undefined as unknown as ReturnType<typeof vi.fn> },
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    return {
      auth: {
        test: vi.fn().mockResolvedValue({ user: 'bot', user_id: 'U_BOT', team_id: 'T0FIXTURE' }),
      },
      chat: { postMessage: providers.slack.postMessage, update: vi.fn() },
      files: { uploadV2: vi.fn() },
    }
  }),
}))

let ChannelReader: typeof import('../src/main').ChannelReader
let SlackAdapter: typeof import('../src/channels/slack').SlackAdapter

beforeAll(async () => {
  // The reader reads the config when it loads.
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
  ;({ SlackAdapter } = await import('../src/channels/slack'))
})

/** A workflow result whose text holds the four Slack markup forms and an `&`. */
const RESULT_TEXT = 'Report for <!channel> <!here> <@U0FIXTURE> in <#C0FIXTURE|general> & co'
const ESCAPED_TEXT =
  'Report for &lt;!channel&gt; &lt;!here&gt; &lt;@U0FIXTURE&gt; in &lt;#C0FIXTURE|general&gt; &amp; co'
const RAW_FORMS = ['<!channel>', '<!here>', '<@U0FIXTURE>', '<#C0FIXTURE|general>']

const PRESS_THREAD_TS = '1700000000.000100'
const WORKFLOW_RUN_ID = '11111111-2222-4333-8444-555555555555'

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    downloadWorkflowResultByRun: vi.fn(
      async (): Promise<MessageResponse> => ({
        success: true,
        status: 'completed',
        response: RESULT_TEXT,
      })
    ),
  } as unknown as NonNullable<ChannelReaderOptions['rpcClient']>
}

function stubAdapter(channelType: 'teams' | 'telegram'): ChannelAdapter {
  return {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent-1'),
    editMessage: vi.fn(async () => undefined),
  }
}

function bindAdapter(
  reader: InstanceType<typeof ChannelReader>,
  mapKey: string,
  adapterKey: string
): void {
  ;(
    reader as unknown as { adapterKeysByCommunicationChannel: Map<string, string> }
  ).adapterKeysByCommunicationChannel.set(mapKey, adapterKey)
}

beforeEach(() => {
  providers.slack.postMessage = vi.fn(async () => ({ ok: true, ts: '1700000000.000300' }))
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the text of a workflow result (SEC-P1)', () => {
  it('is escaped as plain text when it is posted to Slack (T-SEC-1)', async () => {
    const slack = new SlackAdapter()
    await slack.connect({ slackBotToken: 'xoxb-fake-test-token' })
    const rpc = rpcClient()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack:test', slack]]),
    })
    bindAdapter(reader, 'slack:channels/slack-channel', 'slack:test')
    const press: SlackMessageHandoff = {
      kind: 'slack.message',
      content: 'Download result',
      workflowRunId: WORKFLOW_RUN_ID,
      slackEventKind: 'block_actions',
      mentionedTargetBot: true,
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'C0FIXTURE',
      providerEventId: 'slack:T0FIXTURE:C0FIXTURE:press-1',
      providerMessageTs: '1700000000.000200',
      threadTs: PRESS_THREAD_TS,
      responseThreadTs: null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-channel',
      },
    }

    await expect(reader.handleSlackHandoff(press)).resolves.toEqual({ ok: true })
    // The delivery runs detached from the hand-off answer.
    await vi.waitFor(() => expect(providers.slack.postMessage).toHaveBeenCalledTimes(1))

    expect(rpc.downloadWorkflowResultByRun).toHaveBeenCalledWith(
      expect.objectContaining({ channelType: 'slack', channelId: 'C0FIXTURE' }),
      WORKFLOW_RUN_ID
    )
    // Witness: one post, in the channel and the thread of the press.
    const payload = providers.slack.postMessage.mock.calls[0]![0] as {
      channel: string
      text: string
      thread_ts?: string
      blocks?: unknown
    }
    expect(payload).toMatchObject({ channel: 'C0FIXTURE', thread_ts: PRESS_THREAD_TS })
    expect(payload.blocks).toBeUndefined()
    expect(payload.text).toBe(ESCAPED_TEXT)
    for (const raw of RAW_FORMS) expect(payload.text).not.toContain(raw)
  })

  it('reaches Teams as it is (T-SEC-1 control)', async () => {
    const teams = stubAdapter('teams')
    const rpc = rpcClient()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['teams:test', teams]]),
    })
    bindAdapter(reader, 'teams:channels/teams-channel', 'teams:test')
    const press: TeamsHandoffRequest = {
      kind: 'teams.message',
      content: 'Download the completed workflow result',
      workflowRunId: WORKFLOW_RUN_ID,
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: 'personal-conversation-1',
      providerConversationId: 'personal-conversation-1',
      providerReplyToMessageId: 'completion-card-1',
      providerChannelType: 'personal',
      providerEventId: 'teams:tenant-1:personal-conversation-1:activity-1',
      providerMessageId: 'activity-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-channel',
      },
    }

    await expect(reader.handleTeamsHandoff(press)).resolves.toEqual({ ok: true })

    // Witness: the result was downloaded and posted once.
    expect(rpc.downloadWorkflowResultByRun).toHaveBeenCalledTimes(1)
    expect(vi.mocked(teams.sendMessage).mock.calls.map(call => call[1])).toEqual([RESULT_TEXT])
  })

  it('reaches Telegram as it is (T-SEC-1 control)', async () => {
    const telegram = stubAdapter('telegram')
    const rpc = rpcClient()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', telegram]]),
    })
    const message: Message = {
      channelType: 'telegram',
      channelId: '424242',
      sender: '123456',
      content: 'Download result',
      timestamp: new Date('2026-12-15T10:00:00Z'),
      messageId: '77',
      rawData: {},
    }

    await (
      reader as unknown as {
        deliverProviderWorkflowResult: (msg: Message, workflowRunId: string) => Promise<void>
      }
    ).deliverProviderWorkflowResult(message, WORKFLOW_RUN_ID)

    // Witness: the result was downloaded and posted once.
    expect(rpc.downloadWorkflowResultByRun).toHaveBeenCalledTimes(1)
    expect(vi.mocked(telegram.sendMessage).mock.calls.map(call => call[1])).toEqual([RESULT_TEXT])
  })
})
