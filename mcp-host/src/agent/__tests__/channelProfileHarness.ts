/**
 * Runs channel turns whose sender check goes through the real control-api
 * client, with only the HTTP call replaced. `resolveBodies` records what the
 * Host asked, so a test sees which calls carried the profile option.
 */
import { expect, vi } from 'vitest'
import type { ChannelProfile } from '../../core/orchestration/turnContext'
import type { Attachment } from '../../core/types'
import type { IncomingMessage } from '../../server/types'
import type { TaskExecutorDeps } from '../taskExecutor'
import {
  CHANNEL_ID,
  LINKED_USER_ID,
  type RecordedRequest,
  type Respond,
  type TurnRun,
  channelTask,
  lastUserMessage,
  runTurn,
  slackMessage,
} from './channelTurnHarness'

export const TEAMS_SENDER_ID = '29:teams-fixture-sender'

export const teamsMessage = (overrides: Partial<IncomingMessage> = {}): IncomingMessage =>
  slackMessage({
    channelType: 'teams',
    sender: TEAMS_SENDER_ID,
    providerIdentity: {
      medium: 'teams',
      providerUserId: TEAMS_SENDER_ID,
      providerWorkspaceId: 'fixture-tenant',
      providerChannelId: CHANNEL_ID,
    },
    ...overrides,
  })

export const telegramMessage = (overrides: Partial<IncomingMessage> = {}): IncomingMessage =>
  slackMessage({
    channelType: 'telegram',
    sender: '123456',
    providerIdentity: {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: CHANNEL_ID,
    },
    ...overrides,
  })

export const textFile: Attachment = {
  id: 'file-1',
  kind: 'file',
  mimeType: 'text/plain',
  encoding: 'base64',
  dataBase64: Buffer.from('fixture notes').toString('base64'),
  filename: 'notes.txt',
}

export interface ResolveBody {
  providerIdentity: { medium: string; providerUserId: string; providerChannelId: string }
  includeChannelProfile?: unknown
}

/**
 * Answers every resolve call with the linked user. The profile goes out as
 * control-api sends it: only when the request asks for it.
 */
export function stubResolve(
  profileFor: (body: ResolveBody) => ChannelProfile | undefined
): ResolveBody[] {
  const resolveBodies: ResolveBody[] = []
  vi.stubEnv('MCP_HOST_GATEWAY_URL', 'http://gateway.example')
  vi.stubEnv('MCP_HOST_WORKFLOW_CONTROL_TOKEN', 'fixture-workflow-control-token')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('http://gateway.example/api/v1/workflow-approval-mediums/resolve')
      const body = JSON.parse(String(init.body)) as ResolveBody
      resolveBodies.push(body)
      const channelProfile = body.includeChannelProfile === true ? profileFor(body) : undefined
      return new Response(
        JSON.stringify({ userId: LINKED_USER_ID, ...(channelProfile ? { channelProfile } : {}) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })
  )
  return resolveBodies
}

/** One turn whose sender check uses the client instead of an injected resolver. */
export function runResolvedTurn(
  message: IncomingMessage,
  respond?: Respond,
  overrides: Partial<TaskExecutorDeps> = {},
  taskId?: string
): Promise<TurnRun> {
  return runTurn(channelTask(message, taskId), respond, {
    ...overrides,
    resolveChannelCallerContext: undefined,
  })
}

/**
 * The lines of the turn-context block in the member's message. On Slack the
 * request holds a text about names before it.
 */
export function blockLines(request: RecordedRequest): string[] {
  const { content } = lastUserMessage(request)
  const block = /(?:^|\n\n)<turn-context>\n([^]*?)\n<\/turn-context>/.exec(content)
  if (!block) throw new Error('the request holds no turn-context block')
  return block[1].split('\n')
}

export function systemText(request: RecordedRequest): string {
  const text = request.messages
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n')
  expect(text).not.toBe('')
  return text
}
