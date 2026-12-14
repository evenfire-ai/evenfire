/**
 * The texts a user sees when mcp-host refuses a message, and when a run or a
 * workflow result download fails. Each is fixed and chosen by `retryable`; the
 * Host's message is logged and reaches no chat call.
 *
 * Mocks only at the boundary: the Host client, the progress stream factory and
 * the channel adapter.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '../src/types'
import {
  type ChannelReaderClass,
  FakeAdapter,
  type HostAnswer,
  type Run,
  TASK_ID,
  buildReader,
  channelMessage,
  settle,
  startRun,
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

const POLL = 2_000
const HOST_TEXT = 'provider said no at /srv/host/agent.ts'
const TRY_AGAIN =
  "⚠️ Sorry, I couldn't finish this request because of a temporary problem. Please try again."
const ASK_ADMIN =
  "⚠️ Sorry, I couldn't finish this request. If it keeps happening, contact your admin."
const START_UNCONFIRMED =
  "I couldn't confirm that this request started. Please wait a few minutes before sending it again."
const NOT_PROCESSED = "I couldn't process this message. If it keeps happening, contact your admin."
const DOWNLOAD_FAILED = 'Workflow result could not be downloaded.'
const WORKFLOW_RUN_ID = '11111111-2222-4333-8444-555555555555'

function chatTexts(run: Pick<Run, 'fake'>): string[] {
  return [...run.fake.editTexts(), ...run.fake.sent.map(sent => sent.content)]
}

describe('run error texts', () => {
  let errors: ReturnType<typeof vi.spyOn>
  let warns: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function logged(msg: string): Array<Record<string, unknown>> {
    return [...errors.mock.calls, ...warns.mock.calls]
      .map(call => call[0])
      .filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(line => line.msg === msg)
  }

  describe.each(['slack', 'teams', 'telegram'] as const)('a failed run on %s', channelType => {
    it.each([
      [true, TRY_AGAIN],
      [false, ASK_ADMIN],
      // An older mcp-host sends no `retryable`.
      [undefined, ASK_ADMIN],
    ])('a stored error result with retryable %s', async (retryable, text) => {
      const run = await startRun(ChannelReader, { channelType })
      const error = { code: 'llm_error', message: HOST_TEXT, retryable }
      run.host.answer = (): HostAnswer => ({ success: false, status: 'completed', error })

      await vi.advanceTimersByTimeAsync(POLL)

      expect(run.fake.lastApplied()?.content).toBe(text)
      expect(logged('run_failed')).toEqual([
        expect.objectContaining({ taskId: TASK_ID, errorCode: 'llm_error', message: HOST_TEXT }),
      ])
      expect(chatTexts(run).join('\n')).not.toContain(HOST_TEXT)
    })

    it.each([
      [true, TRY_AGAIN],
      [false, ASK_ADMIN],
      [undefined, ASK_ADMIN],
    ])('a failed event with retryable %s', async (retryable, text) => {
      const run = await startRun(ChannelReader, { channelType })

      await run.stream.emitTerminal({
        taskId: TASK_ID,
        status: 'failed',
        error: { code: 'tool_failed', message: HOST_TEXT, retryable, provider: 'mcp-host' },
      } as Parameters<typeof run.stream.emitTerminal>[0])
      await settle()

      expect(run.fake.lastApplied()?.content).toBe(text)
      expect(logged('run_failed')).toEqual([
        expect.objectContaining({ taskId: TASK_ID, errorCode: 'tool_failed', message: HOST_TEXT }),
      ])
      expect(chatTexts(run).join('\n')).not.toContain(HOST_TEXT)
    })

    it('a timeout event', async () => {
      const run = await startRun(ChannelReader, { channelType })

      await run.terminal('timeout')

      expect(run.fake.lastApplied()?.content).toBe(TRY_AGAIN)
    })

    // A redelivery is submitted again only after a retryable refusal.
    it.each([
      [true, START_UNCONFIRMED, 2],
      [false, NOT_PROCESSED, 1],
      [undefined, NOT_PROCESSED, 1],
    ])('a send refused with retryable %s', async (retryable, text, submits) => {
      const fake = new FakeAdapter(channelType)
      const { reader, rpc } = buildReader(ChannelReader, [fake.adapter])
      rpc.sendMessage.mockResolvedValue({
        success: false,
        error: { code: 'host_draining', message: HOST_TEXT, retryable },
      })
      const message = channelMessage(channelType, 'run the tool')

      await reader.handleMessages([message])

      expect(fake.sent.map(sent => sent.content)).toEqual([text])
      expect(logged('create_refused')).toEqual([
        expect.objectContaining({ channelType, errorCode: 'host_draining', message: HOST_TEXT }),
      ])

      await reader.handleMessages([message])
      expect(rpc.sendMessage).toHaveBeenCalledTimes(submits)
    })
  })

  describe('a workflow result download that fails', () => {
    const refused = { success: false, error: { code: 'not_found', message: HOST_TEXT } }

    function expectLogged(channelType: string): void {
      expect(logged('workflow_result_download_failed')).toEqual([
        expect.objectContaining({
          channelType,
          workflowRunId: WORKFLOW_RUN_ID,
          errorCode: 'not_found',
          message: HOST_TEXT,
        }),
      ])
    }

    it('from a download button', async () => {
      const fake = new FakeAdapter('slack')
      const { instance, rpc } = buildReader(ChannelReader, [fake.adapter])
      const download = vi.fn(async () => refused)
      Object.assign(rpc, { downloadWorkflowResultByRun: download })

      await (
        instance as unknown as {
          deliverProviderWorkflowResult(message: Message, workflowRunId: string): Promise<void>
        }
      ).deliverProviderWorkflowResult(channelMessage('slack', 'download'), WORKFLOW_RUN_ID)

      expect(download).toHaveBeenCalledTimes(1)
      expect(fake.sent.map(sent => sent.content)).toEqual([DOWNLOAD_FAILED])
      expectLogged('slack')
    })

    it('from an accepted Teams file consent', async () => {
      const { TeamsAdapter } = await import('../src/channels/teams')
      const adapter = new TeamsAdapter()
      const send = vi.spyOn(adapter, 'sendMessage').mockResolvedValue('sent-1')
      const { instance, rpc } = buildReader(ChannelReader, [adapter])
      const download = vi.fn(async () => refused)
      Object.assign(rpc, { downloadWorkflowResultByRun: download })
      ;(
        instance as unknown as { adapterKeysByCommunicationChannel: Map<string, string> }
      ).adapterKeysByCommunicationChannel.set('teams:channels/teams-channel', 'teams')

      const response = await instance.handleTeamsHandoff({
        kind: 'teams.file-consent',
        action: 'accept',
        workflowRunId: WORKFLOW_RUN_ID,
        artifactName: 'result.pdf',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: 'personal-conversation-1',
        providerConversationId: 'personal-conversation-1',
        providerReplyToMessageId: 'consent-card-1',
        providerChannelType: 'personal',
        providerEventId: 'teams:tenant-1:personal-conversation-1:activity-2',
        providerMessageId: 'activity-2',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        uploadInfo: {
          contentUrl: 'https://tenant.sharepoint.com/result.pdf',
          uploadUrl: 'https://tenant.sharepoint.com/upload/session',
          uniqueId: 'file-1',
          name: 'result.pdf',
          fileType: 'pdf',
        },
        providerTarget: {
          hostRef: 'chatllm',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-channel',
        },
      } as Parameters<typeof instance.handleTeamsHandoff>[0])

      expect(response).toEqual({ ok: true })
      expect(download).toHaveBeenCalledTimes(1)
      expect(send.mock.calls.map(call => call[1])).toEqual([DOWNLOAD_FAILED])
      expectLogged('teams')
    })
  })
})
