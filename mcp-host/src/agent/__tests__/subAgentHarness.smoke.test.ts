/**
 * Smoke tests for the helper sub-agent harness extensions that stage 2 tests
 * build on. Each test drives one harness item on a stage 1 turn: the parent
 * makes a manual connector call, which opens the parent's own approval card.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BasicSafety } from '../../core/safety'
import type { ToolCall } from '../../core/types'
import { ensureReporter } from '../../progress/sseProgressReporter'
import {
  HARNESS_SENDER,
  HARNESS_UNKNOWN_CHANNEL_TYPE,
  type HarnessChannelType,
  type SubAgentHarness,
  createSubAgentHarness,
  harnessRunId,
} from './helpers/subAgentHarness'

const connectorCall = (id: string): ToolCall => ({
  id,
  name: 'jira__create',
  arguments: { query: 'smoke' },
})

const cardOptions = {
  channelType: 'rpc' as const,
  mode: 'manual' as const,
  ceiling: 'manual' as const,
  mcpTools: [{ name: 'jira__create', server: 'jira' }],
}

describe('sub-agent harness: turns that wait on a card', () => {
  let harness: SubAgentHarness | undefined

  afterEach(async () => {
    await harness?.dispose()
    harness = undefined
  })

  it('an rpc message carries its Host ref as the channel id', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      script: { parent: [[connectorCall('c1')], 'parent after'], helpers: {} },
    })
    await harness.runTurn()
    const channel = harness.channelOf()
    expect(channel.channelId).toBe('fixture-host')
    // The binding check accepts the id the originating message carries.
    const approved = await harness.decide('approve', channel)
    expect(approved).toEqual({ success: true })
  })

  it('startTurn returns once the turn starts and waitForCard resolves on the next suspend', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      script: { parent: [[connectorCall('c1')], 'parent after'], helpers: {} },
    })
    const started = await harness.startTurn()
    expect(started.taskId).toBe(harness.currentTaskId)
    // The turn has not reached its card yet, so this waits for it.
    expect(harness.agent.getPendingApprovals()).toEqual([])
    const card = await harness.waitForCard()
    expect(card.taskId).toBe(started.taskId)
    await started.settled
    expect(harness.agent.getPendingApprovals()).toHaveLength(1)
    expect(harness.toolSpy('jira__create').count).toBe(0)
  })

  it('waitForCard takes a card that was already open when it is called, once', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      script: { parent: [[connectorCall('c1')], 'parent after'], helpers: {} },
    })
    const started = await harness.startTurn()
    await started.settled
    // The card is open before the first waitForCard call.
    expect(harness.agent.getPendingApprovals()).toHaveLength(1)
    await harness.waitForCard()
    // A second call waits for a new card: this one was taken.
    const second = Promise.race([
      harness.waitForCard().then(() => 'card'),
      new Promise<string>(resolve => setTimeout(() => resolve('none'), 50)),
    ])
    expect(await second).toBe('none')
  })

  it('waitForCard does not hand out a re-emitted card twice', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      script: { parent: [[connectorCall('c1')], 'parent after'], helpers: {} },
    })
    const started = await harness.startTurn()
    const first = await harness.waitForCard()
    await started.settled
    const reporter = ensureReporter(started.taskId, harness.lifecycle, new BasicSafety())
    // The broker re-sends its front card with a new display name.
    reporter.emitSuspended('Helper a: re-sent (1 more waiting)', first.requestId)
    reporter.emitSuspended('Helper b: new card', 'request-new')
    const second = await harness.waitForCard()
    expect(second.requestId).toBe('request-new')
  })

  it('waitForCard never hands one turn another turn card', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      maxConcurrent: 2,
      chats: { other: { sender: 'harness-other-user' } },
      script: {
        parent: [[connectorCall('c1')], [connectorCall('c2')], 'parent after', 'parent after'],
        helpers: {},
      },
    })
    // The first turn's card is left open and never waited on.
    const first = await harness.startTurn()
    await first.settled
    const second = await harness.startTurn('another chat', { chat: 'other' })
    const card = await harness.waitForCard()
    expect(card.taskId).toBe(second.taskId)
    expect(card.taskId).not.toBe(first.taskId)
    // The first turn's card is still there for its own task.
    expect((await harness.waitForCard(first.taskId)).taskId).toBe(first.taskId)
  })

  it('decide approves the parent card through the route path and the call runs once', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      script: { parent: [[connectorCall('c1')], 'parent after'], helpers: {} },
    })
    const started = await harness.startTurn()
    await harness.waitForCard()
    await started.settled

    const result = await harness.decide('approve', {
      userId: HARNESS_SENDER,
      channelType: 'rpc',
      channelId: 'fixture-host',
    })
    expect(result.success).toBe(true)
    await vi.waitFor(() => expect(harness!.toolSpy('jira__create').count).toBe(1))
    expect(harness.toolSpy('jira__create').count).toBe(1)
    expect(harness.agent.getPendingApprovals()).toEqual([])
  })

  it('decide rejects a decision that names another channel id and the card stays open', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      script: { parent: [[connectorCall('c1')], 'parent after'], helpers: {} },
    })
    const started = await harness.startTurn()
    await harness.waitForCard()
    await started.settled

    const rejected = await harness.decide('approve', {
      userId: HARNESS_SENDER,
      channelType: 'rpc',
      channelId: 'harness-rpc-channel',
    })
    expect(rejected.success).toBe(false)
    expect(rejected.error).toContain('channel')
    const denied = await harness.decide('deny', {
      userId: HARNESS_SENDER,
      channelType: 'rpc',
      channelId: 'harness-rpc-channel',
    })
    expect(denied.success).toBe(false)
    expect(harness.toolSpy('jira__create').count).toBe(0)
    expect(harness.agent.getPendingApprovals()).toHaveLength(1)
  })

  it('multi-chat mode runs two chats through a real SessionProcessor', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      maxConcurrent: 2,
      chats: { other: { sender: 'harness-other-user' } },
      script: {
        parent: [[connectorCall('c1')], [connectorCall('c2')], 'parent after', 'parent after'],
        helpers: {},
      },
    })
    expect(harness.sessionProcessor).toBeDefined()
    const first = await harness.startTurn()
    const second = await harness.startTurn('another chat', { chat: 'other' })
    await Promise.all([first.settled, second.settled])

    expect(harness.chatSessionKey()).not.toBe(harness.chatSessionKey('other'))
    const pending = harness.agent.getPendingApprovals()
    expect(pending.map(p => p.userId).sort()).toEqual(['harness-other-user', HARNESS_SENDER])
    // Each chat's card is decided by its own sender and channel.
    const other = harness.channelOf('other')
    const result = await harness.decide('approve', {
      ...other,
      requestId: pending.find(p => p.userId === other.userId)!.requestId,
    })
    expect(result.success).toBe(true)
    // The first chat's sender cannot decide the other chat's card.
    const crossed = await harness.decide('approve', {
      ...harness.channelOf(),
      requestId: pending.find(p => p.userId === HARNESS_SENDER)!.requestId,
      userId: 'harness-other-user',
    })
    expect(crossed.success).toBe(false)
  })

  it.each<HarnessChannelType>(['teams', 'telegram', 'cli', HARNESS_UNKNOWN_CHANNEL_TYPE])(
    'a turn runs on channel type %s',
    async channelType => {
      harness = createSubAgentHarness({
        channelType,
        mode: 'allow_all',
        script: { parent: ['parent says hi'], helpers: {} },
      })
      await harness.runTurn()
      expect(harness.replies).toEqual(['parent says hi'])
      expect((await harness.liveConversation()).channel_type).toBe(channelType)
    }
  )

  it('taskTokenCap sets the per-task token cap on the turn', async () => {
    const script = {
      parent: [[connectorCall('c1')], 'parent after'] as Array<ToolCall[] | string>,
      helpers: {},
    }
    const uncapped = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      mcpTools: [{ name: 'jira__create', server: 'jira' }],
      script,
    })
    await uncapped.runTurn()
    const uncappedCalls = uncapped.modelCalls.filter(c => c.role === 'parent').length
    await uncapped.dispose()
    expect(uncappedCalls).toBe(2)

    // Each scripted model call reports 10 tokens, so a cap of 5 cuts the task
    // after its first call.
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      mcpTools: [{ name: 'jira__create', server: 'jira' }],
      taskTokenCap: 5,
      script,
    })
    await harness.runTurn()
    expect(harness.modelCalls.filter(c => c.role === 'parent').length).toBeLessThan(uncappedCalls)
  })

  it('cancel(taskId) cancels an earlier chat turn while a later turn is the current one', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      maxConcurrent: 2,
      chats: { other: { sender: 'harness-other-user' } },
      script: {
        parent: [[connectorCall('c1')], [connectorCall('c2')], 'parent after', 'parent after'],
        helpers: {},
      },
    })
    const first = await harness.startTurn()
    await harness.waitForCard(first.taskId)
    const second = await harness.startTurn('another chat', { chat: 'other' })
    await harness.waitForCard(second.taskId)
    expect(harness.currentTaskId).toBe(second.taskId)

    harness.cancel(first.taskId)
    expect(harness.lifecycle.getStatus(first.taskId)).toBe('cancelled')
    expect(harness.lifecycle.getStatus(second.taskId)).not.toBe('cancelled')
    // The later turn's card is the one still pending.
    expect(harness.agent.getPendingApprovals().map(p => p.userId)).toEqual(['harness-other-user'])
  })

  it('a turn cancelled before the processor dispatched it never runs, and its settled resolves', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      maxConcurrent: 1,
      script: { parent: [[connectorCall('c1')], 'parent after', 'second turn'], helpers: {} },
    })
    // The first turn holds the only slot while its card is open.
    const first = await harness.startTurn()
    await harness.waitForCard(first.taskId)
    const second = await harness.startTurn('queued behind the card')
    expect(harness.lifecycle.getStatus(second.taskId)).toBe('pending')

    harness.cancel(second.taskId)
    await second.settled
    expect(harness.lifecycle.getStatus(second.taskId)).toBe('cancelled')
    expect(harness.dispatched).toEqual([first.taskId])
    // Positive control: the first turn still runs to its end once decided.
    expect(await harness.decide('approve', harness.channelOf())).toEqual({ success: true })
    await vi.waitFor(() => expect(harness!.replies).toEqual(['parent after']))
    expect(harness.dispatched).toEqual([first.taskId])
  })

  it('a thread id gives two chats of one sender on one Host ref their own sessions', async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      maxConcurrent: 2,
      chats: { second: { sender: HARNESS_SENDER, threadId: 'chat-two' } },
      script: { parent: ['first reply', 'second reply'], helpers: {} },
    })
    expect(harness.chatSessionKey()).toBe(`${HARNESS_SENDER}:rpc:fixture-host:default`)
    expect(harness.chatSessionKey('second')).toBe(`${HARNESS_SENDER}:rpc:fixture-host:chat-two`)
    await harness.runTurn('in the first chat')
    await harness.runTurn('in the second chat', { chat: 'second' })
    expect(harness.replies).toEqual(['first reply', 'second reply'])
    expect(harness.chatConversation()).not.toBe(harness.chatConversation('second'))
    expect(harness.chatConversation('second')?.turns.map(t => t.user_input)).toEqual([
      'in the second chat',
    ])
    expect(harness.chatConversation()?.turns.map(t => t.user_input)).toEqual(['in the first chat'])
  })

  it('a traced turn carries a UUID-shaped run id on its governed events', async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      trace: true,
      script: { parent: ['traced reply'], helpers: {} },
    })
    await harness.runTurn()
    expect(harness.governedEvents.length).toBeGreaterThan(0)
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    for (const event of harness.governedEvents) {
      expect(event.runId).toBe(harnessRunId(1))
      expect(event.runId).toMatch(uuid)
    }
  })

  it('classifyCommand answers each command with its own verdict', async () => {
    harness = createSubAgentHarness({
      ...cardOptions,
      classifyCommand: { 'ls -la': 'APPROVE', 'rm -rf': 'ESCALATE' },
      classify: () => 'DENY',
      script: { parent: ['parent says hi'], helpers: {} },
    })
    const verdict = async (command: string) =>
      (
        await harness!.provider.completeSingleTurn(
          [{ role: 'user', content: `classify: ${command}` }],
          {}
        )
      ).content
    expect(await verdict('ls -la /srv')).toBe('APPROVE')
    expect(await verdict('rm -rf /srv')).toBe('ESCALATE')
    // A command with no scripted verdict falls through to `classify`.
    expect(await verdict('cat notes')).toBe('DENY')
    expect(harness.classifierCalls).toHaveLength(3)
  })
})
