/**
 * A message is submitted to mcp-host once. When the run was accepted but its
 * status message could not be posted, the reader logs it and neither submits
 * the message again nor answers in the chat; a redelivery is not submitted
 * either.
 *
 * Mocks only at the boundary: the Host client, the progress stream factory and
 * the channel adapter (a real SlackAdapter in the case without a client).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ChannelReaderClass,
  FakeAdapter,
  TASK_ID,
  buildReader,
  channelMessage,
  settle,
  streams,
} from './approvalRunHarness'

vi.mock('../src/progressClient', async () => {
  const harness = await import('./approvalRunHarness')
  return { createProgressStream: harness.fakeCreateProgressStream }
})

let ChannelReader: ChannelReaderClass

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
})

describe('a run whose start cannot be shown', () => {
  let errors: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function logged(msg: string): Array<Record<string, unknown>> {
    return errors.mock.calls
      .map(call => call[0])
      .filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(line => line.msg === msg)
  }

  describe.each(['slack', 'teams', 'telegram'] as const)('on %s', channelType => {
    it.each([
      [
        'throws',
        async () => {
          throw new Error('channel_not_found')
        },
        'channel_not_found',
      ],
      [
        'returns no message id',
        async () => undefined,
        'the status message was posted without a message id',
      ],
    ])('submits the message once when the status message %s', async (_case, post, reason) => {
      const fake = new FakeAdapter(channelType)
      const sendMessage = vi.mocked(fake.adapter.sendMessage).mockImplementation(post)
      const { reader, rpc } = buildReader(ChannelReader, [fake.adapter])
      const message = channelMessage(channelType, 'run the tool')

      await reader.handleMessages([message])
      await reader.handleMessages([message])
      await settle()

      // The one chat call is the status message itself, with the run's id.
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(sendMessage.mock.calls[0]?.[4]).toEqual({ runId: TASK_ID })
      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
      expect(logged('run_start_failed')).toEqual([
        expect.objectContaining({ taskId: TASK_ID, channelType, message: reason }),
      ])
      expect(logged('progress_flow_failed')).toEqual([])
      expect(streams).toHaveLength(0)
    })
  })

  it('submits the message once when Slack has no client', async () => {
    const { SlackAdapter } = await import('../src/channels/slack')
    const adapter = new SlackAdapter()
    const sendMessage = vi.spyOn(adapter, 'sendMessage')
    const { reader, rpc } = buildReader(ChannelReader, [adapter])

    await reader.handleMessages([channelMessage('slack', 'run the tool')])

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage.mock.calls[0]?.[4]).toEqual({ runId: TASK_ID })
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(logged('run_start_failed')).toEqual([
      expect.objectContaining({ taskId: TASK_ID, channelType: 'slack' }),
    ])
  })

  it('submits the message once when the send itself throws', async () => {
    const fake = new FakeAdapter('telegram')
    const { reader, rpc } = buildReader(ChannelReader, [fake.adapter])
    rpc.sendMessage.mockRejectedValue(new Error('unexpected answer'))
    const message = channelMessage('telegram', 'run the tool')

    await reader.handleMessages([message])
    await reader.handleMessages([message])

    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(logged('progress_flow_failed')).toEqual([
      expect.objectContaining({ message: 'unexpected answer' }),
    ])
    expect(fake.sent).toEqual([])
  })
})
