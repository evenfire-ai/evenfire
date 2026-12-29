/**
 * The model requests of rpc, Teams, Telegram and email turns, byte for byte.
 *
 * Each recording holds every message of every request of a turn: the first run
 * up to an approval, its warm and cold resume, and a scheduled turn, with the
 * prompt cache off and on. A change made for one channel must not move the
 * others. Record again only when a change to these channels is intended.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import { MessageQueue } from '../../queue'
import type { IncomingMessage } from '../../server/types'
import {
  type RecordedRequest,
  approve,
  channelTask,
  coldExecutor,
  pendingApprovalOf,
  runTurn,
  suspendOnce,
} from './channelTurnHarness'

vi.mock('../../core/orchestration/toolUseLoopSingleTool', async importOriginal => ({
  ...(await importOriginal<typeof import('../../core/orchestration/toolUseLoopSingleTool')>()),
  executeSingleTool: vi.fn(async (call: { id: string; name: string }) => ({
    tool_call_id: call.id,
    name: call.name,
    content: 'tool output',
  })),
}))

const saved = {
  enableApproval: appConfig.enableApproval,
  promptCacheEnabled: appConfig.promptCacheEnabled,
}

beforeEach(() => {
  appConfig.enableApproval = true
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-06T10:00:20.000Z') })
})
afterEach(() => {
  appConfig.enableApproval = saved.enableApproval
  appConfig.promptCacheEnabled = saved.promptCacheEnabled
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const base = {
  content: 'list the files',
  timestamp: '2026-12-06T10:00:15.000Z',
  hostRef: 'ns/host-a',
}

const sources: Record<'rpc' | 'teams' | 'telegram' | 'email', IncomingMessage> = {
  rpc: {
    ...base,
    channelType: 'rpc',
    channelId: 'desktop-chat',
    sender: 'desktop-user',
    messageId: 'rpc-1',
  },
  teams: {
    ...base,
    channelType: 'teams',
    channelId: '19:fixture-channel@thread.tacv2',
    sender: 'teams-user',
    messageId: 'teams-1',
    providerIdentity: {
      medium: 'teams',
      providerUserId: 'teams-user',
      providerChannelId: '19:fixture-channel@thread.tacv2',
    },
  },
  telegram: {
    ...base,
    channelType: 'telegram',
    channelId: 'telegram-chat',
    sender: 'telegram-user',
    messageId: 'telegram-1',
    providerIdentity: {
      medium: 'telegram',
      providerUserId: 'telegram-user',
      providerChannelId: 'telegram-chat',
    },
  },
  email: {
    ...base,
    channelType: 'email',
    channelId: 'mailbox',
    sender: 'person@example.com',
    messageId: 'email-1',
  },
}

function scheduledTask(source: IncomingMessage) {
  const task = new MessageQueue().createTaskFromCron('cron-job-1', 'Post the summary', {
    channelType: source.channelType,
    channelId: source.channelId,
    sender: source.sender,
  })
  task.id = 'scheduled-turn-1'
  return task
}

/**
 * Turns requests into a readable record that loses no byte: a system prompt is
 * written once and named by its number, and a text is written line by line. The
 * two paths of this machine that the shell_exec description names become
 * `<node>` and `<exceljs>`, so a recording holds on any checkout.
 */
class Recorder {
  readonly systemPrompts: string[][] = []

  requests(requests: RecordedRequest[]) {
    return requests.map(request =>
      request.messages.map(message => {
        const lines = message.content
          .replaceAll(process.execPath, '<node>')
          .replaceAll(createRequire(__filename).resolve('exceljs'), '<exceljs>')
          .split('\n')
        return { ...message, content: message.role === 'system' ? this.systemPrompt(lines) : lines }
      })
    )
  }

  private systemPrompt(lines: string[]): string {
    const text = lines.join('\n')
    const known = this.systemPrompts.findIndex(prompt => prompt.join('\n') === text)
    if (known >= 0) return `system prompt ${known}`
    this.systemPrompts.push(lines)
    return `system prompt ${this.systemPrompts.length - 1}`
  }
}

describe.each(Object.keys(sources) as Array<keyof typeof sources>)(
  'model requests of a %s turn',
  channel => {
    it.each([false, true])('equal the recording with prompt cache %s', async promptCache => {
      appConfig.promptCacheEnabled = promptCache

      const warm = await runTurn(channelTask({ ...sources[channel] }), suspendOnce)
      pendingApprovalOf(warm)
      await approve(warm)

      const cold = await runTurn(channelTask({ ...sources[channel] }), suspendOnce)
      pendingApprovalOf(cold)
      await approve(cold, await coldExecutor(cold))

      const scheduled = await runTurn(scheduledTask(sources[channel]))

      // The model was called before and after each approval, and by the schedule.
      expect(warm.requests).toHaveLength(2)
      expect(cold.requests).toHaveLength(2)
      expect(scheduled.requests).toHaveLength(1)
      const recorder = new Recorder()
      const recording = {
        warm: recorder.requests(warm.requests),
        cold: recorder.requests(cold.requests),
        scheduled: recorder.requests(scheduled.requests),
        systemPrompts: recorder.systemPrompts,
      }
      await expect(`${JSON.stringify(recording, null, 2)}\n`).toMatchFileSnapshot(
        path.join(
          __dirname,
          'fixtures',
          'otherChannelRequests',
          `${channel}.${promptCache ? 'cache' : 'plain'}.txt`
        )
      )
    })
  }
)
