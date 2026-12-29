import { beforeEach, describe, expect, it, vi } from 'vitest'
import { register } from 'prom-client'
import type { HelperLoop } from '../../agent/helperLoopBuilder'
import { TaskLimitError } from '../../agent/taskExecutionBudget'
import { makeFakeConversation } from '../../core/conversation/__testing__/makeFakeConversation'
import { LlmError, LlmErrorCode } from '../../core/errors'
import type { Tool } from '../../core/interfaces'
import {
  createMockReasoning,
  createMockRegistry,
  createMockTool,
} from '../../core/orchestration/__tests__/toolUseLoopRetryableTestUtils'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import { buildLoopConfig } from '../../core/orchestration/loopConfig'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import { BasicSafety } from '../../core/safety/safety'
import type { LoopResult, PendingApproval, RespondResult } from '../../core/types'
import { CodexProxyError } from '../../llm/codexLlmProxyClient'
import { CodexSubscriptionProvider } from '../../llm/codexSubscription'
import { logger } from '../../logger'
import { isContextOverflowError, truncateAnswer } from '../helperOutcome'
import {
  HELPER_MAX_ITERATIONS,
  WITHHELD_RESULT_TEXT,
  connectRequiredResultText,
  unavailableToolResultText,
} from '../limits'
import { type HelperRunInput, runHelper } from '../runHelper'

const loopMock = vi.hoisted(() => ({ override: [] as Array<() => Promise<LoopResult>> }))
vi.mock('../../core/orchestration/toolUseLoop', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/orchestration/toolUseLoop')>()
  return {
    ...actual,
    runToolUseLoop: vi.fn((...args: Parameters<typeof actual.runToolUseLoop>) => {
      const next = loopMock.override.shift()
      return next ? next() : actual.runToolUseLoop(...args)
    }),
  }
})

interface Setup {
  cards?: Record<string, { reason?: 'connect_required'; server?: string }>
  /** Names the config registry runs but the helper's own registry does not resolve. */
  hidden?: string[]
  tools?: string[]
  results: RespondResult[]
  controller?: Partial<Parameters<typeof buildLoopConfig>[0]['loopController']>
}

function makeLoop(setup: Setup) {
  const names = setup.tools ?? ['file_read', 'github__list_issues', 'http_request']
  const tools = [
    ...new Set([...names, ...(setup.hidden ?? []), ...Object.keys(setup.cards ?? {})]),
  ].map(n => createMockTool(n))
  const spies = new Map<string, Tool>(tools.map(t => [t.name(), t]))
  const reasoning = createMockReasoning(setup.results)
  const events = new SimpleEventEmitter()
  let used = 0
  events.on('loop:iteration', () => {
    used += 1
  })
  const config = buildLoopConfig({
    reasoning,
    toolRegistry: createMockRegistry(tools),
    safety: new BasicSafety(),
    events,
    conversation: makeFakeConversation(),
    maxIterations: 4,
    loopController: setup.controller ?? {
      beforeTool: (name, params, id) => {
        const card = setup.cards?.[name]
        if (!card) return 'proceed'
        const approval: PendingApproval = {
          request_id: `req-${id}`,
          tool_name: name,
          parameters: params,
          description: 'card',
          tool_call_id: id ?? '',
          context_snapshot: [],
          ...(card.reason ? { reason: card.reason, mcpServerName: card.server } : {}),
        }
        return { type: 'suspend', approval }
      },
    },
  })
  const visible = (setup.tools ?? names).filter(n => !(setup.hidden ?? []).includes(n))
  const resolvable = new Set([
    ...visible,
    ...Object.keys(setup.cards ?? {}).filter(n => !(setup.hidden ?? []).includes(n)),
  ])
  const loop: HelperLoop = {
    config,
    initialMessages: [{ role: 'user', content: 'do the work' }],
    files: [],
    registry: {
      ...createMockRegistry(tools),
      get: (n: string) => (resolvable.has(n) ? (spies.get(n) ?? null) : null),
    },
    iterationsUsed: () => used,
    correlateApproval: () => {},
  }
  const lastMessages = () => {
    const calls = [
      ...vi.mocked(reasoning.respondWithTools).mock.calls,
      ...vi.mocked(reasoning.continueWithToolResults).mock.calls,
    ]
    return calls.flatMap(c => c[0].messages)
  }
  const spy = (n: string) => vi.mocked(spies.get(n)!.execute)
  return { loop, lastMessages, spy, reasoning }
}

function input(over: Partial<HelperRunInput> = {}): HelperRunInput {
  return {
    taskId: 'task-77',
    label: 'jira',
    signal: new AbortController().signal,
    timeoutSignal: new AbortController().signal,
    safety: new BasicSafety(),
    metrics: { mode: () => 'manual', surface: 'slack' },
    ...over,
  }
}

const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({
  id,
  name,
  arguments: args,
})
const toolCalls = (...calls: ReturnType<typeof call>[]): RespondResult => ({
  type: 'tool_calls',
  calls,
})
const text = (content: string): RespondResult => ({ type: 'text', content })

async function metricValue(name: string, labels: Record<string, string> = {}) {
  const metric = register.getSingleMetric(name)
  if (!metric) return 0
  const { values } = await (
    metric as unknown as {
      get(): Promise<{
        values: Array<{ value: number; labels: Record<string, string>; metricName?: string }>
      }>
    }
  ).get()
  return values
    .filter(v => !v.metricName || v.metricName === name)
    .filter(v => Object.entries(labels).every(([k, val]) => v.labels[k] === val))
    .reduce((sum, v) => sum + v.value, 0)
}

async function secondsCount(): Promise<number> {
  const histogram = register.getSingleMetric('clerum_mcp_host_helper_running_seconds')
  if (!histogram) return 0
  const { values } = await (
    histogram as unknown as {
      get(): Promise<{ values: Array<{ metricName?: string; value: number }> }>
    }
  ).get()
  return (
    values.find(v => v.metricName === 'clerum_mcp_host_helper_running_seconds_count')?.value ?? 0
  )
}

beforeEach(() => {
  loopMock.override.length = 0
  vi.restoreAllMocks()
})

describe('runHelper withholding', () => {
  it('withholds a card-needing call; the third call gets not-executed; completed with the exact entry', async () => {
    const { loop, lastMessages, spy } = makeLoop({
      cards: { github__list_issues: {} },
      results: [
        toolCalls(
          call('c1', 'file_read'),
          call('c2', 'github__list_issues', { repo: 'evenfire' }),
          call('c3', 'http_request')
        ),
        text('final words'),
      ],
    })
    const r = await runHelper(input(), loop)
    expect(spy('github__list_issues')).toHaveBeenCalledTimes(0)
    expect(spy('http_request')).toHaveBeenCalledTimes(0)
    expect(spy('file_read')).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({
      status: 'completed',
      answer: 'final words',
      partial: true,
      needs_approval: [
        {
          tool: 'github__list_issues',
          arguments: { repo: 'evenfire' },
          reason: 'approval_required',
        },
      ],
    })
    const toolMessages = lastMessages().filter(m => m.role === 'tool')
    expect(toolMessages).toContainEqual(expect.objectContaining({ content: WITHHELD_RESULT_TEXT }))
    expect(toolMessages).toContainEqual(
      expect.objectContaining({
        tool_call_id: 'c3',
        content: expect.stringContaining('Not executed'),
      })
    )
  })

  it.each([
    'clerum__spawn_agent',
    'cron_manage',
    'workflow_trigger',
    'memory_write',
    'desktop_click',
  ])('%s carded by name is not listed; helper sees the unavailable text', async name => {
    const { loop, lastMessages } = makeLoop({
      cards: { [name]: {} },
      hidden: [name],
      results: [toolCalls(call('c1', name, { x: 1 })), text('done')],
    })
    const r = await runHelper(input(), loop)
    expect(r.needs_approval).toEqual([])
    expect(r.partial).toBe(false)
    expect(r.status).toBe('completed')
    expect(lastMessages()).toContainEqual(
      expect.objectContaining({ role: 'tool', content: unavailableToolResultText(name) })
    )
  })

  it('dedupes identical entries and caps at 8 with needs_approval_omitted', async () => {
    const results: RespondResult[] = []
    for (let i = 0; i < 12; i++) {
      results.push(toolCalls(call(`a${i}`, 'github__list_issues', { n: i })))
      if (i === 3) results.push(toolCalls(call('dup', 'github__list_issues', { n: 3 })))
    }
    results.push(text('end'))
    const { loop } = makeLoop({ cards: { github__list_issues: {} }, results })
    const r = await runHelper(input(), loop)
    expect(r.needs_approval).toHaveLength(8)
    expect(new Set(r.needs_approval.map(e => JSON.stringify(e.arguments))).size).toBe(8)
    expect(r.needs_approval_omitted).toBe(4)
    expect(r.partial).toBe(true)
    expect(r.status).toBe('completed')
  })

  it('25 model calls in total across re-entries, then iteration_limit', async () => {
    const results = Array.from({ length: 40 }, (_, i) =>
      toolCalls(call(`c${i}`, 'github__list_issues', { n: i % 2 }))
    )
    const { loop, reasoning } = makeLoop({ cards: { github__list_issues: {} }, results })
    const r = await runHelper(input(), loop)
    const calls =
      vi.mocked(reasoning.respondWithTools).mock.calls.length +
      vi.mocked(reasoning.continueWithToolResults).mock.calls.length
    expect(calls).toBe(HELPER_MAX_ITERATIONS)
    expect(r).toMatchObject({ status: 'failed', reason: 'iteration_limit' })
    expect(r.needs_approval).toHaveLength(2)
  })

  it('connect_required: attempted once, result dropped, listed with the connector text', async () => {
    const { loop, lastMessages } = makeLoop({
      cards: { github__list_issues: { reason: 'connect_required', server: 'github' } },
      results: [toolCalls(call('c1', 'github__list_issues', { repo: 'evenfire' })), text('ok')],
    })
    const r = await runHelper(input(), loop)
    expect(r.needs_approval).toEqual([
      { tool: 'github__list_issues', arguments: { repo: 'evenfire' }, reason: 'connect_required' },
    ])
    expect(lastMessages()).toContainEqual(
      expect.objectContaining({ role: 'tool', content: connectRequiredResultText('github') })
    )
  })

  it('arguments_redacted for a secret-shaped argument; arguments_truncated over 2000 chars', async () => {
    const secret = ['sk', 'live', 'abc123def456ghi789jkl012'].join('-')
    const { loop } = makeLoop({
      cards: { github__list_issues: {} },
      results: [
        toolCalls(call('c1', 'github__list_issues', { note: `key ${secret} end` })),
        toolCalls(call('c2', 'github__list_issues', { big: 'x'.repeat(2100) })),
        text('end'),
      ],
    })
    const r = await runHelper(input(), loop)
    expect(r.needs_approval).toHaveLength(2)
    const [redacted, truncated] = r.needs_approval
    expect(redacted.arguments_redacted).toBe(true)
    expect(JSON.stringify(redacted)).not.toContain(secret)
    expect(truncated).toMatchObject({ arguments: {}, arguments_truncated: true })
  })

  it('keeps the context manager active on re-entry', async () => {
    const { loop } = makeLoop({
      cards: { github__list_issues: {} },
      results: [toolCalls(call('c1', 'github__list_issues')), text('end')],
    })
    loop.config.skipContextManager = undefined
    const manage = vi.fn((m: unknown[]) => m)
    loop.config.contextManager = { manage } as never
    await runHelper(input(), loop)
    expect(manage.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(loop.config.skipContextManager).not.toBe(true)
  })
})

function classifiedOverflow(): LlmError {
  // The same steps as LlmPortAdapter.handleProviderError: the provider classifies the
  // raw proxy error, then the adapter wraps it in an LlmError.
  const raw = new CodexProxyError('payload_too_large', 'Codex request is too large')
  const classified = new CodexSubscriptionProvider('gpt-5.3-codex', {} as never).classifyError(raw)
  return new LlmError(
    classified.message,
    'codex-subscription',
    classified.code,
    classified.retryable,
    raw,
    classified.httpStatus,
    classified.providerCode
  )
}

describe('runHelper outcome mapping', () => {
  it.each([
    ['TASK_ITERATION_LIMIT', 'failed', 'parent_budget'],
    ['TASK_DURATION_LIMIT', 'failed', 'parent_budget'],
    ['provider ContextLengthExceeded', 'failed', 'context_overflow'],
    ['boom', 'failed', 'error'],
  ] as const)('maps a throw of %s to %s/%s', async (kind, status, reason) => {
    const err =
      kind === 'TASK_ITERATION_LIMIT' || kind === 'TASK_DURATION_LIMIT'
        ? new TaskLimitError(kind, 'limit')
        : kind === 'boom'
          ? new Error('boom')
          : classifiedOverflow()
    const { loop } = makeLoop({ results: [] })
    loopMock.override.push(() => Promise.reject(err))
    const r = await runHelper(input(), loop)
    expect(r).toMatchObject({ status, reason })
  })

  it('maps an error result the same way as a throw', async () => {
    const { loop } = makeLoop({ results: [] })
    loopMock.override.push(async () => ({ type: 'error', error: classifiedOverflow() }))
    expect(await runHelper(input(), loop)).toMatchObject({
      status: 'failed',
      reason: 'context_overflow',
    })
  })

  it('classifies the real provider error shape as overflow', () => {
    expect(classifiedOverflow().code).toBe(LlmErrorCode.ContextLengthExceeded)
    expect(isContextOverflowError(classifiedOverflow())).toBe(true)
    expect(isContextOverflowError(new Error('maximum context length is 8k'))).toBe(true)
    expect(isContextOverflowError(new Error('boom'))).toBe(false)
    expect(isContextOverflowError('context window')).toBe(false)
  })

  it('timeout cancel -> timed_out, abort cancel -> cancelled', async () => {
    const timeout = new AbortController()
    const a = makeLoop({ results: [] })
    loopMock.override.push(async () => {
      timeout.abort()
      return { type: 'cancelled' }
    })
    expect(await runHelper(input({ timeoutSignal: timeout.signal }), a.loop)).toMatchObject({
      status: 'timed_out',
    })
    const abort = new AbortController()
    const b = makeLoop({ results: [] })
    loopMock.override.push(async () => {
      abort.abort()
      return { type: 'cancelled' }
    })
    expect(await runHelper(input({ signal: abort.signal }), b.loop)).toMatchObject({
      status: 'cancelled',
    })
    const c = makeLoop({ results: [] })
    loopMock.override.push(async () => ({ type: 'cancelled' }))
    expect((await runHelper(input(), c.loop)).status).toBe('cancelled')
  })

  it('a throw after the timeout fired maps to timed_out', async () => {
    const timeout = new AbortController()
    const { loop } = makeLoop({ results: [] })
    loopMock.override.push(async () => {
      timeout.abort()
      throw new Error('gate wait rejected by the signal')
    })
    expect(await runHelper(input({ timeoutSignal: timeout.signal }), loop)).toMatchObject({
      status: 'timed_out',
    })
  })

  it('the token brake maps to failed/token_budget', async () => {
    const { loop } = makeLoop({ results: [text('never')] })
    loop.config.conversation.input_tokens = 100
    loop.config.taskBrake = {
      maxTaskTokens: 10,
      baseline: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
    }
    expect(await runHelper(input(), loop)).toMatchObject({
      status: 'failed',
      reason: 'token_budget',
    })
  })

  it('turn_stop completes with the stop message as the answer', async () => {
    const { loop } = makeLoop({ results: [] })
    loopMock.override.push(async () => ({
      type: 'exhaustion',
      reason: 'turn_stop',
      message: 'stopped here',
      iterations: 1,
    }))
    expect(await runHelper(input(), loop)).toMatchObject({
      status: 'completed',
      answer: 'stopped here',
    })
  })

  it('runHelper itself stops after a withheld call once the signal fired, without re-entering (loop not wired to the signal)', async () => {
    // loop.config.abortSignal is left unset, so the loop hands the withheld
    // call back and only runHelper's own check can stop. Production wires the
    // signal into the loop; the two cases below run that way.
    const abort = new AbortController()
    const { loop, reasoning } = makeLoop({
      cards: { github__list_issues: {} },
      results: [toolCalls(call('c1', 'github__list_issues')), text('never')],
    })
    loop.config.events.on('tool:approval_needed', () => abort.abort())
    const original = loop.config.loopController.beforeTool.bind(loop.config.loopController)
    loop.config.loopController.beforeTool = (...a) => {
      const gate = original(...a)
      abort.abort()
      return gate
    }
    const r = await runHelper(input({ signal: abort.signal }), loop)
    expect(r.status).toBe('cancelled')
    expect(vi.mocked(reasoning.continueWithToolResults)).not.toHaveBeenCalled()
    expect(r.needs_approval).toHaveLength(1)
  })

  /** A card-raising call, with the loop reading the helper's signal as helperLoopBuilder wires it. */
  function wiredToSignal() {
    const abort = new AbortController()
    const made = makeLoop({
      cards: { github__list_issues: {} },
      results: [toolCalls(call('c1', 'github__list_issues')), text('never')],
    })
    made.loop.config.abortSignal = abort.signal
    vi.mocked(runToolUseLoop).mockClear()
    return { abort, ...made }
  }

  it('an abort during admission, with the signal wired as helperLoopBuilder does, cancels and hands back nothing', async () => {
    const { abort, loop, reasoning } = wiredToSignal()
    const original = loop.config.loopController.beforeTool.bind(loop.config.loopController)
    loop.config.loopController.beforeTool = (...a) => {
      const gate = original(...a)
      abort.abort()
      return gate
    }
    const r = await runHelper(input({ signal: abort.signal }), loop)
    expect(r.status).toBe('cancelled')
    expect(r.needs_approval).toEqual([])
    expect(vi.mocked(reasoning.respondWithTools)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(reasoning.continueWithToolResults)).not.toHaveBeenCalled()
    expect(vi.mocked(runToolUseLoop)).toHaveBeenCalledTimes(1)
  })

  it('a signal that fires after the call was withheld, with the signal wired, stops without re-entering', async () => {
    const { abort, loop, reasoning } = wiredToSignal()
    // Fires after admission, when the loop hands the suspended call back.
    loop.config.events.on('tool:approval_needed', () => abort.abort())
    const r = await runHelper(input({ signal: abort.signal }), loop)
    expect(r.status).toBe('cancelled')
    expect(r.needs_approval).toHaveLength(1)
    expect(vi.mocked(reasoning.respondWithTools)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(reasoning.continueWithToolResults)).not.toHaveBeenCalled()
    expect(vi.mocked(runToolUseLoop)).toHaveBeenCalledTimes(1)
  })

  it('sets maxIterations from what is left before each run', async () => {
    const { loop } = makeLoop({ results: [text('x')] })
    ;(loop as { iterationsUsed: () => number }).iterationsUsed = () => 20
    await runHelper(input(), loop)
    expect(loop.config.maxIterations).toBe(5)
  })

  it('truncates 9000 chars and 9000 emoji to 8000 code points + "\\n[truncated]"; empty when no final message', async () => {
    expect(truncateAnswer('a'.repeat(9000))).toBe(`${'a'.repeat(8000)}\n[truncated]`)
    const emoji = '😀'.repeat(9000)
    const cut = truncateAnswer(emoji)
    expect([...cut].length).toBe(8000 + '\n[truncated]'.length)
    expect(cut.endsWith('\n[truncated]')).toBe(true)
    expect(truncateAnswer('😀'.repeat(8000))).toBe('😀'.repeat(8000))
    const { loop } = makeLoop({ results: [text('')] })
    expect((await runHelper(input(), loop)).answer).toBe('')
    const long = makeLoop({ results: [text('😀'.repeat(9000))] })
    const r = await runHelper(input(), long.loop)
    expect([...r.answer].length).toBe(8000 + '\n[truncated]'.length)
  })
})

describe('runHelper telemetry', () => {
  it('increments helpers_total{status} and needs_approval_total{mode,surface,reason}', async () => {
    const beforeCompleted = await metricValue('clerum_mcp_host_helpers_total', {
      status: 'completed',
    })
    const beforeCards = await metricValue('clerum_mcp_host_helper_needs_approval_total', {
      mode: 'auto',
      surface: 'teams',
      reason: 'approval_required',
    })
    const beforeSeconds = await secondsCount()
    const { loop } = makeLoop({
      cards: { github__list_issues: {} },
      results: [toolCalls(call('c1', 'github__list_issues')), text('end')],
    })
    await runHelper(input({ metrics: { mode: () => 'auto', surface: 'teams' } }), loop)
    expect(await metricValue('clerum_mcp_host_helpers_total', { status: 'completed' })).toBe(
      beforeCompleted + 1
    )
    expect(
      await metricValue('clerum_mcp_host_helper_needs_approval_total', {
        mode: 'auto',
        surface: 'teams',
        reason: 'approval_required',
      })
    ).toBe(beforeCards + 1)
    expect(await secondsCount()).toBe(beforeSeconds + 1)
  })

  it('logs ids and status, never task text or argument tokens', async () => {
    const info = vi.spyOn(logger, 'info')
    const warn = vi.spyOn(logger, 'warn')
    const secretArg = ['tok', 'XYZ', '987654'].join('_')
    const { loop } = makeLoop({
      cards: { github__list_issues: {} },
      results: [
        toolCalls(call('c1', 'github__list_issues', { q: secretArg })),
        text('answer-text'),
      ],
    })
    loop.initialMessages = [{ role: 'user', content: 'confidential task text' }]
    await runHelper(input({ helperKey: 'h1' }), loop)
    const events = info.mock.calls
      .map(c => c[0] as Record<string, unknown>)
      .filter(o => typeof o === 'object' && 'event' in o)
    expect(events.map(e => e.event)).toEqual(['helper_started', 'helper_finished'])
    expect(events[0]).toMatchObject({ task_id: 'task-77', helper_key: 'h1', label_length: 4 })
    expect(events[1]).toMatchObject({
      task_id: 'task-77',
      helper_key: 'h1',
      status: 'completed',
      needs_approval_count: 1,
      denied_count: 0,
    })
    expect(typeof events[1].duration_ms).toBe('number')
    const dump = JSON.stringify(
      [...info.mock.calls, ...warn.mock.calls].filter(
        c => typeof c[0] === 'object' && c[0] && 'event' in c[0]
      )
    )
    expect(dump).not.toContain(secretArg)
    expect(dump).not.toContain('confidential')
    expect(dump).not.toContain('answer-text')
  })

  it('logs helper_failed with the task id, helper key, label length and error class, never the message', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const { loop } = makeLoop({ results: [] })
    loopMock.override.push(() => Promise.reject(new TypeError('boom with private text')))
    await runHelper(input({ helperKey: '3-1' }), loop)
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'helper_failed',
        task_id: 'task-77',
        helper_key: '3-1',
        label_length: 4,
        error_type: 'TypeError',
      },
      expect.any(String)
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private text')
  })

  it('logs the error code of a failed helper when it is a short identifier', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const { loop } = makeLoop({ results: [] })
    const reset = Object.assign(new Error('socket hang up near secret-host'), {
      code: 'ECONNRESET',
    })
    const odd = Object.assign(new Error('x'), { code: 'not an identifier: secret-host' })
    loopMock.override.push(() => Promise.reject(reset))
    await runHelper(input({ helperKey: '1-0' }), loop)
    const second = makeLoop({ results: [] })
    loopMock.override.push(() => Promise.reject(odd))
    await runHelper(input({ helperKey: '1-1' }), second.loop)
    const failed = warn.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .filter(fields => fields.event === 'helper_failed')
    expect(failed).toEqual([
      expect.objectContaining({ helper_key: '1-0', error_type: 'Error', error_code: 'ECONNRESET' }),
      expect.not.objectContaining({ error_code: expect.anything() }),
    ])
    expect(failed[1]).toMatchObject({ helper_key: '1-1', error_type: 'Error' })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-host')
  })
})
