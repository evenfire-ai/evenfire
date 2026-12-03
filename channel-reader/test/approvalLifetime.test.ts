import { type Mock, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import type { SuspendedEventData } from '../src/progressClient'
import {
  APPROVAL_EXPIRED_TEXT,
  type ChannelReaderClass,
  FakeAdapter,
  type HostAnswer,
  type Run,
  type SyncSite,
  approvalPayload,
  buildReader,
  channelMessage,
  deferred,
  hasButtons,
  pendingAnswer,
  settle,
  startRun,
  streams,
  syncPrompt,
  waitingAnswer,
} from './approvalRunHarness'

const grammy = vi.hoisted(() => ({
  instances: [] as Array<{
    api: {
      sendMessage: ReturnType<typeof vi.fn>
      editMessageText: ReturnType<typeof vi.fn>
    }
  }>,
}))

vi.mock('grammy', () => ({
  Bot: vi.fn().mockImplementation(function () {
    const instance = {
      on: vi.fn(),
      catch: vi.fn(),
      start: vi.fn(function (opts?: {
        onStart?: (info: { username: string; id: number }) => void
      }) {
        opts?.onStart?.({ username: 'approval_bot', id: 880001 })
        return Promise.resolve()
      }),
      stop: vi.fn().mockResolvedValue(undefined),
      api: {
        sendMessage: vi.fn().mockResolvedValue({ message_id: 41 }),
        editMessageText: vi.fn().mockResolvedValue(true),
      },
    }
    grammy.instances.push(instance)
    return instance
  }),
  InputFile: vi.fn(function (data: unknown, filename?: string) {
    return { _data: data, filename }
  }),
}))

vi.mock('../src/progressClient', async () => {
  const harness = await import('./approvalRunHarness')
  return { createProgressStream: harness.fakeCreateProgressStream }
})

let ChannelReader: ChannelReaderClass
let TelegramAdapter: typeof import('../src/channels/telegram').TelegramAdapter
let RPCClient: typeof import('../src/rpcClient').RPCClient

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  process.env.CLERUM_TELEGRAM_STARTUP_STABILITY_MS = '0'
  process.env.CLERUM_TELEGRAM_SHUTDOWN_GRACE_MS = '0'
  ;({ ChannelReader } = await import('../src/main'))
  ;({ TelegramAdapter } = await import('../src/channels/telegram'))
  ;({ RPCClient } = await import('../src/rpcClient'))
})

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const NOW = new Date('2026-12-01T10:00:00.000Z').getTime()
/** The Host approval lifetime default (168 h). */
const LIFETIME = 7 * DAY

/**
 * The committed approval pause wire (#1515 S16 writes it from the real Host
 * path). Each call returns a fresh copy, so no test can change another's input.
 */
interface PauseWire {
  suspended: SuspendedEventData & { expiresAt: number }
  pollAnswer: HostAnswer & { approval: { requestId: string; expiresAt: number } }
  syncResponse: Record<string, unknown> & { approval: { requestId: string; expiresAt: number } }
}
const WIRE_PATH = new URL('../../tests/contracts/approval-pause-wire.json', import.meta.url)
function pauseWire(): PauseWire {
  return JSON.parse(readFileSync(WIRE_PATH, 'utf8')) as PauseWire
}

/** A run that read the Host at least once, then paused on `requestId`. */
async function pausedRun(
  requestId: string,
  expiresAt: number | undefined,
  options: Parameters<typeof startRun>[1] = {}
): Promise<Run> {
  const run = await startRun(ChannelReader, options)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(run.host.reads).toBeGreaterThan(0)
  run.host.answer = () => waitingAnswer(requestId, { expiresAt })
  await run.suspended(requestId, expiresAt)
  const prompt = run.fake.lastEdit()
  expect(hasButtons(prompt?.options)).toBe(true)
  expect(run.entry()?.requestId).toBe(requestId)
  return run
}

/** The run's status message id: the first message the run posted. */
function statusMessageId(run: Run): string {
  return `${run.fake.channelType}-bot-1`
}

function loggedLines(
  spy: { mock: { calls: unknown[][] } },
  msg: string
): Array<Record<string, unknown>> {
  return spy.mock.calls
    .map(call => call[0])
    .filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.msg === msg)
}

function noDenialText(fake: FakeAdapter): void {
  for (const text of [...fake.editTexts(), ...fake.sent.map(s => s.content)]) {
    expect(text).not.toContain('was denied by the user')
  }
}

describe('approval lifetime', () => {
  let logs: {
    error: ReturnType<typeof vi.spyOn>
    log: ReturnType<typeof vi.spyOn>
    warn: ReturnType<typeof vi.spyOn>
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    grammy.instances.length = 0
    logs = {
      error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
      log: vi.spyOn(console, 'log').mockImplementation(() => undefined),
      warn: vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    }
  })

  afterEach(() => {
    streams.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('an approval stays answerable for the Host lifetime', async () => {
    const run = await pausedRun('approval-A', NOW + LIFETIME)

    for (let hour = 0; hour < 6 * 24; hour += 1) {
      await vi.advanceTimersByTimeAsync(HOUR)
      await run.sweep()
    }
    expect(run.entryCount()).toBe(1)
    expect(run.entry()?.requestId).toBe('approval-A')

    run.host.answer = pendingAnswer
    await run.decide('/approve')

    expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
    expect(run.rpc.sendApproval.mock.calls[0]?.[1]).toBe('approval-A')
    expect(run.fake.lastEdit()?.content).toBe('Approved. Processing...')
    for (const sent of run.fake.sent) {
      expect(sent.content).not.toContain('No pending approval found')
    }
  })

  describe('the sweep closes an expired prompt', () => {
    it('closes the run prompt at expiresAt', async () => {
      const expiresAt = NOW + 2 * DAY
      const run = await pausedRun('approval-A', expiresAt)

      await vi.advanceTimersByTimeAsync(2 * DAY - 10_000)
      await run.sweep()
      expect(run.entryCount()).toBe(1)
      expect(run.fake.editTexts()).not.toContain(APPROVAL_EXPIRED_TEXT)

      await vi.advanceTimersByTimeAsync(10_000)
      await run.sweep()
      const close = run.fake.lastEdit()
      expect(close?.content).toBe(APPROVAL_EXPIRED_TEXT)
      expect(hasButtons(close?.options)).toBe(false)
      expect(run.entryCount()).toBe(0)
      expect(run.rpc.cancelTask).not.toHaveBeenCalled()
    })

    it('R15: a click the Host refuses as expired is answered, then the sweep closes the prompt', async () => {
      const expiresAt = NOW + 2 * DAY
      const run = await pausedRun('approval-A', expiresAt)
      run.rpc.sendApproval.mockResolvedValueOnce({
        success: false,
        error: 'approval request expired',
      })

      await vi.advanceTimersByTimeAsync(2 * DAY)
      await run.decide('/approve')
      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      expect(run.fake.sent.map(s => s.content)).toContain(
        'Failed to send approval: approval request expired'
      )
      expect(run.entryCount()).toBe(1)

      await run.sweep()
      expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(false)
      expect(run.entryCount()).toBe(0)
    })

    it('R22: a close edit that rejects is logged and the entry is gone', async () => {
      const expiresAt = NOW + 2 * DAY
      const run = await pausedRun('approval-A', expiresAt)
      const editsBefore = run.fake.edits.length

      await vi.advanceTimersByTimeAsync(2 * DAY)
      run.fake.failNextEdit(new Error('edit rejected by the provider'))
      await run.sweep()

      expect(run.fake.edits.length).toBe(editsBefore + 1)
      expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
      const failures = loggedLines(logs.error, 'approval_expiry_close_failed')
      expect(failures).toHaveLength(1)
      expect(failures[0]).toMatchObject({ level: 'error', taskId: 'task-pause' })
      expect(run.entryCount()).toBe(0)
    })

    describe('R72: a sync-site prompt on a real TelegramAdapter', () => {
      async function telegramAndSlackEntries() {
        const telegram = new TelegramAdapter()
        await telegram.connect({ telegramBotToken: ['880001', 'fake-approval-bot'].join(':') })
        const bot = grammy.instances[0]
        if (!bot) throw new Error('the adapter did not create a bot')
        const slack = new FakeAdapter('slack')
        const ctx = buildReader(ChannelReader, [telegram, slack.adapter])
        const expiresAt = NOW + DAY
        await syncPrompt(
          ctx,
          channelMessage('telegram', 'run the tool', 'user-1'),
          approvalPayload('approval-T', { expiresAt, taskId: 'task-telegram' }),
          'no-task-id'
        )
        await syncPrompt(
          ctx,
          channelMessage('slack', 'run the tool', 'user-2'),
          approvalPayload('approval-S', { expiresAt, taskId: 'task-slack', userId: 'user-2' }),
          'no-task-id'
        )
        expect(bot.api.sendMessage).toHaveBeenCalledTimes(1)
        expect(ctx.entryCount()).toBe(2)
        return { telegram, bot, slack, ctx }
      }

      it('an editMessageText that rejects is logged and the next entry is closed', async () => {
        const { bot, slack, ctx } = await telegramAndSlackEntries()
        bot.api.editMessageText.mockRejectedValueOnce(
          Object.assign(new Error('Too Many Requests: retry after 5'), { error_code: 429 })
        )

        await vi.advanceTimersByTimeAsync(DAY)
        await ctx.sweep()

        expect(bot.api.editMessageText).toHaveBeenCalledTimes(1)
        expect(bot.api.editMessageText.mock.calls[0]?.[2]).toBe(APPROVAL_EXPIRED_TEXT)
        const failures = loggedLines(logs.error, 'approval_expiry_close_failed')
        expect(failures).toHaveLength(1)
        expect(failures[0]).toMatchObject({ taskId: 'task-telegram', requestId: 'approval-T' })
        expect(ctx.entryCount()).toBe(0)
        expect(slack.lastEdit()).toMatchObject({
          messageId: 'slack-bot-1',
          content: APPROVAL_EXPIRED_TEXT,
        })
      })

      it('a disconnected adapter is logged and the next entry is closed', async () => {
        const { telegram, bot, slack, ctx } = await telegramAndSlackEntries()
        await telegram.disconnect()

        await vi.advanceTimersByTimeAsync(DAY)
        await ctx.sweep()

        expect(bot.api.editMessageText).not.toHaveBeenCalled()
        const failures = loggedLines(logs.error, 'approval_expiry_close_failed')
        expect(failures).toHaveLength(1)
        expect(failures[0]).toMatchObject({
          taskId: 'task-telegram',
          requestId: 'approval-T',
          message: 'telegram_not_connected',
        })
        expect(ctx.entryCount()).toBe(0)
        expect(slack.lastEdit()).toMatchObject({
          messageId: 'slack-bot-1',
          content: APPROVAL_EXPIRED_TEXT,
        })
      })
    })
  })

  describe('the sweep closes a sync-site prompt by message id', () => {
    it.each<SyncSite>(['progress-failed', 'no-task-id'])('site %s', async site => {
      const fake = new FakeAdapter('slack')
      const ctx = buildReader(ChannelReader, [fake.adapter])
      const expiresAt = NOW + DAY
      await syncPrompt(
        ctx,
        channelMessage('slack', 'run the tool'),
        approvalPayload('approval-S', { expiresAt, taskId: 'task-sync' }),
        site
      )
      expect(fake.sent).toHaveLength(1)
      expect(hasButtons(fake.sent[0]?.options)).toBe(true)
      expect(ctx.entries()[0]?.messageId).toBe('slack-bot-1')

      await vi.advanceTimersByTimeAsync(DAY)
      await ctx.sweep()

      expect(fake.edits).toHaveLength(1)
      const close = fake.lastEdit()
      expect(close?.messageId).toBe('slack-bot-1')
      expect(close?.content).toBe(APPROVAL_EXPIRED_TEXT)
      expect(hasButtons(close?.options)).toBe(false)
      expect(close?.options?.runId).toBe('task-sync')
      expect(ctx.entryCount()).toBe(0)
    })

    it('R24: a prompt post that returned no id is dropped at expiry with no edit', async () => {
      const fake = new FakeAdapter('slack')
      ;(fake.adapter.sendMessage as Mock).mockImplementationOnce(async () => undefined)
      const ctx = buildReader(ChannelReader, [fake.adapter])
      const expiresAt = NOW + DAY
      await syncPrompt(
        ctx,
        channelMessage('slack', 'run the tool'),
        approvalPayload('approval-S', { expiresAt, taskId: 'task-sync' }),
        'no-task-id'
      )
      expect(fake.adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(ctx.entryCount()).toBe(1)
      expect(ctx.entries()[0]?.messageId).toBeUndefined()

      await vi.advanceTimersByTimeAsync(DAY)
      await ctx.sweep()

      expect(ctx.entryCount()).toBe(0)
      expect(fake.adapter.editMessage).not.toHaveBeenCalled()
    })
  })

  it('an expired email approval is dropped silently', async () => {
    const email = new FakeAdapter('email')
    const ctx = buildReader(ChannelReader, [email.adapter])
    const expiresAt = NOW + DAY
    await syncPrompt(
      ctx,
      channelMessage('email', 'run the tool'),
      approvalPayload('approval-E', { expiresAt, taskId: 'task-email' }),
      'email'
    )
    expect(ctx.entryCount()).toBe(1)
    const sendsBefore = (email.adapter.sendMessage as Mock).mock.calls.length

    await vi.advanceTimersByTimeAsync(DAY)
    await ctx.sweep()

    expect(ctx.entryCount()).toBe(0)
    expect((email.adapter.sendMessage as Mock).mock.calls.length).toBe(sendsBefore)
    expect(email.adapter.editMessage).not.toHaveBeenCalled()
  })

  it('a terminal approval_timeout closes the prompt', async () => {
    const run = await pausedRun('approval-A', NOW + LIFETIME)
    const readsBefore = run.host.reads
    expect(readsBefore).toBeGreaterThan(0)
    const sentBefore = run.fake.sent.length

    await run.terminal('completed', 'approval_timeout')

    const close = run.fake.lastEdit()
    expect(close?.messageId).toBe(statusMessageId(run))
    expect(close?.content).toBe(APPROVAL_EXPIRED_TEXT)
    expect(hasButtons(close?.options)).toBe(false)
    expect(run.entryCount()).toBe(0)
    expect(run.fake.sent.length).toBe(sentBefore)
    noDenialText(run.fake)
    expect(run.host.reads).toBe(readsBefore)
  })

  describe('the sweep and the timeout terminal close a prompt once', () => {
    async function runWithEmailSentinel(expiresAt: number) {
      const email = new FakeAdapter('email')
      const run = await pausedRun('approval-A', expiresAt, { extraAdapters: [email.adapter] })
      await syncPrompt(
        run,
        channelMessage('email', 'run the tool', 'user-2'),
        approvalPayload('approval-E', { expiresAt, taskId: 'task-email', userId: 'user-2' }),
        'email'
      )
      expect(run.entryCount()).toBe(2)
      return run
    }

    function closedOnce(run: Run, sentBefore: number, readsBefore: number): void {
      const expiryEdits = run.fake.edits.filter(edit => edit.content === APPROVAL_EXPIRED_TEXT)
      expect(expiryEdits).toHaveLength(1)
      expect(expiryEdits[0]?.messageId).toBe(statusMessageId(run))
      expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
      expect(run.fake.sent.length).toBe(sentBefore)
      noDenialText(run.fake)
      expect(run.host.reads).toBe(readsBefore)
    }

    it('sweep first', async () => {
      const expiresAt = NOW + DAY
      const run = await runWithEmailSentinel(expiresAt)
      const sentBefore = run.fake.sent.length
      const readsBefore = run.host.reads
      expect(readsBefore).toBeGreaterThan(0)

      await vi.advanceTimersByTimeAsync(DAY)
      await run.sweep()
      // The sweep visited the map: both expired entries are gone.
      expect(run.entryCount()).toBe(0)
      await expect(run.terminal('completed', 'approval_timeout')).resolves.toBeUndefined()
      await settle()

      closedOnce(run, sentBefore, readsBefore)
    })

    it('terminal first', async () => {
      const expiresAt = NOW + DAY
      const run = await runWithEmailSentinel(expiresAt)
      const sentBefore = run.fake.sent.length
      const readsBefore = run.host.reads
      expect(readsBefore).toBeGreaterThan(0)

      await vi.advanceTimersByTimeAsync(DAY)
      await run.terminal('completed', 'approval_timeout')
      expect(run.entryCount()).toBe(1)
      await run.sweep()
      // The sweep visited the map: it removed the email entry.
      expect(run.entryCount()).toBe(0)
      await settle()

      closedOnce(run, sentBefore, readsBefore)
    })
  })

  it('a decision in flight at expiry is not closed', async () => {
    const expiresAt = NOW + DAY
    const run = await pausedRun('approval-A', expiresAt)
    await syncPrompt(
      run,
      channelMessage('slack', 'run the tool', 'user-2'),
      approvalPayload('approval-S', { expiresAt, taskId: 'task-sync', userId: 'user-2' }),
      'no-task-id'
    )
    // The status message is slack-bot-1; the sync prompt is the next post.
    const syncMessageId = `slack-bot-${run.fake.sent.length}`
    expect(syncMessageId).toBe('slack-bot-2')
    expect(run.entryCount()).toBe(2)
    const held = deferred<{ success: boolean; error?: string }>()
    run.rpc.sendApproval.mockImplementationOnce(() => held.promise)
    run.host.answer = pendingAnswer

    const decision = run.decide('/approve')
    await settle()
    expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(DAY)
    await run.sweep()
    expect(run.entryCount()).toBe(1)
    expect(run.entry()?.requestId).toBe('approval-A')
    const statusEdits = () => run.fake.edits.filter(e => e.messageId === statusMessageId(run))
    expect(statusEdits().map(e => e.content)).not.toContain(APPROVAL_EXPIRED_TEXT)
    expect(run.fake.edits.find(e => e.messageId === syncMessageId)?.content).toBe(
      APPROVAL_EXPIRED_TEXT
    )

    held.resolve({ success: true })
    await decision
    await settle()
    expect(statusEdits().at(-1)?.content).toBe('Approved. Processing...')
    expect(statusEdits().map(e => e.content)).not.toContain(APPROVAL_EXPIRED_TEXT)
  })

  it('a missing expiry keeps the approval and logs', async () => {
    const run = await pausedRun('approval-A', undefined)
    expect(run.entry()?.expiresAt).toBeNull()
    const missing = loggedLines(logs.error, 'approval_expiry_missing')
    expect(missing.length).toBeGreaterThan(0)
    expect(missing[0]).toMatchObject({ level: 'error', requestId: 'approval-A' })

    for (let day = 0; day < 8; day += 1) {
      await vi.advanceTimersByTimeAsync(DAY)
      await run.sweep()
    }
    expect(run.entryCount()).toBe(1)
    expect(run.fake.editTexts()).not.toContain(APPROVAL_EXPIRED_TEXT)

    run.host.answer = pendingAnswer
    await run.decide('/approve')
    expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
    expect(run.rpc.sendApproval.mock.calls[0]?.[1]).toBe('approval-A')
  })

  describe('a refused or failed decision leaves the entry sweepable', () => {
    async function expectSweepable(run: Run, reply: string, expiresAt: number) {
      expect(run.fake.sent.map(s => s.content)).toContain(reply)
      expect(run.entryCount()).toBe(1)
      expect(run.entry()?.decisionsInFlight).toBe(0)

      await vi.advanceTimersByTimeAsync(expiresAt - Date.now())
      await run.sweep()
      expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
      expect(run.entryCount()).toBe(0)
    }

    it('the Host answers success: false', async () => {
      const expiresAt = NOW + DAY
      const run = await pausedRun('approval-A', expiresAt)
      run.rpc.sendApproval.mockResolvedValueOnce({ success: false, error: 'approval refused' })

      await run.decide('/approve')

      expect(run.rpc.sendApproval).toHaveBeenCalledTimes(1)
      await expectSweepable(run, 'Failed to send approval: approval refused', expiresAt)
    })

    it('the fetch rejects under the real rpcClient', async () => {
      const expiresAt = NOW + DAY
      const run = await pausedRun('approval-A', expiresAt)
      const fetchMock = vi.fn(async () => {
        throw new TypeError('fetch failed')
      })
      vi.stubGlobal('fetch', fetchMock)
      const real = new RPCClient('http://mcp-host.test')
      run.rpc.sendApproval.mockImplementationOnce(((...args: unknown[]) =>
        real.sendApproval(...(args as Parameters<typeof real.sendApproval>))) as never)

      await run.decide('/approve')

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(loggedLines(logs.error, 'rpc_approval_failed')).toHaveLength(1)
      await expectSweepable(run, 'Failed to send approval: fetch failed', expiresAt)
    })
  })

  it('a throw from the decision call resets the counter', async () => {
    const expiresAt = NOW + DAY
    const run = await pausedRun('approval-A', expiresAt)
    run.rpc.sendApproval.mockRejectedValueOnce(new Error('approval call threw'))

    await expect(run.decide('/approve')).rejects.toThrow('approval call threw')

    expect(run.entry()?.decisionsInFlight).toBe(0)
    await vi.advanceTimersByTimeAsync(DAY)
    await run.sweep()
    expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
    expect(run.entryCount()).toBe(0)
  })

  it('two decisions in flight keep the entry out of the sweep until both return', async () => {
    const expiresAt = NOW + DAY
    const run = await pausedRun('approval-A', expiresAt)
    const first = deferred<{ success: boolean; error?: string }>()
    const second = deferred<{ success: boolean; error?: string }>()
    run.rpc.sendApproval
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)

    const firstDecision = run.decide('/approve')
    const secondDecision = run.decide('/approve')
    await settle()
    expect(run.rpc.sendApproval).toHaveBeenCalledTimes(2)
    expect(run.entry()?.decisionsInFlight).toBe(2)

    first.resolve({ success: false, error: 'approval refused' })
    await firstDecision
    await vi.advanceTimersByTimeAsync(DAY)
    await run.sweep()
    expect(run.entryCount()).toBe(1)
    expect(run.fake.editTexts()).not.toContain(APPROVAL_EXPIRED_TEXT)

    second.resolve({ success: false, error: 'approval refused' })
    await secondDecision
    await run.sweep()
    expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
    expect(run.entryCount()).toBe(0)
  })

  describe('the Host wire fixture', () => {
    // The fixture's expiry is the Host lifetime after its fixed clock; the
    // Reader runs at that clock so the approval is live.
    const wireStart = () => pauseWire().pollAnswer.approval.expiresAt - LIFETIME

    beforeEach(() => {
      vi.setSystemTime(wireStart())
    })

    it('reads the expiry from the Host payloads', async () => {
      const wire = pauseWire()
      const expected = wire.suspended.expiresAt
      expect(wire.pollAnswer.approval.expiresAt).toBe(expected)
      expect(wire.syncResponse.approval.expiresAt).toBe(expected)
      const seen: Array<[string, number | null | undefined]> = []

      // onSuspended: the read is still pending, so the event's own expiry is used.
      const streamRun = await startRun(ChannelReader)
      await streamRun.stream.options.onSuspended(pauseWire().suspended)
      await settle()
      expect(streamRun.entry()?.requestId).toBe(wire.suspended.requestId)
      seen.push(['onSuspended', streamRun.entry()?.expiresAt])

      // The poll path: the read answers waiting_approval before any event.
      const pollRun = await startRun(ChannelReader)
      pollRun.host.answer = () => pauseWire().pollAnswer
      await vi.advanceTimersByTimeAsync(2_000)
      expect(pollRun.entry()?.requestId).toBe(wire.pollAnswer.approval.requestId)
      seen.push(['poll', pollRun.entry()?.expiresAt])

      // The three sync sites: the Host answers the message itself.
      const sites: Array<[SyncSite, 'slack' | 'email']> = [
        ['no-task-id', 'slack'],
        ['progress-failed', 'slack'],
        ['email', 'email'],
      ]
      for (const [site, channelType] of sites) {
        const fake = new FakeAdapter(channelType)
        const ctx = buildReader(ChannelReader, [fake.adapter])
        if (site === 'progress-failed') {
          ctx.rpc.sendMessage.mockRejectedValueOnce(new Error('async send failed'))
        }
        ctx.rpc.sendMessage.mockResolvedValueOnce(pauseWire().syncResponse)
        await ctx.reader.handleMessages([channelMessage(channelType, 'run the tool')])
        expect(ctx.entryCount()).toBe(1)
        expect(ctx.entries()[0]?.requestId).toBe(wire.syncResponse.approval.requestId)
        seen.push([site, ctx.entries()[0]?.expiresAt])
      }

      expect(seen).toEqual([
        ['onSuspended', expected],
        ['poll', expected],
        ['no-task-id', expected],
        ['progress-failed', expected],
        ['email', expected],
      ])
    })

    it('a prompt delivered by the poll keeps the Host expiry', async () => {
      const wire = pauseWire()
      const run = await startRun(ChannelReader)
      run.host.answer = () => pauseWire().pollAnswer
      await vi.advanceTimersByTimeAsync(2_000)
      const entry = run.entry()
      expect(entry?.requestId).toBe(wire.pollAnswer.approval.requestId)
      expect(entry?.expiresAt).toBe(wire.pollAnswer.approval.expiresAt)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(true)
      const editsBefore = run.fake.edits.length
      const readsBefore = run.host.reads

      // The suspended event for the same id arrives after the poll prompted it.
      await run.stream.options.onSuspended(pauseWire().suspended)
      await settle()
      expect(run.host.reads).toBe(readsBefore + 1)
      expect(run.fake.edits.length).toBe(editsBefore)
      expect(run.entry()).toBe(entry)
      expect(run.entry()?.expiresAt).toBe(wire.suspended.expiresAt)

      // The token is set: the poll loop no longer reads.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(run.host.reads).toBe(readsBefore + 1)

      for (let day = 0; day < 7; day += 1) {
        await vi.advanceTimersByTimeAsync(DAY)
        await run.sweep()
      }
      expect(Date.now()).toBeGreaterThanOrEqual(wire.pollAnswer.approval.expiresAt)
      expect(run.fake.lastEdit()?.content).toBe(APPROVAL_EXPIRED_TEXT)
      expect(hasButtons(run.fake.lastEdit()?.options)).toBe(false)
      expect(run.entryCount()).toBe(0)
      expect(run.host.reads).toBe(readsBefore + 1)
    })
  })
})
