/**
 * The replies to a tool or workflow decision that mcp-host refuses. Each reply
 * is a fixed text chosen by the result's code; the Host's message is logged and
 * reaches no chat call.
 *
 * Mocks only at the boundary: the Host client, the progress stream factory and
 * the channel adapter.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderIdentity } from '../src/types'
import {
  type ChannelReaderClass,
  type Run,
  channelMessage,
  startRun,
  streams,
} from './approvalRunHarness'

vi.mock('../src/progressClient', async () => {
  const harness = await import('./approvalRunHarness')
  return { createProgressStream: harness.fakeCreateProgressStream }
})

let ChannelReader: ChannelReaderClass
let WorkflowApprovalCoordinator: typeof import('../src/workflowApprovalCoordinator').WorkflowApprovalCoordinator

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
  ;({ WorkflowApprovalCoordinator } = await import('../src/workflowApprovalCoordinator'))
})

const HOST_TEXT = 'No pending approval for request approval-A at /srv/host/state'
const REQUEST_ID = 'approval-A'
const WORKFLOW_REQUEST_ID = '11111111-2222-4333-8444-555555555555'
const NOT_PENDING = 'This approval request is no longer pending.'
const NOT_RECORDED =
  "I couldn't record your decision. Please try again. If it keeps happening, contact your admin."
const DENIAL_NOT_SAVED = "The tool will not be executed, but I couldn't save your denial."
const UNCONFIRMED =
  'I could not confirm whether your choice was applied. If this task continues or finishes here, it was applied. If it is still waiting for approval, choose again.'
const WORKFLOW_NOT_RECORDED =
  "I couldn't record your workflow decision. Please try again. If it keeps happening, contact your admin."

type DecisionCall = (
  message: ReturnType<typeof channelMessage>,
  command: '/approve' | '/deny',
  unknownOutcomeCopy: 'neutral' | 'failure',
  actionToken?: string
) => Promise<void>

/** A press carries the prompt's token; a typed command does not. */
async function decide(
  run: Run,
  command: '/approve' | '/deny',
  how: 'typed' | 'pressed'
): Promise<void> {
  const call = run.reader.handleApprovalCommand.bind(run.reader) as unknown as DecisionCall
  const entry = run.entry()
  if (!entry) throw new Error('the run stored no approval entry')
  await call(
    channelMessage('slack', command),
    command,
    how === 'pressed' ? 'neutral' : 'failure',
    how === 'pressed' ? entry.actionToken : undefined
  )
}

function chatTexts(run: Run): string[] {
  return [...run.fake.editTexts(), ...run.fake.sent.map(sent => sent.content)]
}

describe('texts of a refused decision', () => {
  let warns: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function logged(msg: string): Array<Record<string, unknown>> {
    return warns.mock.calls
      .map(call => call[0])
      .filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(line => line.msg === msg)
  }

  describe.each(['typed', 'pressed'] as const)('a %s tool decision', how => {
    it.each([
      ['/approve', 'approval_not_pending', NOT_PENDING, 0],
      ['/deny', 'approval_not_pending', NOT_PENDING, 0],
      ['/approve', undefined, NOT_RECORDED, 1],
      ['/deny', undefined, NOT_RECORDED, 1],
      ['/deny', 'denial_not_saved', DENIAL_NOT_SAVED, 1],
    ] as const)('%s refused with code %s', async (command, code, text, entriesAfter) => {
      const refusal = async () => ({
        success: false,
        error: HOST_TEXT,
        outcomeUnknown: false,
        ...(code ? { code } : {}),
      })
      const run = await startRun(ChannelReader, { sendApproval: refusal, sendDenial: refusal })
      await run.suspended(REQUEST_ID)
      expect(run.entryCount()).toBe(1)

      await decide(run, command, how)

      const call = command === '/approve' ? run.rpc.sendApproval : run.rpc.sendDenial
      expect(call).toHaveBeenCalledTimes(1)
      expect(run.fake.sent.at(-1)?.content).toBe(text)
      expect(run.entryCount()).toBe(entriesAfter)
      expect(logged('approval_decision_refused')).toEqual([
        expect.objectContaining({
          requestId: REQUEST_ID,
          errorCode: code ?? null,
          message: HOST_TEXT,
        }),
      ])
      expect(chatTexts(run).join('\n')).not.toContain(HOST_TEXT)
    })

    it.each(['/approve', '/deny'] as const)('%s whose call threw', async command => {
      const thrown = async () => ({
        success: false,
        error: 'connect ECONNREFUSED 10.0.0.7',
        outcomeUnknown: true,
      })
      const run = await startRun(ChannelReader, { sendApproval: thrown, sendDenial: thrown })
      await run.suspended(REQUEST_ID)

      await decide(run, command, how)

      expect(run.fake.sent.at(-1)?.content).toBe(how === 'pressed' ? UNCONFIRMED : NOT_RECORDED)
      expect(run.entryCount()).toBe(1)
      expect(logged('approval_decision_refused')).toHaveLength(1)
      expect(chatTexts(run).join('\n')).not.toContain('ECONNREFUSED')
    })
  })

  it.each(['typed', 'pressed'] as const)('a %s workflow decision', async how => {
    const sendWorkflowApprovalDecision = vi.fn(async () => ({ success: false, error: HOST_TEXT }))
    const sendReply = vi.fn(async (_message: unknown, _content: string) => undefined)
    const coordinator = new WorkflowApprovalCoordinator({
      rpcClient: {
        sendWorkflowApprovalDecision,
        resolveWorkflowApproval: vi.fn(async () => ({ approvalRequestId: WORKFLOW_REQUEST_ID })),
      } as never,
      notificationDeliveryClient: null,
      getBoundAdapterForChannel: () => undefined,
      getChannels: () => [],
      sendReply,
    })
    const providerIdentity = {
      medium: 'slack' as const,
      providerUserId: 'U1',
      providerWorkspaceId: 'T1',
      providerChannelId: 'C1',
      providerEventId: 'Ev1',
      providerTarget: {
        hostRef: 'chatllm',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-channel',
      },
    } satisfies ProviderIdentity
    const message = channelMessage('slack', 'approve')

    if (how === 'typed') {
      await coordinator.handleDecisionCommand(message, {
        recipeName: 'daily-report',
        decision: 'approve',
        providerIdentity,
      })
    } else {
      await coordinator.handleDecisionCallback(message, {
        approvalRequestId: WORKFLOW_REQUEST_ID,
        decision: 'approve',
        providerIdentity,
      })
    }

    expect(sendWorkflowApprovalDecision).toHaveBeenCalledTimes(1)
    expect(sendReply.mock.calls.map(call => call[1])).toEqual([WORKFLOW_NOT_RECORDED])
    expect(logged('workflow_decision_refused')).toEqual([
      expect.objectContaining({
        approvalRequestId: WORKFLOW_REQUEST_ID,
        message: HOST_TEXT,
      }),
    ])
  })
})
