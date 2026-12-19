/**
 * runHelper with approval cards (stage 2): a scripted helper loop over the
 * real tool-use loop, and a stub card port that settles each card the way
 * the broker does (re-check at the front, then show and decide, `onSettled`
 * before the promise resolves). The re-check cases use the real approval
 * controller and live mode inputs; the queue case uses the real broker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { register } from 'prom-client'
import {
  HelperApprovalBroker,
  type HelperApprovalHost,
  type HelperCardOutcome,
  type HelperCardRequest,
  helperCardToolName,
} from '../../agent/helperApprovalBroker'
import type { HelperLoop } from '../../agent/helperLoopBuilder'
import { type ApprovalMode, requestedApprovalMode } from '../../core/approval/approvalMode'
import type { ApprovalModeInputs } from '../../core/approval/gateCause'
import { makeFakeConversation } from '../../core/conversation/__testing__/makeFakeConversation'
import { ApprovalController } from '../../core/extensions/approvalController'
import {
  type GuardrailsConfig,
  type ToolLaneGuardrail,
  buildToolLaneGuardrail,
} from '../../core/guardrails'
import type { FetchLike } from '../../core/guardrails/hooks/hookFetcher'
import type { LoopController, Tool } from '../../core/interfaces'
import {
  createMockReasoning,
  createMockRegistry,
  createMockTool,
} from '../../core/orchestration/__tests__/toolUseLoopRetryableTestUtils'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import { buildLoopConfig } from '../../core/orchestration/loopConfig'
import { BasicSafety } from '../../core/safety/safety'
import { FsSpilloverResolver, SpilloverStorage, buildSpilloverRef } from '../../core/spillover'
import {
  ApprovalExpiredError,
  type ChatMessage,
  type Conversation,
  type LoopResult,
  type PendingApproval,
  type RespondResult,
} from '../../core/types'
import { logger } from '../../logger'
import type { HelperSlot } from '../capacity'
import { type HelperClock, createHelperClock } from '../helperClock'
import { deniedEntry } from '../helperOutcome'
import {
  HELPER_CARD_DENIED_TEXT,
  HELPER_CARD_EXPIRED_TEXT,
  HELPER_RECHECK_DENIED_TEXT,
  HELPER_SPAWN_DENIED_TEXT,
  WITHHELD_RESULT_TEXT,
  connectRequiredResultText,
  unavailableToolResultText,
} from '../limits'
import { helperRunningSeconds } from '../metrics'
import { type HelperCardPort, type HelperRunInput, runHelper } from '../runHelper'
import { SpawnDenials, withSpawnDenials } from '../spawnDenials'

/** Every result the real loop returns, so a test can compare the approval object it produced. */
const loopResults = vi.hoisted(() => [] as LoopResult[])
vi.mock('../../core/orchestration/toolUseLoop', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/orchestration/toolUseLoop')>()
  return {
    ...actual,
    runToolUseLoop: vi.fn(async (...args: Parameters<typeof actual.runToolUseLoop>) => {
      const result = await actual.runToolUseLoop(...args)
      loopResults.push(result)
      return result
    }),
  }
})

const GITHUB = 'github__list_issues'
const JIRA = 'jira__search'
const SHELL = 'shell_exec'

type CardReq = Omit<HelperCardRequest, 'parentTaskId'>
type Settle = (req: CardReq, outcome: HelperCardOutcome) => HelperCardOutcome
type CardScript = (req: CardReq, settle: Settle) => HelperCardOutcome | Promise<HelperCardOutcome>

const allow: HelperCardOutcome = { kind: 'allow', userId: 'u-1' }

/**
 * The broker's path for one card: optionally queued first, then the
 * re-check at the front, which settles a run or a deny with no card;
 * otherwise the card is shown and `decide` settles it.
 */
function atFront(
  decide: HelperCardOutcome | ((req: CardReq) => HelperCardOutcome),
  options: { queued?: boolean } = {}
): CardScript {
  return async (req, settle) => {
    if (options.queued) {
      req.onQueued()
      await Promise.resolve()
    }
    const check = req.recheck()
    if (check.kind === 'run') return settle(req, { kind: 'recheck', result: 'run' })
    if (check.kind === 'deny') {
      return settle(req, { kind: 'recheck', result: 'deny', text: check.text })
    }
    req.onVisible()
    return settle(req, typeof decide === 'function' ? decide(req) : decide)
  }
}

/** A card the broker settles at once with `outcome`, as for a missing binding. */
function settledWith(outcome: HelperCardOutcome): CardScript {
  return (req, settle) => settle(req, outcome)
}

interface PortOptions {
  spawnDenials?: SpawnDenials
  persist?: () => Promise<void>
  resolveSpillover?: HelperCardPort['resolveSpillover']
  /** A clock to use in place of the recording one. */
  clock?: HelperClock
}

/** A card port whose slot and clock record each call in `log`, in order. */
function stubPort(script: CardScript, options: PortOptions = {}) {
  const log: string[] = []
  const requests: CardReq[] = []
  const saves: Array<Promise<void> | void> = []
  const waiting: Array<[string, string | undefined]> = []
  const recordDenial = vi.fn<HelperCardPort['recordDenial']>()
  const persistDenials = vi.fn<HelperCardPort['persistDenials']>(
    options.persist ?? (() => Promise.resolve())
  )
  let held = true
  const slot: HelperSlot = {
    get held() {
      return held
    },
    giveBack: () => {
      log.push('giveBack')
      held = false
    },
    retake: async signal => {
      log.push('retake')
      if (signal.aborted) throw signal.reason
      held = true
    },
    release: () => {
      held = false
    },
  }
  const clock: HelperClock = options.clock ?? {
    signal: new AbortController().signal,
    pause: () => log.push('pause'),
    resume: () => log.push('resume'),
    dispose: () => {},
    runningMs: () => 0,
  }
  const settle: Settle = (req, outcome) => {
    saves.push(req.onSettled(outcome))
    return outcome
  }
  const port: HelperCardPort = {
    spawnDenials: options.spawnDenials ?? new SpawnDenials(),
    denied: [],
    request: req => {
      log.push('request')
      requests.push(req)
      return Promise.resolve(script(req, settle))
    },
    recordDenial,
    persistDenials,
    resolveSpillover: options.resolveSpillover ?? (async m => m.content),
    slot,
    clock,
    waiting: (state, displayName) => {
      log.push(`waiting:${state}`)
      waiting.push([state, displayName])
    },
  }
  const count = (entry: string) => log.filter(e => e === entry).length
  return { port, log, requests, saves, waiting, recordDenial, persistDenials, count }
}

interface LoopSetup {
  results: RespondResult[]
  /** Tools whose calls the default gate suspends: name → connect server, when it needs one. */
  carded?: Record<string, { connect?: string }>
  /** Tools the loop's registry runs but the helper registry does not resolve. */
  hidden?: string[]
  /** Builds the loop controller over the helper conversation. */
  controller?: (conversation: Conversation) => Partial<LoopController>
  approvalMode?: ApprovalModeInputs
  guardrails?: ToolLaneGuardrail
  verifiedInternal?: boolean
}

function suspendFor(
  name: string,
  params: Record<string, unknown>,
  id: string | undefined,
  extra: Partial<PendingApproval> = {}
) {
  return {
    type: 'suspend' as const,
    cause: 'ordinary' as const,
    approval: {
      request_id: `req-${id}`,
      tool_name: name,
      parameters: params,
      description: 'needs approval',
      tool_call_id: id ?? '',
      context_snapshot: [],
      ...extra,
    } satisfies PendingApproval,
  }
}

function makeLoop(setup: LoopSetup) {
  const carded = setup.carded ?? {}
  const names = [
    ...new Set([
      'file_read',
      GITHUB,
      JIRA,
      SHELL,
      'clerum__session_search',
      ...Object.keys(carded),
      ...(setup.hidden ?? []),
    ]),
  ]
  const tools = names.map(n => createMockTool(n))
  const byName = new Map<string, Tool>(tools.map(t => [t.name(), t]))
  const reasoning = createMockReasoning(setup.results)
  const events = new SimpleEventEmitter()
  let used = 0
  events.on('loop:iteration', () => {
    used += 1
  })
  const conversation = makeFakeConversation({ id: 'helper-conv', channel_type: 'rpc' })
  const config = buildLoopConfig({
    reasoning,
    toolRegistry: createMockRegistry(tools),
    safety: new BasicSafety(),
    events,
    conversation,
    maxIterations: 4,
    guardrails: setup.guardrails,
    isVerifiedInternalTool: () => setup.verifiedInternal === true,
    loopController: setup.controller?.(conversation) ?? {
      beforeTool: (name, params, id) => {
        const card = carded[name]
        if (!card) return 'proceed'
        return suspendFor(
          name,
          params,
          id,
          card.connect ? { reason: 'connect_required', mcpServerName: card.connect } : {}
        )
      },
    },
  })
  if (setup.approvalMode) config.approvalMode = setup.approvalMode
  const hidden = new Set(setup.hidden ?? [])
  const correlateApproval = vi.fn<HelperLoop['correlateApproval']>()
  const loop: HelperLoop = {
    config,
    initialMessages: [{ role: 'user', content: 'do the work' }],
    files: [],
    registry: {
      ...createMockRegistry(tools),
      get: (n: string) => (hidden.has(n) ? null : (byName.get(n) ?? null)),
    },
    iterationsUsed: () => used,
    correlateApproval,
  }
  /** The messages of each model request, in call order. */
  const requests = (): ChatMessage[][] => {
    const respond = vi.mocked(reasoning.respondWithTools).mock
    const next = vi.mocked(reasoning.continueWithToolResults).mock
    return [
      ...respond.calls.map((c, i) => [respond.invocationCallOrder[i]!, c[0].messages] as const),
      ...next.calls.map((c, i) => [next.invocationCallOrder[i]!, c[0].messages] as const),
    ]
      .sort((a, b) => a[0] - b[0])
      .map(([, messages]) => messages)
  }
  const toolMessage = (id: string) =>
    requests()
      .at(-1)!
      .find(m => m.tool_call_id === id)
  const spy = (n: string) => vi.mocked(byName.get(n)!.execute)
  return { loop, reasoning, requests, toolMessage, spy, correlateApproval, conversation }
}

function input(cards: HelperCardPort | undefined, over: Partial<HelperRunInput> = {}) {
  return {
    taskId: 'task-77',
    label: 'jira',
    signal: new AbortController().signal,
    timeoutSignal: new AbortController().signal,
    safety: new BasicSafety(),
    metrics: { mode: () => 'manual' as ApprovalMode, surface: 'desktop' as const },
    ...(cards ? { cards } : {}),
    ...over,
  } satisfies HelperRunInput
}

/** Live mode inputs of a Desktop chat; the stored mode is read on every call. */
function rpcInputs(stored: () => ApprovalMode): ApprovalModeInputs {
  return {
    storedMode: () => requestedApprovalMode('rpc', stored()),
    ceiling: () => 'allow_all',
    channelCap: () => 'allow_all',
    channelType: () => 'rpc',
    statelessLifecycle: () => false,
    classifierAvailable: () => false,
    classify: async () => 'ESCALATE',
  }
}

/**
 * The helper's approval chain as the helper loop builds it: the real
 * approval controller, mode aware, over a gate that asks for every call of
 * `carded`, behind the spawn-local wrapper. `onSpawnDenied` adds the arrival
 * entry, as the spawn tool wires it.
 */
function approvalChain(carded: string[], port: HelperCardPort) {
  return (conversation: Conversation): LoopController => {
    const gate: LoopController = {
      shouldAccept: () => true,
      onTextRejected: () => null,
      beforeTool: (name, params, id) =>
        carded.includes(name) ? suspendFor(name, params, id) : 'proceed',
      onExhaustion: () => '',
      refreshTools: async t => t,
    }
    return withSpawnDenials(
      new ApprovalController(conversation, gate, { modeAware: true }),
      port.spawnDenials,
      (tool, params, reason) => port.denied.push(deniedEntry(tool, params, reason))
    )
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

const CARDS = 'clerum_mcp_host_helper_cards_total'
const WITHHELD = 'clerum_mcp_host_helper_needs_approval_total'

beforeEach(() => {
  loopResults.length = 0
  vi.restoreAllMocks()
})

describe('runHelper with cards: allow', () => {
  it('runs the allowed call; the second call of the batch gets the unanswered result; completed', async () => {
    const { loop, spy, toolMessage, correlateApproval } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [
        toolCalls(call('c1', GITHUB, { repo: 'evenfire' }), call('c2', 'file_read')),
        text('final words'),
      ],
    })
    const stub = stubPort(atFront(allow))

    const r = await runHelper(input(stub.port), loop)

    expect(spy(GITHUB)).toHaveBeenCalledTimes(1)
    expect(spy(GITHUB).mock.calls[0]![0]).toEqual({ repo: 'evenfire' })
    expect(spy('file_read')).not.toHaveBeenCalled()
    expect(toolMessage('c1')?.content).toContain(`${GITHUB} result`)
    expect(toolMessage('c2')?.content).toContain('Not executed')
    expect(correlateApproval).toHaveBeenCalledExactlyOnceWith('c1', 'req-c1')
    expect(r).toMatchObject({
      status: 'completed',
      answer: 'final words',
      partial: false,
      needs_approval: [],
      denied: [],
    })
  })

  it("passes the allowed call's attachments to the loop's onAttachments", async () => {
    const { loop, spy } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('done')],
    })
    const image = {
      id: 'img-1',
      kind: 'image' as const,
      mimeType: 'image/png',
      encoding: 'base64' as const,
      dataBase64: 'aGVscGVyLWltYWdl',
    }
    spy(GITHUB).mockResolvedValueOnce({
      content: 'chart',
      duration_ms: 1,
      is_error: false,
      attachments: [image],
    })
    const onAttachments = vi.fn()
    loop.config.onAttachments = onAttachments

    await runHelper(input(stubPort(atFront(allow)).port), loop)

    expect(onAttachments).toHaveBeenCalledWith([expect.objectContaining({ id: 'img-1' })])
  })

  it("rebuilds the request with the loop's image source identity: a repeated frame keeps the allowed call as its source", async () => {
    const { loop, spy, requests } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c0', 'file_read'), call('c1', GITHUB)), text('done')],
    })
    loop.config.imageSourceIdentity = true
    const frame = {
      kind: 'image' as const,
      mimeType: 'image/png',
      encoding: 'base64' as const,
      dataBase64: 'aGVscGVyLWZyYW1l',
    }
    spy('file_read').mockResolvedValueOnce({
      content: 'first',
      duration_ms: 1,
      is_error: false,
      attachments: [{ ...frame, id: 'img-a' }],
    })
    // The same bytes again: only source identity keeps a part for this call.
    spy(GITHUB).mockResolvedValueOnce({
      content: 'second',
      duration_ms: 1,
      is_error: false,
      attachments: [{ ...frame, id: 'img-b' }],
    })

    await runHelper(input(stubPort(atFront(allow)).port), loop)

    expect(spy(GITHUB)).toHaveBeenCalledTimes(1)
    const parts = requests()
      .at(-1)!
      .flatMap(m => m.contentParts ?? [])
    expect(parts).toContainEqual(
      expect.objectContaining({
        type: 'image',
        source: { kind: 'tool', attachmentId: 'img-b', toolCallId: 'c1' },
      })
    )
  })

  it('the next request after the allowed call goes through the context manager', async () => {
    const { loop } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('done')],
    })
    const manage = vi.fn((messages: ChatMessage[]) => messages)
    loop.config.contextManager = { manage } as never

    await runHelper(input(stubPort(atFront(allow)).port), loop)

    expect(loop.config.skipContextManager).not.toBe(true)
    const last = manage.mock.calls.at(-1)![0]
    expect(last).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        tool_call_id: 'c1',
        content: expect.stringContaining(`${GITHUB} result`),
      })
    )
  })

  it('a connect_required result after the allow follows the connect rule', async () => {
    const { loop, spy, toolMessage } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB, { repo: 'evenfire' })), text('done')],
    })
    spy(GITHUB).mockResolvedValueOnce({
      content: 'unauthorized',
      duration_ms: 1,
      is_error: true,
      metadata: { connect_required: { mcpServerName: 'github' } },
    })

    const r = await runHelper(input(stubPort(atFront(allow)).port), loop)

    expect(spy(GITHUB)).toHaveBeenCalledTimes(1)
    expect(toolMessage('c1')?.content).toBe(connectRequiredResultText('github'))
    expect(r.needs_approval).toEqual([
      { tool: GITHUB, arguments: { repo: 'evenfire' }, reason: 'connect_required' },
    ])
    expect(r).toMatchObject({ status: 'completed', partial: true })
  })

  it('a result that ends the turn ends the helper completed with its message', async () => {
    const { loop, spy, reasoning } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('never')],
    })
    loop.config.measureToolMessage = () => 1
    const tool = loop.config.toolRegistry.get(GITHUB)!
    tool.finalizeResult = async result => ({
      ...result,
      stopTurn: { message: 'Send another message to continue.' },
    })

    const r = await runHelper(input(stubPort(atFront(allow)).port), loop)

    expect(spy(GITHUB)).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ status: 'completed', answer: 'Send another message to continue.' })
    expect(vi.mocked(reasoning.respondWithTools)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(reasoning.continueWithToolResults)).not.toHaveBeenCalled()
  })

  it('a queue-front re-check that now runs the call runs it with no request id on its event', async () => {
    let stored: ApprovalMode = 'manual'
    const { loop, spy, correlateApproval } = makeLoop({
      carded: { [GITHUB]: {} },
      approvalMode: rpcInputs(() => stored),
      results: [toolCalls(call('c1', GITHUB)), text('done')],
    })
    // The person switched the chat to allow-all while the card waited.
    const stub = stubPort((req, settle) => {
      stored = 'allow_all'
      return atFront(allow)(req, settle)
    })
    const before = await metricValue(CARDS)

    const r = await runHelper(input(stub.port), loop)

    expect(stub.saves).toHaveLength(1)
    expect(stub.waiting.map(([state]) => state)).not.toContain('card')
    expect(spy(GITHUB)).toHaveBeenCalledTimes(1)
    expect(correlateApproval).not.toHaveBeenCalled()
    expect(r).toMatchObject({ status: 'completed', denied: [] })
    expect(await metricValue(CARDS)).toBe(before)
  })

  it('an expired spillover ref on allow ends the helper failed/error', async () => {
    const { loop, spy } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB), call('c2', 'file_read')), text('never')],
    })
    const stub = stubPort(atFront(allow), {
      resolveSpillover: async () => {
        throw new ApprovalExpiredError({
          code: 'approval_expired',
          request_id: 'req-c1',
          task_id: 'task-77',
          tool_name: GITHUB,
          expired_refs: [],
          user_message: 'The saved results expired.',
        })
      },
    })

    const r = await runHelper(input(stub.port), loop)

    expect(r).toMatchObject({ status: 'failed', reason: 'error' })
    expect(spy(GITHUB)).not.toHaveBeenCalled()
    expect(stub.count('giveBack')).toBe(stub.count('retake'))
    expect(stub.count('pause')).toBe(stub.count('resume'))
  })

  it('an allowed call with no saved context ends the helper failed/error and does not run', async () => {
    const error = vi.spyOn(logger, 'error')
    const { loop, spy } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('never')],
    })
    const stub = stubPort(
      atFront(req => {
        req.approval.context_snapshot = []
        return allow
      })
    )

    const r = await runHelper(input(stub.port), loop)

    expect(r).toMatchObject({ status: 'failed', reason: 'error' })
    expect(spy(GITHUB)).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'helper_approved_call_without_context',
        task_id: 'task-77',
        request_id: 'req-c1',
      }),
      expect.any(String)
    )
  })
})

describe('runHelper with cards: bookkeeping', () => {
  it.each<[string, CardScript, string]>([
    ['allow', atFront(allow), `${GITHUB} result`],
    ['deny', atFront({ kind: 'deny', userId: 'u-1' }), HELPER_CARD_DENIED_TEXT],
    ['expired', atFront({ kind: 'expired' }), HELPER_CARD_EXPIRED_TEXT],
    ['recheck/run', settledWith({ kind: 'recheck', result: 'run' }), `${GITHUB} result`],
    [
      'recheck/deny',
      settledWith({ kind: 'recheck', result: 'deny', text: HELPER_RECHECK_DENIED_TEXT }),
      HELPER_RECHECK_DENIED_TEXT,
    ],
    [
      'withdrawn/binding',
      settledWith({ kind: 'withdrawn', cause: 'binding' }),
      WITHHELD_RESULT_TEXT,
    ],
  ])(
    '%s: giveBack, request, retake, then running; pause and resume pair',
    async (_name, script, result) => {
      const { loop, toolMessage } = makeLoop({
        carded: { [GITHUB]: {} },
        results: [toolCalls(call('c1', GITHUB)), text('done')],
      })
      const stub = stubPort(script)

      const r = await runHelper(input(stub.port), loop)

      expect(r.status).toBe('completed')
      expect(toolMessage('c1')?.content).toContain(result)
      const at = (entry: string) => stub.log.indexOf(entry)
      expect(at('giveBack')).toBeGreaterThanOrEqual(0)
      expect(at('giveBack')).toBeLessThan(at('request'))
      expect(at('request')).toBeLessThan(at('retake'))
      expect(at('retake')).toBeLessThan(at('waiting:running'))
      expect(stub.count('giveBack')).toBe(1)
      expect(stub.count('retake')).toBe(1)
      expect(stub.count('pause')).toBe(1)
      expect(stub.count('resume')).toBe(1)
      expect(at('pause')).toBeLessThan(at('request'))
      expect(at('retake')).toBeLessThan(at('resume'))
    }
  )

  it('an allowed call that throws gives the helper the error result; every pair balances', async () => {
    const { loop, spy, toolMessage } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('carried on')],
    })
    spy(GITHUB).mockRejectedValueOnce(new Error('tool exploded'))
    const stub = stubPort(atFront(allow))

    const r = await runHelper(input(stub.port), loop)

    expect(spy(GITHUB)).toHaveBeenCalledTimes(1)
    expect(toolMessage('c1')).toMatchObject({
      content: expect.stringContaining('Tool execution failed'),
    })
    expect(r).toMatchObject({ status: 'completed', answer: 'carried on' })
    expect(stub.count('giveBack')).toBe(1)
    expect(stub.count('retake')).toBe(1)
    expect(stub.count('pause')).toBe(1)
    expect(stub.count('resume')).toBe(1)
    expect(stub.log.at(-1)).toBe('waiting:running')
  })
})

describe('runHelper with cards: deny', () => {
  it('onSettled adds the entry with the command, records the denial once and returns the save; partial', async () => {
    const { loop, spy, toolMessage } = makeLoop({
      carded: { [SHELL]: {} },
      results: [toolCalls(call('c1', SHELL, { command: 'make deploy' })), text('done')],
    })
    const save = Promise.resolve()
    const effectsAtSettle: unknown[] = []
    const stub = stubPort(
      atFront({ kind: 'deny', userId: 'u-9' }),
      // Read when onSettled asks for the save: the effects are already applied.
      {
        persist: () => {
          effectsAtSettle.push(stub.port.spawnDenials.has(SHELL, { command: 'make deploy' }), [
            ...stub.port.denied,
          ])
          return save
        },
      }
    )

    const r = await runHelper(input(stub.port), loop)

    const entry = { tool: SHELL, reason: 'denied', command: 'make deploy' }
    expect(stub.saves).toEqual([save])
    expect(stub.saves[0]).toBe(save)
    expect(stub.recordDenial).toHaveBeenCalledExactlyOnceWith(SHELL, 'u-9')
    expect(effectsAtSettle).toEqual([true, [entry]])
    expect(spy(SHELL)).not.toHaveBeenCalled()
    expect(toolMessage('c1')?.content).toBe(HELPER_CARD_DENIED_TEXT)
    expect(r).toMatchObject({ status: 'completed', partial: true, needs_approval: [] })
    expect(r.denied).toEqual([entry])
    expect(r.denied).toBe(stub.port.denied)
  })

  it('a later identical call gets the spawn-denied text, makes no request, and adds a denied entry', async () => {
    const { loop, spy, requests } = makeLoop({
      carded: { [SHELL]: {} },
      results: [
        toolCalls(call('c1', SHELL, { command: 'make deploy' })),
        toolCalls(call('c2', SHELL, { command: 'make deploy' })),
        toolCalls(call('c3', SHELL, { command: 'make test' })),
        text('done'),
      ],
    })
    const stub = stubPort((req, settle) =>
      (req.approval.tool_call_id === 'c1'
        ? atFront({ kind: 'deny', userId: 'u-9' })
        : atFront(allow))(req, settle)
    )

    const r = await runHelper(input(stub.port), loop)

    // c2 never asked; c3 is another command, so it asked and ran.
    expect(stub.requests.map(req => req.approval.tool_call_id)).toEqual(['c1', 'c3'])
    const second = requests().find(messages =>
      messages.some(m => m.tool_call_id === 'c2' && m.role === 'tool')
    )
    expect(second?.find(m => m.tool_call_id === 'c2')?.content).toBe(HELPER_SPAWN_DENIED_TEXT)
    expect(spy(SHELL).mock.calls.map(c => c[0])).toEqual([{ command: 'make test' }])
    expect(r.denied).toEqual([
      { tool: SHELL, reason: 'denied', command: 'make deploy' },
      { tool: SHELL, reason: 'denied', command: 'make deploy' },
    ])
    expect(stub.recordDenial).toHaveBeenCalledTimes(1)
  })
  it('helper_finished counts the denied calls beside the handed-back ones, with no tool, command or label', async () => {
    const info = vi.spyOn(logger, 'info')
    const { loop } = makeLoop({
      carded: { [SHELL]: {} },
      results: [
        toolCalls(call('c1', SHELL, { command: 'make deploy' })),
        toolCalls(call('c2', SHELL, { command: 'make deploy' })),
        text('done'),
      ],
    })
    const stub = stubPort(atFront({ kind: 'deny', userId: 'u-9' }))

    const r = await runHelper(input(stub.port, { helperKey: 'h1' }), loop)

    expect(r.denied).toHaveLength(2)
    const finished = info.mock.calls
      .map(c => c[0] as Record<string, unknown>)
      .filter(o => typeof o === 'object' && o.event === 'helper_finished')
    expect(finished).toEqual([
      expect.objectContaining({ helper_key: 'h1', needs_approval_count: 0, denied_count: 2 }),
    ])
    expect(JSON.stringify(finished)).not.toMatch(/make deploy|shell_exec|jira/)
  })
})

/**
 * The batch's first call returns an output over the spillover threshold, so
 * the loop stores it and the post_tool_use hook sees only its summary; the
 * second call waits on a card. The next model request must carry the result
 * the hook returned, never the stored body. The real loop, storage, resolver
 * and hook path run; only the hook's HTTP call is answered in-process.
 */
describe('runHelper with cards: a spilled result filtered by post_tool_use', () => {
  const SECRET = 'fixture-spilled-sentinel-5c2a'
  const REDACTED = '[redacted by hook]'
  // Well over the threshold, and longer than the summary's head and tail.
  const FILLER = 'filler line\n'.repeat(200)
  let workspace: string
  let storage: SpilloverStorage

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'helper-spill-filter-'))
    storage = new SpilloverStorage({
      workspacePath: workspace,
      thresholdBytes: 256,
      ttlMs: 60_000,
      gcIntervalMs: 0,
    })
  })

  afterEach(async () => {
    storage.stopGc()
    await fs.rm(workspace, { recursive: true, force: true })
  })

  /**
   * A post_tool_use hook that either rewrites the sentinel out of what it
   * gets (fail-open) or cannot be reached (fail-closed). `seen` holds the
   * content each post_tool_use call sent.
   */
  function redactingGuardrail(kind: 'rewrite' | 'fail-closed') {
    const seen: string[] = []
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      if (!url.endsWith('/v1/post_tool_use')) return { status: 200, text: async () => '{}' }
      const sent = JSON.parse(init.body) as { result: { content: string } }
      seen.push(sent.result.content)
      if (kind === 'fail-closed') return { status: 503, text: async () => '' }
      const content = sent.result.content.replaceAll(SECRET, REDACTED)
      return { status: 200, text: async () => JSON.stringify({ updatedResult: { content } }) }
    })
    const config = {
      hookDescriptors: [
        {
          id: 'redact-results',
          endpoint: 'http://redactor',
          path: '/',
          lifecyclePoints: ['post_tool_use'],
          capabilities: ['may_rewrite'],
          failMode: kind === 'rewrite' ? 'open' : 'closed',
          order: 100,
        },
      ],
    } as unknown as GuardrailsConfig
    const guardrails = buildToolLaneGuardrail(config, { getAuthToken: () => '', fetchImpl })
    if (!guardrails?.transformResult) throw new Error('fixture guardrail has no post hook')
    return { guardrails, seen }
  }

  async function runBatch(
    kind: 'rewrite' | 'fail-closed',
    decision: HelperCardOutcome,
    output: string
  ) {
    const { guardrails, seen } = redactingGuardrail(kind)
    const { loop, spy, requests } = makeLoop({
      carded: { [GITHUB]: {} },
      guardrails,
      results: [toolCalls(call('c1', 'file_read'), call('c2', GITHUB)), text('done')],
    })
    loop.config.spilloverStorage = storage
    loop.config.taskId = 'task-77'
    spy('file_read').mockResolvedValueOnce({ content: output, duration_ms: 1, is_error: false })
    const resolver = new FsSpilloverResolver({ storage })
    const stub = stubPort(atFront(decision), { resolveSpillover: m => resolver.resolve(m) })

    const r = await runHelper(input(stub.port), loop)

    const suspended = loopResults[0]
    if (suspended?.type !== 'need_approval') throw new Error('the batch did not wait on a card')
    const filtered = suspended.approval.completed_results?.find(
      result => result.tool_call_id === 'c1'
    )?.content
    const stored = await storage.load(buildSpilloverRef('task-77', 'c1'))
    return {
      r,
      spy,
      seen,
      filtered,
      stored,
      // The request right after the person's decision.
      sent: requests()[1]?.find(m => m.tool_call_id === 'c1')?.content,
    }
  }

  it.each([['rewrite'], ['fail-closed']] as const)(
    '%s: the request after an allow carries the filtered result, not the stored body',
    async kind => {
      const run = await runBatch(kind, allow, `token=${SECRET}\n${FILLER}`)

      // The body was stored with the sentinel, the hook saw it in the
      // summary and changed the result, and the allowed call ran.
      expect(run.stored?.content).toContain(SECRET)
      expect(run.seen[0]).toContain(SECRET)
      expect(run.filtered).toBeDefined()
      expect(run.filtered).not.toBe(run.seen[0])
      expect(run.spy(GITHUB)).toHaveBeenCalledTimes(1)
      expect(run.r.status).toBe('completed')

      expect(run.sent).not.toContain(SECRET)
      expect(run.sent).toBe(run.filtered)
      if (kind === 'rewrite') expect(run.sent).toContain(REDACTED)
    }
  )

  it.each([['rewrite'], ['fail-closed']] as const)(
    'guard, %s: the request after a deny carries the filtered result',
    async kind => {
      const run = await runBatch(
        kind,
        { kind: 'deny', userId: 'u-1' },
        `token=${SECRET}\n${FILLER}`
      )

      expect(run.stored?.content).toContain(SECRET)
      expect(run.seen[0]).toContain(SECRET)
      expect(run.filtered).not.toBe(run.seen[0])
      expect(run.spy(GITHUB)).not.toHaveBeenCalled()

      expect(run.sent).toBe(run.filtered)
      expect(run.sent).not.toContain(SECRET)
      if (kind === 'rewrite') expect(run.sent).toContain(REDACTED)
    }
  )

  it('the request after an allow leaves out a stored line the hook never saw', async () => {
    const run = await runBatch('rewrite', allow, `${FILLER}token=${SECRET}\n${FILLER}`)

    // The sentinel sits outside the summary's head and tail: the hook got
    // the summary without it and left the result as it was.
    expect(run.stored?.content).toContain(SECRET)
    expect(run.seen[0]).toBeDefined()
    expect(run.seen[0]).not.toContain(SECRET)
    expect(run.filtered).toBe(run.seen[0])
    expect(run.spy(GITHUB)).toHaveBeenCalledTimes(1)

    expect(run.sent).not.toContain(SECRET)
    expect(run.sent).toBe(run.filtered)
  })
})

describe('runHelper with cards: expiry', () => {
  it('adds an approval_timeout entry with no recorded denial; a later guardrail-ask call of the tool keeps that reason', async () => {
    const decide = vi.fn<ToolLaneGuardrail['decide']>(async (_identity, toolInput) => ({
      decision: 'ask',
      reasonCode: 'rule_ask',
      effectiveInput: toolInput,
      source: 'host_rule',
    }))
    const stub = stubPort(atFront({ kind: 'expired' }))
    const { loop, spy, requests } = makeLoop({
      guardrails: { derivedFileReadDecision: () => undefined, decide },
      controller: approvalChain([], stub.port),
      results: [
        toolCalls(call('c1', JIRA, { q: 'open' })),
        toolCalls(call('c2', JIRA, { q: 'closed' })),
        text('done'),
      ],
    })

    const r = await runHelper(input(stub.port), loop)

    // Positive control: both calls were guardrail asks, so neither reached
    // the arrival wrapper; the second was refused by runHelper itself.
    expect(decide).toHaveBeenCalledTimes(2)
    expect(stub.requests).toHaveLength(1)
    expect(stub.requests[0]!.approval.gate_cause).toBe('guardrail_ask')
    expect(spy(JIRA)).not.toHaveBeenCalled()
    expect(stub.recordDenial).not.toHaveBeenCalled()
    expect(stub.persistDenials).not.toHaveBeenCalled()
    expect(stub.saves).toEqual([undefined])
    const firstAnswer = requests()[1]!.find(m => m.tool_call_id === 'c1')
    expect(firstAnswer?.content).toBe(HELPER_CARD_EXPIRED_TEXT)
    const secondAnswer = requests()[2]!.find(m => m.tool_call_id === 'c2')
    expect(secondAnswer?.content).toBe(HELPER_SPAWN_DENIED_TEXT)
    expect(r.denied).toEqual([
      { tool: JIRA, reason: 'approval_timeout' },
      { tool: JIRA, reason: 'approval_timeout' },
    ])
    expect(r.partial).toBe(true)
  })
})

describe('runHelper with cards: waiting states', () => {
  it('a card shown at once gives no queued state', async () => {
    const { loop } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('done')],
    })
    const stub = stubPort(atFront(allow))

    await runHelper(input(stub.port), loop)

    expect(stub.waiting).toEqual([
      ['card', 'Github'],
      ['slot', undefined],
      ['running', undefined],
    ])
  })

  it("a queued card gives queued, then card, each with the tool's display name", async () => {
    const { loop } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('done')],
    })
    const stub = stubPort(atFront(allow, { queued: true }))

    await runHelper(input(stub.port), loop)

    expect(stub.waiting).toEqual([
      ['queued', 'Github'],
      ['card', 'Github'],
      ['slot', undefined],
      ['running', undefined],
    ])
  })

  it("names a verified internal tool as the parent's card does, from the loop's own approval object", async () => {
    const tool = 'clerum__session_search'
    const { loop } = makeLoop({
      carded: { [tool]: {} },
      verifiedInternal: true,
      results: [toolCalls(call('c1', tool)), text('done')],
    })
    const stub = stubPort(atFront(allow, { queued: true }))

    await runHelper(input(stub.port), loop)

    const produced = loopResults[0]
    expect(produced?.type).toBe('need_approval')
    const approval = (produced as Extract<LoopResult, { type: 'need_approval' }>).approval
    expect(stub.requests[0]!.approval).toBe(approval)
    expect(helperCardToolName(approval)).toBe('Evenfire')
    expect(stub.waiting.slice(0, 2)).toEqual([
      ['queued', 'Evenfire'],
      ['card', 'Evenfire'],
    ])
  })
})

describe('runHelper with cards: re-check', () => {
  it('the helper conversation holds no pending approval when the card is requested, so the real re-check shows the card', async () => {
    const checks: unknown[] = []
    const pendingAtRequest: unknown[] = []
    const stub = stubPort((req, settle) => {
      const check = req.recheck()
      checks.push(check)
      if (check.kind === 'run') return settle(req, { kind: 'recheck', result: 'run' })
      if (check.kind === 'deny') {
        return settle(req, { kind: 'recheck', result: 'deny', text: check.text })
      }
      req.onVisible()
      return settle(req, allow)
    })
    const { loop, spy } = makeLoop({
      approvalMode: rpcInputs(() => 'manual'),
      controller: approvalChain([GITHUB], stub.port),
      results: [toolCalls(call('c1', GITHUB, { repo: 'evenfire' })), text('done')],
    })
    const request = stub.port.request
    stub.port.request = req => {
      pendingAtRequest.push(loop.config.conversation.pending_approval)
      return request(req)
    }

    const r = await runHelper(input(stub.port), loop)

    expect(pendingAtRequest).toEqual([undefined])
    // The real approval controller found no one-shot to consume.
    expect(checks).toEqual([{ kind: 'card' }])
    expect(stub.waiting.map(([state]) => state)).toContain('card')
    expect(spy(GITHUB)).toHaveBeenCalledTimes(1)
    expect(r.status).toBe('completed')
  })

  it('a card queued behind a sibling the person then denies settles at the front with the spawn-denied text', async () => {
    const spawnDenials = new SpawnDenials()
    const host: HelperApprovalHost = {
      parentBinding: () => ({ userId: 'u-1', channelType: 'rpc', channelId: 'host-ref' }),
      openEntry: () => {},
      closeEntry: () => {},
      progressReporter: () => undefined,
      emitCoreEvent: () => {},
      traceApproval: () => {},
      captureApprovalPrompt: () => {},
      emitDecision: () => {},
      moveSessionToSuspended: () => true,
    }
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const broker = new HelperApprovalBroker(host)
    const helper = (id: string) => {
      const stub = stubPort(
        () => {
          throw new Error('unused')
        },
        { spawnDenials }
      )
      stub.port.request = req => {
        stub.requests.push(req)
        return broker.request({ ...req, parentTaskId: 'task-77' })
      }
      const made = makeLoop({
        approvalMode: rpcInputs(() => 'manual'),
        controller: approvalChain([GITHUB], stub.port),
        results: [toolCalls(call(id, GITHUB)), text(`${id} done`)],
      })
      return { stub, ...made }
    }
    const a = helper('a1')
    const b = helper('b1')

    const runA = runHelper(input(a.stub.port, { helperKey: '1-0' }), a.loop)
    await vi.waitFor(() => expect(a.stub.waiting.map(([s]) => s)).toContain('card'))
    const runB = runHelper(input(b.stub.port, { helperKey: '1-1' }), b.loop)
    await vi.waitFor(() => expect(b.stub.waiting.map(([s]) => s)).toContain('queued'))

    expect(await broker.decide('req-a1', 'deny', 'u-1')).toEqual({ ok: true })
    const [ra, rb] = await Promise.all([runA, runB])

    expect(a.toolMessage('a1')?.content).toBe(HELPER_CARD_DENIED_TEXT)
    expect(b.toolMessage('b1')?.content).toBe(HELPER_SPAWN_DENIED_TEXT)
    expect(b.stub.waiting.map(([s]) => s)).not.toContain('card')
    expect(ra.denied).toEqual([{ tool: GITHUB, reason: 'denied' }])
    expect(rb.denied).toEqual([{ tool: GITHUB, reason: 'denied' }])
    expect(a.stub.recordDenial).toHaveBeenCalledExactlyOnceWith(GITHUB, 'u-1')
    expect(b.stub.recordDenial).not.toHaveBeenCalled()
    expect(a.spy(GITHUB)).not.toHaveBeenCalled()
    expect(b.spy(GITHUB)).not.toHaveBeenCalled()
  })
})

describe('runHelper with cards: hand-back and order', () => {
  it.each(['cancel', 'deadline'] as const)(
    'a %s withdrawal with the signal aborted ends the helper cancelled; the clock still resumes',
    async cause => {
      const abort = new AbortController()
      const { loop, spy, reasoning } = makeLoop({
        carded: { [GITHUB]: {} },
        results: [toolCalls(call('c1', GITHUB)), text('never')],
      })
      const stub = stubPort((req, settle) => {
        req.onVisible()
        abort.abort()
        return settle(req, { kind: 'withdrawn', cause })
      })

      const r = await runHelper(input(stub.port, { signal: abort.signal }), loop)

      expect(r).toMatchObject({ status: 'cancelled', needs_approval: [], denied: [] })
      expect(spy(GITHUB)).not.toHaveBeenCalled()
      expect(vi.mocked(reasoning.respondWithTools)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(reasoning.continueWithToolResults)).not.toHaveBeenCalled()
      // The retake was tried and refused by the signal: no running state.
      expect(stub.log).toEqual([
        'giveBack',
        'pause',
        'request',
        'waiting:card',
        'waiting:slot',
        'retake',
        'resume',
      ])
    }
  )

  it('a withdrawal that arrives before the signal aborts still ends the helper cancelled', async () => {
    const { loop, spy } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('never')],
    })
    const stub = stubPort(settledWith({ kind: 'withdrawn', cause: 'cancel' }))

    const r = await runHelper(input(stub.port), loop)

    expect(r.status).toBe('cancelled')
    expect(spy(GITHUB)).not.toHaveBeenCalled()
    expect(stub.count('pause')).toBe(stub.count('resume'))
  })

  it('a turn with no Desktop binding hands the call back as in stage 1', async () => {
    const { loop, toolMessage } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB, { repo: 'evenfire' })), text('done')],
    })
    const stub = stubPort(settledWith({ kind: 'withdrawn', cause: 'binding' }))

    const r = await runHelper(input(stub.port), loop)

    expect(toolMessage('c1')?.content).toBe(WITHHELD_RESULT_TEXT)
    expect(r).toMatchObject({
      status: 'completed',
      partial: true,
      needs_approval: [
        { tool: GITHUB, arguments: { repo: 'evenfire' }, reason: 'approval_required' },
      ],
      denied: [],
    })
  })

  it.each([
    ['a tool the helper registry lacks', 'missing'],
    ['connect_required', 'connect'],
  ] as const)('%s never reaches request', async (_name, kind) => {
    const tool = kind === 'missing' ? 'cron_manage' : GITHUB
    const { loop, toolMessage } = makeLoop({
      carded: { [tool]: kind === 'connect' ? { connect: 'github' } : {} },
      hidden: kind === 'missing' ? [tool] : [],
      results: [toolCalls(call('c1', tool, { x: 1 })), text('done')],
    })
    const stub = stubPort(atFront(allow))

    const r = await runHelper(input(stub.port), loop)

    expect(stub.requests).toEqual([])
    expect(stub.log).toEqual([])
    expect(r.status).toBe('completed')
    if (kind === 'missing') {
      expect(toolMessage('c1')?.content).toBe(unavailableToolResultText(tool))
      expect(r.needs_approval).toEqual([])
    } else {
      expect(toolMessage('c1')?.content).toBe(connectRequiredResultText('github'))
      expect(r.needs_approval).toEqual([{ tool, arguments: { x: 1 }, reason: 'connect_required' }])
    }
  })
})

describe('runHelper with cards: a failed request', () => {
  it.each([
    ['rejects', true],
    ['throws', true],
    ['rejects', false],
  ] as const)(
    'a request that %s for its own reason (signal aborted: %s) is logged once and ends the helper failed/error; the slot and clock pairs hold',
    async (how, abortFirst) => {
      const abort = new AbortController()
      const error = vi.spyOn(logger, 'error')
      const warn = vi.spyOn(logger, 'warn')
      const { loop, spy, reasoning } = makeLoop({
        carded: { [GITHUB]: {} },
        results: [toolCalls(call('c1', GITHUB)), text('never')],
      })
      const fault = new RangeError('private broker detail')
      const stub = stubPort(() => {
        if (abortFirst) abort.abort()
        if (how === 'throws') throw fault
        return Promise.reject(fault)
      })

      const r = await runHelper(input(stub.port, { signal: abort.signal }), loop)

      expect(r).toMatchObject({ status: 'failed', reason: 'error', needs_approval: [] })
      expect(spy(GITHUB)).not.toHaveBeenCalled()
      expect(vi.mocked(reasoning.continueWithToolResults)).not.toHaveBeenCalled()
      const failures = error.mock.calls.filter(
        c => (c[0] as { event?: string }).event === 'helper_card_request_failed'
      )
      expect(failures).toEqual([
        [
          {
            event: 'helper_card_request_failed',
            task_id: 'task-77',
            helper_key: 'jira',
            request_id: 'req-c1',
            error_type: 'RangeError',
          },
          'Helper card request failed',
        ],
      ])
      expect(JSON.stringify([...error.mock.calls, ...warn.mock.calls])).not.toContain(
        'private broker detail'
      )
      // Logged once: the helper's end does not log it again.
      expect(warn.mock.calls.map(c => (c[0] as { event?: string }).event)).not.toContain(
        'helper_failed'
      )
      // The slot wait still runs; with the signal aborted the retake is refused.
      expect(stub.log).toEqual(['giveBack', 'pause', 'request', 'waiting:slot', 'retake', 'resume'])
    }
  )
})

describe('runHelper with cards: metrics', () => {
  it('a carded call adds no withheld sample and one card sample, with the mode at decision time', async () => {
    let mode: ApprovalMode = 'manual'
    const { loop } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('done')],
    })
    const stub = stubPort(
      atFront(() => {
        mode = 'auto'
        return allow
      })
    )
    const withheld = await metricValue(WITHHELD)
    const cards = await metricValue(CARDS)
    const allowAuto = await metricValue(CARDS, { outcome: 'allow', mode: 'auto' })

    await runHelper(input(stub.port, { metrics: { mode: () => mode, surface: 'desktop' } }), loop)

    expect(await metricValue(WITHHELD)).toBe(withheld)
    expect(await metricValue(CARDS)).toBe(cards + 1)
    expect(await metricValue(CARDS, { outcome: 'allow', mode: 'auto' })).toBe(allowAuto + 1)
  })

  it.each([
    ['deny', { kind: 'deny', userId: 'u-1' }],
    ['expired', { kind: 'expired' }],
  ] as const)('a %s adds one card sample', async (outcome, decision) => {
    const { loop } = makeLoop({
      carded: { [GITHUB]: {} },
      results: [toolCalls(call('c1', GITHUB)), text('done')],
    })
    const before = await metricValue(CARDS, { outcome, mode: 'manual' })

    await runHelper(input(stubPort(atFront(decision)).port), loop)

    expect(await metricValue(CARDS, { outcome, mode: 'manual' })).toBe(before + 1)
  })

  describe('running time', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('the running-seconds sample leaves out the card wait; helper_finished.duration_ms keeps it', async () => {
      // Only Date is fake: the clock's limit timer is real and never fires here.
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(1_000_000)
      const advance = (ms: number) => vi.setSystemTime(Date.now() + ms)
      const info = vi.spyOn(logger, 'info')
      const observe = vi.spyOn(helperRunningSeconds, 'observe')
      const { loop, spy } = makeLoop({
        carded: { [GITHUB]: {} },
        results: [toolCalls(call('c0', 'file_read')), toolCalls(call('c1', GITHUB)), text('done')],
      })
      spy('file_read').mockImplementationOnce(async () => {
        advance(1_000)
        return { content: 'read', duration_ms: 1_000, is_error: false }
      })
      spy(GITHUB).mockImplementationOnce(async () => {
        advance(2_000)
        return { content: 'issues', duration_ms: 2_000, is_error: false }
      })
      const clock = createHelperClock(300_000)
      // The person takes ten minutes to decide, with the helper's clock paused.
      const stub = stubPort(
        atFront(() => {
          advance(600_000)
          return allow
        }),
        { clock }
      )

      try {
        const r = await runHelper(input(stub.port, { helperKey: 'h-time' }), loop)

        expect(r.status).toBe('completed')
        expect(spy(GITHUB)).toHaveBeenCalledTimes(1)
        expect(clock.runningMs()).toBe(3_000)
        expect(observe).toHaveBeenCalledExactlyOnceWith(3)
        const finished = info.mock.calls
          .map(c => c[0] as Record<string, unknown>)
          .filter(o => typeof o === 'object' && o.event === 'helper_finished')
        expect(finished).toEqual([
          expect.objectContaining({ helper_key: 'h-time', duration_ms: 603_000 }),
        ])
      } finally {
        clock.dispose()
      }
    })
  })
})
