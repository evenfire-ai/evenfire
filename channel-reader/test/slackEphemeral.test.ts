import { afterEach, describe, expect, it, vi } from 'vitest'
import { SlackAdapter } from '../src/channels/slack'
import type { SlackMessageHandoff } from '../src/handoffServer'
import { AUTHORIZATION_UNAVAILABLE_NOTICE, ChannelReader } from '../src/main'
import type { ChannelReaderOptions } from '../src/main'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../src/testSupport/channelAdapterBinding'

// Importing SlackAdapter pulls in ../src/config, which throws at module-load
// time when CLERUM_HOST_REF is unset. vi.hoisted runs before that import, matching
// the pattern used by src/__tests__/rpcClient.test.ts and friends.
vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

describe('SlackAdapter.sendEphemeral', () => {
  it('posts via chat.postEphemeral with both channel and user', async () => {
    const postEphemeral = vi.fn(async () => ({ ok: true }))
    const adapter = new SlackAdapter()
    // @ts-expect-error test seam: inject a minimal WebClient
    adapter.client = { chat: { postEphemeral } }

    await adapter.sendEphemeral('C0BQ94Y3MS4', 'U04PJ3R9Y5N', 'hello', null)

    expect(postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C0BQ94Y3MS4', user: 'U04PJ3R9Y5N', text: 'hello' })
    )
  })

  it('rejects with the Slack error when Slack rejects the post', async () => {
    const refusal = Object.assign(new Error('An API error occurred: user_not_in_channel'), {
      code: 'slack_webapi_platform_error',
      data: { ok: false, error: 'user_not_in_channel' },
    })
    const postEphemeral = vi.fn(async () => {
      throw refusal
    })
    const adapter = new SlackAdapter()
    // @ts-expect-error test seam
    adapter.client = { chat: { postEphemeral } }

    await expect(adapter.sendEphemeral('C1', 'U1', 'hello', null)).rejects.toBe(refusal)
    expect(postEphemeral).toHaveBeenCalledTimes(1)
  })

  it('rejects when the adapter is not connected', async () => {
    const adapter = new SlackAdapter()
    await expect(adapter.sendEphemeral('C1', 'U1', 'hello', null)).rejects.toThrow(
      'slack_not_connected'
    )
  })
})

describe('the thread of a private notice', () => {
  const ROOT_TS = '1764500000.000100'
  const MESSAGE_TS = '1764500000.000200'

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function handoff(changes: Partial<SlackMessageHandoff>): SlackMessageHandoff {
    return {
      kind: 'slack.message',
      content: 'hello bot',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'C0FIXTURE',
      providerEventId: 'slack:T0FIXTURE:C0FIXTURE:ev-1',
      providerMessageTs: MESSAGE_TS,
      threadTs: null,
      responseThreadTs: null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-a',
      },
      mentionedTargetBot: true,
      ...changes,
    }
  }
  const PRESS: Partial<SlackMessageHandoff> = {
    content: 'tool:a:clickfixturetok1',
    slackEventKind: 'block_actions',
    mentionedTargetBot: false,
  }

  /** Hands the message to a real ChannelReader and SlackAdapter; returns Slack's calls. */
  async function posted(
    message: SlackMessageHandoff,
    reason: 'unresolved' | 'error'
  ): Promise<unknown[][]> {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const postEphemeral = vi.fn(async (_args: unknown) => ({ ok: true }))
    const adapter = new SlackAdapter()
    const channel = adapterTestChannel('slack', 'slack-a')
    const authorizeProviderMessage = vi.fn(async () => ({ authorized: false, reason }))
    const reader = new ChannelReader({
      rpcClient: { authorizeProviderMessage } as unknown as NonNullable<
        ChannelReaderOptions['rpcClient']
      >,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('slack', channel), adapter]]),
      channels: [channel],
    })
    await reader.initializeAdapters(channelCredentials([channel]))
    // After the binding, whose connect clears the client: it has no token here.
    // @ts-expect-error test seam: inject a minimal WebClient
    adapter.client = { chat: { postEphemeral } }
    await expect(reader.handleSlackHandoff(message)).resolves.toEqual({ ok: true })
    await reader.flushConversationQueues()
    expect(authorizeProviderMessage).toHaveBeenCalledTimes(1)
    return postEphemeral.mock.calls
  }

  it.each<[string, Partial<SlackMessageHandoff>, string | null]>([
    ['a message in a thread', { threadTs: ROOT_TS }, ROOT_TS],
    ['a top-level message', {}, null],
    ['a root that has replies and carries its own ts', { threadTs: MESSAGE_TS }, null],
    ['a press on a card in a thread', { ...PRESS, threadTs: ROOT_TS }, ROOT_TS],
    ['a press on a top-level card', PRESS, null],
    ['a press on a top-level card that has replies', { ...PRESS, threadTs: MESSAGE_TS }, null],
  ])('%s', async (_name, changes, threadTs) => {
    const inThread = threadTs === null ? {} : { thread_ts: threadTs }
    // toStrictEqual: a thread_ts that is present and undefined is a difference.
    expect(await posted(handoff(changes), 'unresolved')).toStrictEqual([
      [
        {
          channel: 'C0FIXTURE',
          user: 'U0FIXTUREUSER',
          text: expect.stringContaining("I can't accept messages from this Slack account."),
          ...inThread,
        },
      ],
    ])
    expect(await posted(handoff(changes), 'error')).toStrictEqual([
      [
        {
          channel: 'C0FIXTURE',
          user: 'U0FIXTUREUSER',
          text: AUTHORIZATION_UNAVAILABLE_NOTICE,
          ...inThread,
        },
      ],
    ])
  })
})
