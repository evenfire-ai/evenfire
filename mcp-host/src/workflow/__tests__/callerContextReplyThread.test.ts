/**
 * Issue #1640 R1-M3, X110 (S115, S116; C3 rows R132-R134, R136, R137): the
 * caller context takes the reply thread from `replyThreadId` when channel-reader
 * sends the key, and from `threadId` when it does not. The workflow trigger tool
 * then binds the approval and completion notices to that thread. D16, X707
 * (D16-T2): a Teams personal chat sends its reply target the same way.
 *
 * The channel-reader bodies come from the real channel-reader payload builder
 * (fixture file header names the producing tests), not from hand-written shapes.
 */
import { type Mock, afterEach, describe, expect, it, vi } from 'vitest'
import { WorkflowTriggerTool } from '../../core/tools/workflow'
import type { WorkflowCallerContext } from '../../core/tools/workflowShared'
import type { IncomingMessage } from '../../server'
import { resolveProviderWorkflowCallerContext } from '../providerWorkflowCallerContextClient'
import { gateStep } from '../userApprovalRequester'
import {
  SLACK_CHANNEL_THREADED_REPLY,
  SLACK_CHANNEL_TOP_LEVEL_MESSAGE,
  SLACK_DM_THREADED_REPLY,
  TEAMS_CHANNEL_THREAD,
  TEAMS_CHANNEL_TOP_LEVEL_MESSAGE,
  TEAMS_PERSONAL_CHAT_REPLY,
} from './fixtures/channelReaderReplyThreadPayloads'

vi.mock('../userApprovalRequester', () => ({
  gateStep: vi.fn(),
}))

const mockedGateStep = vi.mocked(gateStep)
const fetchMock = vi.fn() as Mock
const USER_ID = '00000000-0000-4000-8000-000000000001'

function jwtWithSub(sub: string): string {
  const [recipeNamespace, recipeName] = sub.split('/')
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({ sub, recipeNamespace, recipeName, hostRefs: [sub] })
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

function getEnv(key: string): string | undefined {
  const token = jwtWithSub('sandbox-recipes/source-recipe')
  const values: Record<string, string> = {
    MCP_HOST_GATEWAY_URL: 'http://gateway:8092',
    MCP_HOST_WORKFLOW_CONTROL_TOKEN: token,
    MCP_HOST_RUNTIME_ACCESS_TOKEN: token,
    MCP_HOST_RUNTIME_REFRESH_TOKEN: 'runtime-refresh',
    CLERUM_WORKFLOW_APPROVAL_RECIPE_NAMESPACE: 'sandbox-recipes',
    CLERUM_WORKFLOW_APPROVAL_RECIPE: 'source-recipe',
  }
  return values[key]
}

function asIncoming(body: Record<string, unknown>): IncomingMessage {
  // The route hands the parsed JSON body to the caller-context resolver as is.
  return JSON.parse(JSON.stringify(body)) as IncomingMessage
}

async function callerContext(message: IncomingMessage): Promise<WorkflowCallerContext> {
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ userId: USER_ID }),
  })
  const context = await resolveProviderWorkflowCallerContext(message, getEnv)
  if (!context) throw new Error('caller context was not resolved')
  return context
}

/** Runs the trigger tool with the context and returns the workflow trigger it sent. */
async function triggerWorkflowTrigger(
  context: WorkflowCallerContext
): Promise<{ providerBinding?: unknown } & Record<string, unknown>> {
  mockedGateStep.mockResolvedValueOnce({
    approvalRequestId: '00000000-0000-4000-8000-000000000123',
    status: 'approved',
  })
  fetchMock
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: 'unique',
        target: { kind: 'user', label: 'Personal', userId: USER_ID },
      }),
    } as Response)
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        id: '9409e908-0000-4000-8000-000000000123',
        phase: 'Pending',
        triggeredAt: '2026-11-30T10:00:00.000Z',
      }),
    } as Response)
  const tool = new WorkflowTriggerTool({ getEnv, workflowCallerContext: context })
  const result = await tool.execute({ name: 'due-diligence', inputs: {} })
  expect(result.is_error).toBe(false)
  // Witness: the trigger tool call reached the broker stub and the approval gate.
  expect(fetchMock.mock.calls.map(call => call[0])).toContain(
    'http://gateway:8092/api/v1/workflows/effective-targets/resolve'
  )
  expect(mockedGateStep).toHaveBeenCalledTimes(1)
  const gateArgs = mockedGateStep.mock.calls[0][0] as {
    payloadMetadata: { workflowTrigger: { providerBinding?: unknown } & Record<string, unknown> }
  }
  return gateArgs.payloadMetadata.workflowTrigger
}

/** Runs the trigger tool with the context and returns the provider binding it sent. */
async function triggerBinding(context: WorkflowCallerContext): Promise<unknown> {
  return (await triggerWorkflowTrigger(context)).providerBinding
}

describe('caller context reply thread (X110)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
    mockedGateStep.mockReset()
  })

  it('S115: a Slack DM reply thread reaches sourceThreadId and the trigger binding', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const context = await callerContext(asIncoming(SLACK_DM_THREADED_REPLY))

    expect(context.sourceThreadId).toBe('1700000000.000200')
    expect(await triggerBinding(context)).toEqual({
      medium: 'slack',
      providerChannelId: 'D123',
      providerWorkspaceId: 'T123',
      providerThreadId: '1700000000.000200',
      communicationChannelRef: 'channels/slack-cc',
    })
  })

  it('S115: a Slack channel thread with replyInThreads:true binds the thread', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const context = await callerContext(asIncoming(SLACK_CHANNEL_THREADED_REPLY))

    expect(context.sourceThreadId).toBe('1700000000.000100')
    expect(await triggerBinding(context)).toEqual({
      medium: 'slack',
      providerChannelId: 'C123',
      providerWorkspaceId: 'T123',
      providerThreadId: '1700000000.000100',
      communicationChannelRef: 'channels/slack-cc',
    })
  })

  it('S115: a top-level channel message with a null reply thread binds no thread', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const message = asIncoming(SLACK_CHANNEL_TOP_LEVEL_MESSAGE)
    expect(message.threadId).toBeUndefined()
    expect(message.replyThreadId).toBeNull()
    const context = await callerContext(message)

    expect(context).not.toHaveProperty('sourceThreadId')
    // Witness: the context resolved and the trigger reached the broker with a binding.
    expect(context.targetUserId).toBe(USER_ID)
    expect(await triggerBinding(context)).toEqual({
      medium: 'slack',
      providerChannelId: 'C123',
      providerWorkspaceId: 'T123',
      communicationChannelRef: 'channels/slack-cc',
    })
  })

  it('D16-T2: a Teams personal chat reply id reaches sourceThreadId and the trigger binding', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const message = asIncoming(TEAMS_PERSONAL_CHAT_REPLY)
    expect(message).not.toHaveProperty('threadId')
    const context = await callerContext(message)

    expect(context.sourceThreadId).toBe('chat-reply-1')
    expect(context.conversationId).toBe('personal-conversation-1')
    const workflowTrigger = await triggerWorkflowTrigger(context)
    expect(workflowTrigger.conversationId).toBe('personal-conversation-1')
    expect(workflowTrigger.providerBinding).toEqual({
      medium: 'teams',
      providerChannelId: 'personal-conversation-1',
      providerWorkspaceId: 'tenant-1',
      providerThreadId: 'chat-reply-1',
      communicationChannelRef: 'channels/teams-cc',
    })
  })

  it.each([
    [
      'a Teams channel post answered at the top level binds no thread',
      TEAMS_CHANNEL_TOP_LEVEL_MESSAGE,
      '19:channel-1@thread.tacv2',
      { serviceUrl: 'https://smba.trafficmanager.net/amer/' },
    ],
    [
      'a Teams channel message inside a thread binds it',
      TEAMS_CHANNEL_THREAD,
      '19:channel-1@thread.tacv2;messageid=root-post-1',
      { providerThreadId: 'root-post-1' },
    ],
  ])('%s', async (_label, body, conversationId, rest) => {
    vi.stubGlobal('fetch', fetchMock)
    const workflowTrigger = await triggerWorkflowTrigger(await callerContext(asIncoming(body)))

    expect(workflowTrigger.conversationId).toBe(conversationId)
    expect(workflowTrigger.providerBinding).toEqual({
      medium: 'teams',
      providerChannelId: '19:channel-1@thread.tacv2',
      providerWorkspaceId: 'tenant-1',
      ...rest,
      communicationChannelRef: 'channels/teams-cc',
    })
  })

  it.each([
    ['a Teams channel thread', TEAMS_CHANNEL_THREAD, 'root-post-1'],
    [
      'an old channel-reader (Slack body without the key)',
      (() => {
        const body: Record<string, unknown> = { ...SLACK_CHANNEL_THREADED_REPLY }
        delete body.replyThreadId
        return body
      })(),
      '1700000000.000100',
    ],
    [
      'Telegram',
      {
        content: 'run the report',
        channelType: 'telegram',
        channelId: 'tg-chat-1',
        sender: '123456',
        timestamp: '2026-11-30T10:00:00.000Z',
        messageId: '42',
        hostRef: 'test-host',
        threadId: 'tg-topic-7',
        providerIdentity: {
          medium: 'telegram',
          providerUserId: '123456',
          providerChannelId: 'tg-chat-1',
          providerEventId: 'telegram:tg-chat-1:42',
        },
      },
      'tg-topic-7',
    ],
  ])('S116: %s keeps sourceThreadId = threadId', async (_label, body, threadId) => {
    vi.stubGlobal('fetch', fetchMock)
    const message = asIncoming(body)
    expect(message).not.toHaveProperty('replyThreadId')
    const context = await callerContext(message)

    expect(context.sourceThreadId).toBe(threadId)
  })
})

// The caller context carries the CommunicationChannel ref from
// the message's providerTarget, and workflow_trigger writes it into the
// providerBinding the delivery claim later matches against the polling channel.
describe('binding communicationChannelRef', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
    mockedGateStep.mockReset()
  })

  it('writes ns/name from the providerTarget into providerBinding.communicationChannelRef', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const context = await callerContext(asIncoming(SLACK_CHANNEL_TOP_LEVEL_MESSAGE))

    expect(context.communicationChannelRef).toBe('channels/slack-cc')
    const binding = (await triggerBinding(context)) as Record<string, unknown>
    expect(binding.medium).toBe('slack')
    expect(binding.communicationChannelRef).toBe('channels/slack-cc')
  })

  it.each([
    [
      'no providerTarget',
      (identity: Record<string, unknown>) => {
        delete identity.providerTarget
      },
    ],
    [
      'a providerTarget with a blank name',
      (identity: Record<string, unknown>) => {
        identity.providerTarget = {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: '  ',
        }
      },
    ],
  ])('leaves the field absent for %s', async (_label, mutate) => {
    vi.stubGlobal('fetch', fetchMock)
    const body = JSON.parse(JSON.stringify(SLACK_CHANNEL_TOP_LEVEL_MESSAGE)) as Record<
      string,
      unknown
    >
    mutate(body.providerIdentity as Record<string, unknown>)
    const context = await callerContext(asIncoming(body))

    expect(context).not.toHaveProperty('communicationChannelRef')
    const binding = (await triggerBinding(context)) as Record<string, unknown>
    // Witness: the binding object was written, for the message's conversation.
    expect(binding).toEqual({
      medium: 'slack',
      providerChannelId: 'C123',
      providerWorkspaceId: 'T123',
    })
    expect(binding).not.toHaveProperty('communicationChannelRef')
  })
})
