/**
 * X1 (fix8): in a Telegram group or supergroup a typed approval command decides
 * only when it names the receiving bot, so the server prompt must teach
 * `/approve@<bot>` and `/deny@<bot>`, or only the buttons when the bot username
 * is unknown. In a Teams conversation that is not personal the prompt names only
 * the buttons. Every other conversation keeps the sentences it had before.
 *
 * Each prompt is produced through the real call site: `executeTask` suspends on
 * a tool approval and the state machine emits `tool:approval_needed` with the
 * notification built from the task's source message.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { STATELESS_CRON_APPROVAL_PROMPT } from '../../core/extensions/mcpApprovalGateController'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import type { PendingApproval } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import type { IncomingMessage, ProviderIdentity } from '../../server/types'
import { AgentStateMachine } from '../stateMachine'

vi.mock('../../config', () => ({
  config: {
    devMode: true,
    contextMaxTokens: 100_000,
    enableApproval: true,
    enableNudge: false,
    nudgeMaxIterations: 3,
    devModelName: 'test-model',
    devModelProvider: 'openai',
    approvalTimeout: 0,
    nativeTool: {
      workspacePath: '/tmp',
      shellTimeout: 5000,
      httpAllowlist: [],
      envAllowlist: ['PATH'],
      memoryMaxSize: 1048576,
    },
  },
}))

vi.mock('../../core/orchestration/toolUseLoop', () => ({
  runToolUseLoop: vi.fn(),
  validateToolLinkages: vi.fn(),
}))

const GENERIC: Omit<PendingApproval, 'request_id'> = {
  tool_name: 'shell_exec',
  parameters: { command: 'ls' },
  description: 'Shell command',
  tool_call_id: 'tc_1',
  context_snapshot: [],
}
const CRON: Omit<PendingApproval, 'request_id'> = {
  tool_name: 'cron_manage',
  parameters: { action: 'create', name: 'daily' },
  description: STATELESS_CRON_APPROVAL_PROMPT,
  tool_call_id: 'tc_1',
  context_snapshot: [],
}
const WORKFLOW: Omit<PendingApproval, 'request_id'> = {
  tool_name: 'workflow_trigger',
  parameters: { name: 'nightly-report' },
  description: 'Run workflow',
  tool_call_id: 'tc_1',
  context_snapshot: [],
}

type Variant = 'generic' | 'cron' | 'workflow'
const VARIANTS: Record<Variant, Omit<PendingApproval, 'request_id'>> = {
  generic: GENERIC,
  cron: CRON,
  workflow: WORKFLOW,
}

function telegramIdentity(
  chatType: string | null | undefined,
  botUsername: string | null | undefined
): ProviderIdentity {
  return {
    medium: 'telegram',
    providerUserId: 'user-1',
    providerWorkspaceId: null,
    providerChannelId: '-100123',
    providerChannelType: chatType,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'ns',
      communicationChannelName: 'telegram-channel',
      providerBotId: '42',
      ...(botUsername === undefined ? {} : { providerBotUsername: botUsername }),
    },
  }
}

function sourceMessage(
  channelType: IncomingMessage['channelType'],
  providerIdentity?: ProviderIdentity
): IncomingMessage {
  return {
    content: 'run it',
    channelType,
    channelId: '-100123',
    sender: 'user-1',
    timestamp: new Date().toISOString(),
    messageId: 'msg-1',
    hostRef: 'test-host',
    ...(providerIdentity ? { providerIdentity } : {}),
  }
}

let counter = 0

function makeTask(msg: IncomingMessage): Task {
  counter += 1
  return {
    id: `task-th-${counter}`,
    source: 'channel',
    sourceMessage: msg,
    priority: 'normal',
    status: 'pending',
    conversationHistory: [{ role: 'user', content: msg.content, timestamp: new Date() }],
    responseCallback: vi.fn(async () => {}),
    createdAt: new Date(),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

/** A fresh state machine per prompt, so no earlier suspended task holds the session. */
function newAgent(): AgentStateMachine {
  // A channel message with a provider identity resolves its linked user before the
  // session loads (TaskExecutor.resolveExternalChannelPreSessionIdentity); the sender is linked.
  const agent = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), {
    autoStart: false,
    channelCallerContextResolver: async msg => ({
      targetUserId: msg.sender,
      conversationId: msg.channelId,
    }),
  })
  agent.setLLMProvider({
    completeSingleTurn: vi.fn(),
    completeSingleTurnWithTools: vi.fn(),
    getProviderType: () => 'openai' as const,
  } as never)
  agent.setMcpManager({
    configuredConnectors: () => [],
    getAllTools: () => [],
    callTool: vi.fn(),
  } as never)
  agent.start()
  return agent
}

/** The notification the state machine emits when the task suspends. */
async function promptFor(
  msg: IncomingMessage,
  variant: Variant,
  defaultPolicy: 'channel_users' | 'cli_only' = 'channel_users',
  requestId?: string
): Promise<string> {
  const agent = newAgent()
  agent.setApprovalConfig({ defaultPolicy, channels: {} }, undefined, false)
  counter += 1
  ;(runToolUseLoop as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
    type: 'need_approval',
    approval: { ...VARIANTS[variant], request_id: requestId ?? `req-th-${counter}` },
  })
  const notifications: string[] = []
  agent.on('tool:approval_needed', (e: { data: { notification: string } }) =>
    notifications.push(e.data.notification)
  )
  await agent.executeTask(makeTask(msg))
  expect(notifications).toHaveLength(1)
  return notifications[0]
}

describe('S1: a Telegram group prompt names the bot (X1)', () => {
  for (const chatType of ['group', 'supergroup']) {
    it(`generic and cron prompts in a ${chatType} teach /approve@bot and /deny@bot`, async () => {
      for (const variant of ['generic', 'cron'] as const) {
        const text = await promptFor(
          sourceMessage('telegram', telegramIdentity(chatType, 'clerum_bot')),
          variant
        )
        expect(
          text.endsWith('Send /approve@clerum_bot or /deny@clerum_bot, or use the buttons.')
        ).toBe(true)
        expect(text).not.toContain('Reply /approve')
      }
    })

    it(`the workflow prompt in a ${chatType} teaches /approve@bot and /deny@bot`, async () => {
      const text = await promptFor(
        sourceMessage('telegram', telegramIdentity(chatType, 'clerum_bot')),
        'workflow'
      )
      expect(text).toBe(
        'Approval needed to run workflow nightly-report. ' +
          'Send /approve@clerum_bot to continue or /deny@clerum_bot to cancel, or use the buttons.'
      )
    })
  }
})

describe('S2: a Telegram group prompt with no bot username offers the buttons only (X1)', () => {
  for (const username of [undefined, null, '', '   ']) {
    it(`username ${JSON.stringify(username)}: every variant ends with the buttons-only sentence`, async () => {
      for (const variant of ['generic', 'cron', 'workflow'] as const) {
        const text = await promptFor(
          sourceMessage('telegram', telegramIdentity('supergroup', username)),
          variant
        )
        expect(text.endsWith('Use the approval buttons to continue or cancel.')).toBe(true)
        expect(text).not.toMatch(/\/approve|\/deny/)
      }
      // Witness: the same call with a username returns the sentence of S1.
      const named = await promptFor(
        sourceMessage('telegram', telegramIdentity('supergroup', 'clerum_bot')),
        'generic'
      )
      expect(
        named.endsWith('Send /approve@clerum_bot or /deny@clerum_bot, or use the buttons.')
      ).toBe(true)
    })
  }
})

describe('S3: every other conversation keeps the sentences of R (X1)', () => {
  const cases: Array<{
    name: string
    msg: () => IncomingMessage
    generic: string
    workflow: string
  }> = [
    {
      name: 'Telegram private chat',
      msg: () => sourceMessage('telegram', telegramIdentity('private', 'clerum_bot')),
      generic: 'Reply /approve or /deny to this message.',
      workflow: 'Reply /approve to continue or /deny to cancel.',
    },
    {
      name: 'Telegram with no provider identity',
      msg: () => sourceMessage('telegram'),
      generic: 'Reply /approve or /deny to this message.',
      workflow: 'Reply /approve to continue or /deny to cancel.',
    },
    {
      name: 'Telegram with no chat type',
      msg: () => sourceMessage('telegram', telegramIdentity(null, 'clerum_bot')),
      generic: 'Reply /approve or /deny to this message.',
      workflow: 'Reply /approve to continue or /deny to cancel.',
    },
    {
      name: 'Slack',
      msg: () => sourceMessage('slack'),
      generic: 'Use the approval controls to continue or cancel.',
      workflow: 'Use the approval buttons to continue or cancel.',
    },
    {
      name: 'Teams with no provider identity',
      msg: () => sourceMessage('teams'),
      generic: 'Reply /approve or /deny to this message.',
      workflow: 'Reply /approve to continue or /deny to cancel.',
    },
    {
      name: 'rpc',
      msg: () => sourceMessage('rpc'),
      generic: 'Reply /approve or /deny to this message.',
      workflow: 'Reply /approve to continue or /deny to cancel.',
    },
  ]

  for (const c of cases) {
    it(`${c.name}: generic, cron and workflow texts equal the literals of R`, async () => {
      expect(await promptFor(c.msg(), 'generic')).toBe(
        'Tool `shell_exec` requires approval. Parameters: {"command":"ls"}. ' + c.generic
      )
      expect(await promptFor(c.msg(), 'cron')).toBe(
        `${STATELESS_CRON_APPROVAL_PROMPT} Parameters: {"action":"create","name":"daily"}. ` +
          c.generic
      )
      expect(await promptFor(c.msg(), 'workflow')).toBe(
        'Approval needed to run workflow nightly-report. ' + c.workflow
      )
    })
  }

  it('cli_only keeps the CLI texts in a Telegram group too', async () => {
    const group = () => sourceMessage('telegram', telegramIdentity('supergroup', 'clerum_bot'))
    const generic = await promptFor(group(), 'generic', 'cli_only')
    expect(generic).toMatch(
      /^Tool `shell_exec` requires approval\. Parameters: \{"command":"ls"\}\. Request ID: req-th-\d+\. Please approve via CLI: POST \/v1\/runtime\/approvals\/approve$/
    )
    expect(await promptFor(group(), 'workflow', 'cli_only')).toBe(
      'Approval needed to run workflow nightly-report. Please approve through the configured approval channel.'
    )
    const cron = await promptFor(group(), 'cron', 'cli_only')
    expect(cron).toMatch(/Please approve via CLI: POST \/v1\/runtime\/approvals\/approve$/)
  })
})

const GENERIC_LEAD = 'Tool `shell_exec` requires approval. Parameters: {"command":"ls"}. '
const CRON_LEAD = `${STATELESS_CRON_APPROVAL_PROMPT} Parameters: {"action":"create","name":"daily"}. `
const WORKFLOW_LEAD = 'Approval needed to run workflow nightly-report. '

/** The identity channel-reader sends for a Teams message; `undefined` leaves the type out. */
function teamsIdentity(conversationType: string | null | undefined): ProviderIdentity {
  return {
    medium: 'teams',
    providerUserId: '29:user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: 'conversation-1',
    ...(conversationType === undefined ? {} : { providerChannelType: conversationType }),
    providerEventId: 'event-1',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'ns',
      communicationChannelName: 'teams-channel',
    },
  }
}

describe('a Teams prompt outside a personal chat names only the buttons', () => {
  const BUTTONS = 'Use the approval buttons to continue or cancel.'

  for (const conversationType of ['channel', 'groupChat', null, undefined]) {
    for (const [variant, lead] of [
      ['generic', GENERIC_LEAD],
      ['cron', CRON_LEAD],
      ['workflow', WORKFLOW_LEAD],
    ] as const) {
      it(`conversation type ${conversationType}: ${variant} prompt`, async () => {
        const msg = sourceMessage('teams', teamsIdentity(conversationType))
        expect(await promptFor(msg, variant)).toBe(lead + BUTTONS)
      })
    }
  }

  it('a personal chat keeps the typed commands', async () => {
    const msg = () => sourceMessage('teams', teamsIdentity('personal'))
    const reply = 'Reply /approve or /deny to this message.'
    expect(await promptFor(msg(), 'generic')).toBe(GENERIC_LEAD + reply)
    expect(await promptFor(msg(), 'cron')).toBe(CRON_LEAD + reply)
    expect(await promptFor(msg(), 'workflow')).toBe(
      WORKFLOW_LEAD + 'Reply /approve to continue or /deny to cancel.'
    )
  })

  it('a scheduled task that reports to a Teams conversation keeps the typed commands', async () => {
    const scheduled = () => {
      const { sourceMessage: msg } = new MessageQueue().createTaskFromCron('job-1', 'run it', {
        channelType: 'teams',
        channelId: 'conversation-1',
        sender: '29:user-1',
      })
      if (!msg) throw new Error('the scheduled task has no source message')
      return msg
    }
    const reply = 'Reply /approve or /deny to this message.'
    expect(await promptFor(scheduled(), 'generic')).toBe(GENERIC_LEAD + reply)
    expect(await promptFor(scheduled(), 'cron')).toBe(CRON_LEAD + reply)
    expect(await promptFor(scheduled(), 'workflow')).toBe(
      WORKFLOW_LEAD + 'Reply /approve to continue or /deny to cancel.'
    )
  })

  it('cli_only keeps the CLI and configured-channel texts in a Teams channel', async () => {
    const msg = () => sourceMessage('teams', teamsIdentity('channel'))
    const cli = 'Request ID: req-cli. Please approve via CLI: POST /v1/runtime/approvals/approve'
    expect(await promptFor(msg(), 'generic', 'cli_only', 'req-cli')).toBe(GENERIC_LEAD + cli)
    expect(await promptFor(msg(), 'cron', 'cli_only', 'req-cli')).toBe(CRON_LEAD + cli)
    expect(await promptFor(msg(), 'workflow', 'cli_only', 'req-cli')).toBe(
      WORKFLOW_LEAD + 'Please approve through the configured approval channel.'
    )
  })

  it('a Slack channel message with a provider identity keeps the Slack texts', async () => {
    const msg = () =>
      sourceMessage('slack', {
        medium: 'slack',
        providerUserId: 'user-1',
        providerWorkspaceId: 'workspace-1',
        providerChannelId: 'channel-1',
        providerChannelType: 'channel',
      })
    const controls = 'Use the approval controls to continue or cancel.'
    expect(await promptFor(msg(), 'generic')).toBe(GENERIC_LEAD + controls)
    expect(await promptFor(msg(), 'cron')).toBe(CRON_LEAD + controls)
    expect(await promptFor(msg(), 'workflow')).toBe(WORKFLOW_LEAD + BUTTONS)
  })
})

/**
 * The group sentences against tests/contracts/telegram-group-approval-sentences.json.
 * channel-reader's test reads the same file for its fallback prompt and for
 * the commands it parses back, so a sentence changed on one side only fails a
 * test.
 */
type GroupApprovalSentences = {
  botUsername: string
  toolSentence: string
  workflowSentence: string
  buttonsOnlySentence: string
}

const GROUP_APPROVAL_SENTENCES = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../../tests/contracts/telegram-group-approval-sentences.json'),
    'utf8'
  )
) as GroupApprovalSentences

describe('the Telegram group sentences equal the shared fixture', () => {
  const fixture = GROUP_APPROVAL_SENTENCES

  it('generic and cron prompts in a supergroup end with the fixture tool sentence', async () => {
    for (const variant of ['generic', 'cron'] as const) {
      const text = await promptFor(
        sourceMessage('telegram', telegramIdentity('supergroup', fixture.botUsername)),
        variant
      )
      expect(text.endsWith(` ${fixture.toolSentence}`)).toBe(true)
    }
  })

  it('the workflow prompt in a supergroup ends with the fixture workflow sentence', async () => {
    const text = await promptFor(
      sourceMessage('telegram', telegramIdentity('supergroup', fixture.botUsername)),
      'workflow'
    )
    expect(text).toBe(`Approval needed to run workflow nightly-report. ${fixture.workflowSentence}`)
  })

  it('every variant in a supergroup with no bot username ends with the fixture buttons sentence', async () => {
    for (const variant of ['generic', 'cron', 'workflow'] as const) {
      const text = await promptFor(
        sourceMessage('telegram', telegramIdentity('supergroup', null)),
        variant
      )
      expect(text.endsWith(` ${fixture.buttonsOnlySentence}`)).toBe(true)
    }
  })
})
