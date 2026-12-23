/**
 * `clerum__channel_directory`: the turns that have it, what the Host sends, what
 * the model reads for each answer of control-api, and what the log keeps.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LINKED_USER_ID,
  type RecordedRequest,
  SENDER_ID,
  approve,
  askShell,
  channelTask,
  coldExecutor,
  pendingApprovalOf,
  runTurn,
  slackMessage,
} from '../../../agent/__tests__/channelTurnHarness'
import {
  DIRECTORY_TOOL,
  type DirectoryAnswer,
  calls,
  lookUp,
  script,
  timedOut,
  toolResults,
  useDirectoryHost,
} from '../../../agent/__tests__/directoryTurnHarness'
import { logger } from '../../../logger'
import type { Task } from '../../../queue/types'
import type { IncomingMessage } from '../../../server/types'
import { ChannelDirectoryTool } from '../channelDirectory'
import { WorkflowBrokerClient, WorkflowBrokerRequestError } from '../workflowBrokerClient'

const DONE = { content: 'done' }
const host = useDirectoryHost()

afterEach(() => {
  vi.restoreAllMocks()
})

function toolNames(request: RecordedRequest): string[] {
  return (request.tools as Array<{ name: string }>).map(tool => tool.name)
}

/** The tools of a turn; `memory_write` is on every one of them. */
async function toolsOf(task: Task): Promise<string[]> {
  const run = await runTurn(task, script(DONE), host.deps(SENDER_ID))
  expect(run.requests).toHaveLength(1)
  const names = toolNames(run.requests[0])
  expect(names).toContain('memory_write')
  return names
}

function identityOn(medium: 'slack' | 'teams' | 'telegram') {
  return { ...slackMessage().providerIdentity!, medium }
}

describe('the turns that have the tool', () => {
  it.each(['slack', 'teams'] as const)('a %s turn of a linked sender has it', async medium => {
    const message = slackMessage({ channelType: medium, providerIdentity: identityOn(medium) })
    expect(await toolsOf(channelTask(message))).toContain(DIRECTORY_TOOL)
  })

  it('a Telegram turn has not', async () => {
    const message = slackMessage({
      channelType: 'telegram',
      providerIdentity: identityOn('telegram'),
    })
    expect(await toolsOf(channelTask(message))).not.toContain(DIRECTORY_TOOL)
  })

  it('a Desktop turn has not', async () => {
    const message = slackMessage({
      channelType: 'rpc',
      threadId: 'chat-1',
      providerIdentity: undefined,
    })
    expect(await toolsOf(channelTask(message))).not.toContain(DIRECTORY_TOOL)
  })

  it('a scheduled task has not', async () => {
    const task: Task = {
      ...channelTask(slackMessage()),
      source: 'cron',
      sourceMessage: undefined,
    }
    expect(await toolsOf(task)).not.toContain(DIRECTORY_TOOL)
  })

  it('a channel turn rebuilt without the identity of its sender has not', async () => {
    const message = slackMessage({ providerIdentity: undefined })
    expect(await toolsOf(channelTask(message))).not.toContain(DIRECTORY_TOOL)
  })

  it('a turn of a sender without a linked person never reaches the model with it', async () => {
    const run = await runTurn(channelTask(slackMessage()), script(DONE), {
      ...host.deps(SENDER_ID),
      resolveChannelCallerContext: async () => null,
    })
    expect(run.task.responseCallback).toHaveBeenCalled()
    expect(run.requests.flatMap(toolNames)).not.toContain(DIRECTORY_TOOL)
  })
})

describe('what the Host sends', () => {
  it('sends its own channel, sender and person, whatever the model passes', async () => {
    await runTurn(
      channelTask(slackMessage()),
      script(
        calls(
          lookUp({
            list: 'people',
            search: 'Planted',
            include_email: true,
            cursor: 'opaque-cursor',
            providerIdentity: { medium: 'slack', providerChannelId: 'C0FOREIGN' },
            admittedUserId: 'somebody-else',
            channel: 'C0FOREIGN',
            agent: 'ns/other-host',
          }),
          lookUp({ list: 'teams' })
        ),
        DONE
      ),
      host.deps(SENDER_ID)
    )
    const fromHost = {
      providerIdentity: slackMessage().providerIdentity,
      admittedUserId: LINKED_USER_ID,
    }
    expect(host.requests).toEqual([
      {
        url: 'https://gateway.example.invalid/api/v1/workflow-approval-mediums/channel-directory',
        body: {
          ...fromHost,
          list: 'people',
          search: 'Planted',
          includeEmail: true,
          cursor: 'opaque-cursor',
        },
      },
      { url: host.requests[0].url, body: { ...fromHost, list: 'teams', includeEmail: false } },
    ])
  })

  it('sends the person the turn was admitted for after a cold resume of a relinked sender', async () => {
    const run = await runTurn(
      channelTask(slackMessage()),
      script(askShell, calls(lookUp()), DONE),
      host.deps(SENDER_ID)
    )
    expect(pendingApprovalOf(run).sourceMessage?.linkedUserId).toBe(LINKED_USER_ID)
    const resolve = vi.fn(async (message: IncomingMessage) => ({
      targetUserId: '00000000-0000-4000-8000-000000000002',
      conversationId: `slack:${message.channelId}`,
      originChannelType: 'slack' as const,
      providerUserId: message.sender,
      providerChannelId: message.channelId,
    }))
    run.deps.resolveChannelCallerContext = resolve
    await approve(run, await coldExecutor(run))
    expect(resolve).toHaveBeenCalled()
    expect(host.requests).toHaveLength(1)
    expect(host.requests[0].body.admittedUserId).toBe(LINKED_USER_ID)
  })
})

const refusal =
  (status: number, code?: string): DirectoryAnswer =>
  () =>
    code ? Response.json({ error: code }, { status }) : new Response('refused', { status })

const NO_ACCESS = 'has no access to this channel now'
const NOT_AVAILABLE = 'is not available on this installation yet'
const TOO_MANY = 'Too many people can use this channel'
const TRY_LATER = 'Try again later'
const NOT_DONE = 'lookup could not be done'
const TEXTS = [NO_ACCESS, NOT_AVAILABLE, TOO_MANY, TRY_LATER, NOT_DONE]

describe('what the model reads when there is no page', () => {
  const tool = () =>
    new ChannelDirectoryTool({
      providerIdentity: slackMessage().providerIdentity!,
      admittedUserId: LINKED_USER_ID,
      onLookup: () => undefined,
    })

  const table: Array<[string, DirectoryAnswer, string]> = [
    ['a denial', refusal(403, 'communication_channel_access_denied'), NO_ACCESS],
    ['a gateway without the route', refusal(403), NOT_AVAILABLE],
    ['a control-api without the route', refusal(404), NOT_AVAILABLE],
    ['a channel with too many people', refusal(503, 'directory_too_large'), TOO_MANY],
    ['a rate limit', refusal(429, 'rate_limited'), TRY_LATER],
    ['a server error', refusal(500, 'internal_error'), TRY_LATER],
    ['a timeout', timedOut, TRY_LATER],
    ['a lost connection', () => Promise.reject(new TypeError('fetch failed')), TRY_LATER],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 }), TRY_LATER],
    ['a body of another shape', () => Response.json({ list: 'people', people: 3 }), TRY_LATER],
    ['a request that is not valid', refusal(400, 'invalid_directory_query'), NOT_DONE],
    ['another refusal', refusal(403, 'insufficient_scope'), NOT_DONE],
  ]
  it.each(table)('%s', async (_title, answer, text) => {
    host.answer = answer
    const result = await tool().execute({ list: 'people' })
    expect(host.requests).toHaveLength(1)
    expect(result.is_error).toBe(true)
    expect(TEXTS.filter(candidate => String(result.content).includes(candidate))).toEqual([text])
  })

  it('a token that is refused again after the client refreshed it', async () => {
    // The refresh itself belongs to the shared client and is not repeated here.
    const request = vi
      .spyOn(WorkflowBrokerClient.prototype, 'request')
      .mockRejectedValue(new WorkflowBrokerRequestError(401, 'unauthorized', 'refused (401)'))
    const result = await tool().execute({ list: 'people' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(TEXTS.filter(text => String(result.content).includes(text))).toEqual([NOT_DONE])
  })

  it('says to start again without the cursor only when the query is not valid', async () => {
    const hint = 'Start again without the cursor'
    host.answer = refusal(400, 'invalid_directory_query')
    expect((await tool().execute({ list: 'people', cursor: 'old' })).content).toContain(hint)
    host.answer = refusal(403, 'insufficient_scope')
    expect((await tool().execute({ list: 'people', cursor: 'old' })).content).not.toContain(hint)
  })

  it('throws when the Host has no gateway, which is not an answer about the channel', async () => {
    vi.stubEnv('MCP_HOST_GATEWAY_URL', '')
    await expect(tool().execute({ list: 'people' })).rejects.toThrow('MCP_HOST_GATEWAY_URL')
  })

  it('refuses arguments of another type instead of dropping them', () => {
    const valid = { list: 'people', search: 'a'.repeat(100), include_email: true, cursor: 'c' }
    expect(tool().validateParams(valid)).toEqual({ is_valid: true, errors: [] })
    for (const wrong of [
      {},
      { list: 'channels' },
      { list: 'people', search: 7 },
      { list: 'people', search: 'a'.repeat(101) },
      { list: 'people', include_email: 'yes' },
      { list: 'people', cursor: {} },
    ]) {
      expect(tool().validateParams(wrong).is_valid, JSON.stringify(wrong)).toBe(false)
    }
  })
})

/** Every line written through the logger or the console while a turn runs. */
function captureLog(): string[] {
  const lines: string[] = []
  const keep = (...args: unknown[]) => void lines.push(JSON.stringify(args))
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(logger, level).mockImplementation(keep)
  }
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(keep)
  }
  return lines
}

describe('what the log keeps', () => {
  it('has the outcome of a refused lookup, and not its search text or its body', async () => {
    host.answer = () =>
      Response.json({ error: 'insufficient_scope', message: 'Planted Body' }, { status: 403 })
    const lines = captureLog()
    const run = await runTurn(
      channelTask(slackMessage()),
      script(calls(lookUp({ list: 'people', search: 'Planted Search' })), DONE),
      host.deps(SENDER_ID)
    )
    expect(toolResults(run.requests)[0]).toContain(NOT_DONE)
    const lookups = lines.filter(line => line.includes('channel_directory_lookup'))
    expect(lookups).toHaveLength(1)
    expect(lookups[0]).toContain('"outcome":"not_done"')
    expect(lookups[0]).toContain('"status":403')
    expect(lines.join('\n')).not.toMatch(/Planted/)
  })
})
