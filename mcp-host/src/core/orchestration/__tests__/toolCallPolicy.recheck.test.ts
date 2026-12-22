/**
 * The queue-front re-check of a helper card, and a loop controller's refusal
 * at admission. Every re-checked approval comes from a real admitToolCall
 * suspension: the real admitToolCall and decideApproval over a fake
 * LoopConfig with real ApprovalModeInputs objects, as in
 * toolCallPolicy.fixedChannel.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../../../logger'
import { type ApprovalMode, requestedApprovalMode } from '../../approval/approvalMode'
import type { ApprovalModeInputs, GateCause } from '../../approval/gateCause'
import { approvalLogId } from '../../approval/grantMemory'
import type { ShellVerdict } from '../../approval/shellClassifier'
import { pendingApprovalWireFields } from '../../conversation/pendingApprovalView'
import type { Decision, ToolLaneGuardrail } from '../../guardrails'
import type { AgentEventEmitter, Safety, Tool, ToolRegistry } from '../../interfaces'
import type { Conversation, PendingApproval, ToolCall, ToolOutput } from '../../types'
import type { LoopConfig } from '../loopConfig'
import { type ToolCallAdmission, admitToolCall, recheckQueuedApproval } from '../toolCallPolicy'

const CONNECTOR = 'jira__search'
const REFUSAL = 'Refused by the loop controller fixture.'

class StubTool implements Tool {
  readonly execute = vi.fn(
    async (): Promise<ToolOutput> => ({ content: 'ok', duration_ms: 1, is_error: false })
  )
  constructor(private readonly toolName: string) {}
  name(): string {
    return this.toolName
  }
  description(): string {
    return `${this.toolName} stub`
  }
  parametersSchema(): Record<string, unknown> {
    return { type: 'object', properties: {} }
  }
  requiresSanitization(): boolean {
    return false
  }
  requiresApproval(): boolean {
    return true
  }
}

function registry(tools: Tool[]): ToolRegistry {
  const byName = new Map(tools.map(tool => [tool.name(), tool]))
  return {
    get: name => byName.get(name) ?? null,
    listDefinitions: () => [],
    register: () => {},
  }
}

const noopEvents: AgentEventEmitter = { emit: () => {}, on: () => {}, off: () => {} }
const noopSafety: Safety = {
  validateInput: () => ({ is_valid: true, errors: [] }),
  validateToolParams: () => ({ is_valid: true, errors: [] }),
  sanitizeOutput: (_n, output) => ({ content: output, was_modified: false, warnings: [] }),
  wrapForLlm: (_n, content) => content,
}

function guardrail(decision: Decision) {
  const decide = vi.fn<ToolLaneGuardrail['decide']>(async (_identity, input) => ({
    decision,
    reasonCode: `rule_${decision}`,
    effectiveInput: input,
    source: 'host_rule',
  }))
  const lane: ToolLaneGuardrail = { derivedFileReadDecision: () => undefined, decide }
  return { lane, decide }
}

/** Live mode inputs of an rpc session: the stored mode is read on every call. */
function rpcInputs(options: {
  stored: () => ApprovalMode
  classifierAvailable?: boolean
  verdict?: ShellVerdict
}) {
  const classify = vi.fn<ApprovalModeInputs['classify']>(async () => options.verdict ?? 'ESCALATE')
  const inputs: ApprovalModeInputs = {
    storedMode: () => requestedApprovalMode('rpc', options.stored()),
    ceiling: () => 'allow_all',
    channelCap: () => 'allow_all',
    channelType: () => 'rpc',
    statelessLifecycle: () => false,
    classifierAvailable: () => options.classifierAvailable === true,
    classify,
  }
  return { inputs, classify }
}

function suspendGate(cause: GateCause, call: { id: string; name: string; args: object }) {
  return {
    type: 'suspend' as const,
    cause,
    approval: {
      request_id: `minted-${Math.random().toString(36).slice(2)}`,
      tool_name: call.name,
      authorization_scope: 'turn_tools' as const,
      parameters: call.args as Record<string, unknown>,
      description: 'needs approval',
      tool_call_id: call.id,
      context_snapshot: [],
    } satisfies PendingApproval,
  }
}

type BeforeTool = LoopConfig['loopController']['beforeTool']

/** The loop controller of a session with no grants: every call is an ordinary card. */
function ordinaryGate() {
  return vi.fn<BeforeTool>((name, args, id) =>
    suspendGate('ordinary', { id: id ?? 'x', name, args })
  )
}

function makeConfig(options: {
  tools: Tool[]
  guardrails?: ToolLaneGuardrail
  approvalMode?: ApprovalModeInputs
  beforeTool: BeforeTool
}): LoopConfig {
  return {
    reasoning: {} as never,
    toolRegistry: registry(options.tools),
    safety: noopSafety,
    events: noopEvents,
    conversation: {
      id: 'recheck-session',
      channel_type: 'rpc',
      pending_approval: undefined,
      auto_approved_tools: new Set<string>(),
      task_approved_tools: new Set<string>(),
      auto_shell_grants: { wholeTool: false, commands: new Set<string>() },
    } as unknown as Conversation,
    loopController: {
      shouldAccept: () => true,
      onTextRejected: () => null,
      beforeTool: options.beforeTool,
      onExhaustion: () => '',
      refreshTools: async t => t,
    },
    contextManager: {} as never,
    toolOutputProcessor: {
      beforeExecution: () => ({ is_valid: true, errors: [] }),
      afterExecution: (_n, out) => out.content,
    },
    ...(options.guardrails ? { guardrails: options.guardrails } : {}),
    ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
    maxIterations: 10,
    toolTimeout: 5000,
    toolProgressInterval: 0,
  }
}

/** The fields of each L4 "Allow-all tool execution" line. */
function l4Lines(spy: { mock: { calls: unknown[][] } }): unknown[] {
  return spy.mock.calls
    .map(call => call[0] as { event?: string } | undefined)
    .filter(fields => fields?.event === 'L4')
}

async function suspendedApproval(call: ToolCall, config: LoopConfig): Promise<PendingApproval> {
  const admission = await admitToolCall(call, config, 0)
  expect(admission.kind).toBe('suspend')
  return (admission as Extract<ToolCallAdmission, { kind: 'suspend' }>).approval
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('recheckQueuedApproval', () => {
  it('a queued connector call re-checks to run after the switch to allow_all, with no classifier or guardrail call', async () => {
    vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    let stored: ApprovalMode = 'manual'
    const { inputs, classify } = rpcInputs({ stored: () => stored, classifierAvailable: true })
    const allow = guardrail('allow')
    const beforeTool = ordinaryGate()
    const config = makeConfig({
      tools: [new StubTool(CONNECTOR)],
      guardrails: allow.lane,
      approvalMode: inputs,
      beforeTool,
    })
    const approval = await suspendedApproval(
      { id: 'call-connector', name: CONNECTOR, arguments: { q: 'open' } },
      config
    )
    expect(approval.gate_cause).toBe('ordinary')
    // Positive control: admission ran the guardrail hook once.
    expect(allow.decide).toHaveBeenCalledTimes(1)
    expect(beforeTool).toHaveBeenCalledTimes(1)
    const counter = structuredClone(config.conversation.guardrail_doom_loop)
    expect(counter).toMatchObject({ count: 1 })

    stored = 'allow_all'
    // Awaited, so a re-check that went async through admitToolCall settles
    // before the spies are read.
    const verdict = await recheckQueuedApproval(config, approval)

    expect(verdict).toBe('run')
    // The re-check derived the cause again from the loop controller ...
    expect(beforeTool).toHaveBeenCalledTimes(2)
    expect(beforeTool).toHaveBeenLastCalledWith(CONNECTOR, { q: 'open' }, 'call-connector')
    // ... and called neither the guardrail hook nor the classifier.
    expect(allow.decide).toHaveBeenCalledTimes(1)
    expect(classify).not.toHaveBeenCalled()
    expect(config.conversation.guardrail_doom_loop).toEqual(counter)
  })

  it('a re-check that runs the call in allow_all (X1) writes the L4 line admission writes', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    let stored: ApprovalMode = 'manual'
    const { inputs } = rpcInputs({ stored: () => stored })
    const config = makeConfig({
      tools: [new StubTool(CONNECTOR)],
      approvalMode: inputs,
      beforeTool: ordinaryGate(),
    })
    const approval = await suspendedApproval(
      { id: 'call-l4', name: CONNECTOR, arguments: { q: 'open' } },
      config
    )
    // Positive control: the manual admission carded the call and wrote no L4.
    expect(l4Lines(info)).toEqual([])

    stored = 'allow_all'
    expect(recheckQueuedApproval(config, approval)).toBe('run')

    expect(l4Lines(info)).toEqual([
      {
        event: 'L4',
        session: approvalLogId('recheck-session'),
        tool: CONNECTOR,
        cause: 'ordinary',
        mode: 'allow_all',
      },
    ])
  })

  it('a re-check that runs the call on a grant (M1) writes no L4 line', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const { inputs } = rpcInputs({ stored: () => 'manual' })
    const config = makeConfig({
      tools: [new StubTool(CONNECTOR)],
      approvalMode: inputs,
      beforeTool: ordinaryGate(),
    })
    const approval = await suspendedApproval(
      { id: 'call-grant', name: CONNECTOR, arguments: {} },
      config
    )

    // The person granted the tool for this task while the card was queued.
    config.conversation.task_approved_tools!.add(CONNECTOR)
    expect(recheckQueuedApproval(config, approval)).toBe('run')

    expect(l4Lines(info)).toEqual([])
  })

  it('a guardrail ask keeps its cause: under allow_all on rpc it re-checks to card (X2)', async () => {
    const { inputs } = rpcInputs({ stored: () => 'allow_all' })
    const ask = guardrail('ask')
    // The controller would let the call run: a cause derived again from it
    // would give run, not card.
    const beforeTool = vi.fn<BeforeTool>(() => 'proceed')
    const config = makeConfig({
      tools: [new StubTool('shell_exec')],
      guardrails: ask.lane,
      approvalMode: inputs,
      beforeTool,
    })
    const approval = await suspendedApproval(
      { id: 'call-ask', name: 'shell_exec', arguments: { command: 'ls' } },
      config
    )
    expect(approval).toMatchObject({
      gate_cause: 'guardrail_ask',
      authorization_scope: 'exact_invocation',
    })

    expect(await recheckQueuedApproval(config, approval)).toBe('card')
    expect(beforeTool).not.toHaveBeenCalled()
    expect(ask.decide).toHaveBeenCalledTimes(1)
  })

  it('with approvals off, a guardrail ask re-checks to card', async () => {
    const ask = guardrail('ask')
    const beforeTool = vi.fn<BeforeTool>(() => 'proceed')
    const config = makeConfig({
      tools: [new StubTool('shell_exec')],
      guardrails: ask.lane,
      beforeTool,
    })
    const approval = await suspendedApproval(
      { id: 'call-off', name: 'shell_exec', arguments: { command: 'ls' } },
      config
    )
    expect(approval.gate_cause).toBe('guardrail_ask')

    expect(await recheckQueuedApproval(config, approval)).toBe('card')
    expect(beforeTool).not.toHaveBeenCalled()
    expect(ask.decide).toHaveBeenCalledTimes(1)
  })

  it('with approvals off, a suspension from the loop controller carries its cause on a copy', async () => {
    const minted: PendingApproval[] = []
    const beforeTool = vi.fn<BeforeTool>((name, args, id) => {
      const gate = suspendGate('admin_forced', { id: id ?? 'x', name, args })
      minted.push(gate.approval)
      return gate
    })
    const config = makeConfig({ tools: [new StubTool(CONNECTOR)], beforeTool })

    const approval = await suspendedApproval(
      { id: 'call-plain', name: CONNECTOR, arguments: {} },
      config
    )

    expect(approval).toMatchObject({
      gate_cause: 'admin_forced',
      request_id: minted[0]!.request_id,
    })
    expect(minted[0]!.gate_cause).toBeUndefined()
    expect(await recheckQueuedApproval(config, approval)).toBe('card')
  })

  it('a queued shell call in auto re-checks to card with no classifier call', async () => {
    const { inputs, classify } = rpcInputs({
      stored: () => 'auto',
      classifierAvailable: true,
      verdict: 'ESCALATE',
    })
    const beforeTool = ordinaryGate()
    const config = makeConfig({
      tools: [new StubTool('shell_exec')],
      approvalMode: inputs,
      beforeTool,
    })
    const approval = await suspendedApproval(
      { id: 'call-shell', name: 'shell_exec', arguments: { command: 'make deploy' } },
      config
    )
    // Positive control: admission classified the call, then showed the shell card.
    expect(classify).toHaveBeenCalledTimes(1)
    expect(approval.shellCard).toBeDefined()
    expect(approval.gate_cause).toBe('ordinary')

    expect(await recheckQueuedApproval(config, approval)).toBe('card')
    expect(classify).toHaveBeenCalledTimes(1)
    expect(beforeTool).toHaveBeenCalledTimes(3)
  })

  it('the repeated-call counter is unchanged by any number of re-checks', async () => {
    const { inputs } = rpcInputs({ stored: () => 'manual' })
    const allow = guardrail('allow')
    const config = makeConfig({
      tools: [new StubTool(CONNECTOR)],
      guardrails: allow.lane,
      approvalMode: inputs,
      beforeTool: ordinaryGate(),
    })
    const approval = await suspendedApproval(
      { id: 'call-repeat', name: CONNECTOR, arguments: { q: 'same' } },
      config
    )
    const counter = structuredClone(config.conversation.guardrail_doom_loop)
    expect(counter).toMatchObject({ count: 1, lastKey: expect.stringContaining(CONNECTOR) })

    for (let i = 0; i < 5; i++) {
      expect(await recheckQueuedApproval(config, approval)).toBe('card')
    }

    expect(config.conversation.guardrail_doom_loop).toEqual(counter)
    expect(allow.decide).toHaveBeenCalledTimes(1)
  })

  it.each([
    { answer: 'skip', gate: 'skip' as const },
    { answer: 'refuse', gate: { type: 'refuse' as const, content: REFUSAL } },
  ])('a $answer from the loop controller re-checks to deny', async ({ gate }) => {
    const { inputs } = rpcInputs({ stored: () => 'manual' })
    let current: ReturnType<BeforeTool> | undefined
    const beforeTool = vi.fn<BeforeTool>(
      (name, args, id) => current ?? suspendGate('ordinary', { id: id ?? 'x', name, args })
    )
    const config = makeConfig({
      tools: [new StubTool(CONNECTOR)],
      approvalMode: inputs,
      beforeTool,
    })
    const approval = await suspendedApproval(
      { id: 'call-denied', name: CONNECTOR, arguments: {} },
      config
    )

    current = gate
    expect(await recheckQueuedApproval(config, approval)).toBe('deny')
    expect(beforeTool).toHaveBeenCalledTimes(2)
  })

  it('the approval a suspend result mints is discarded: the queued card is unchanged', async () => {
    const { inputs } = rpcInputs({ stored: () => 'manual' })
    const minted: PendingApproval[] = []
    const beforeTool = vi.fn<BeforeTool>((name, args, id) => {
      const gate = suspendGate('ordinary', { id: id ?? 'x', name, args })
      minted.push(gate.approval)
      return gate
    })
    const config = makeConfig({
      tools: [new StubTool(CONNECTOR)],
      approvalMode: inputs,
      beforeTool,
    })
    const approval = await suspendedApproval(
      { id: 'call-kept', name: CONNECTOR, arguments: {} },
      config
    )
    const before = structuredClone(approval)

    expect(await recheckQueuedApproval(config, approval)).toBe('card')
    expect(minted).toHaveLength(2)
    expect(minted[1]!.request_id).not.toBe(approval.request_id)
    expect(approval).toEqual(before)
  })

  it('pendingApprovalWireFields carries no gate_cause', async () => {
    const { inputs } = rpcInputs({ stored: () => 'manual' })
    const config = makeConfig({
      tools: [new StubTool(CONNECTOR)],
      approvalMode: inputs,
      beforeTool: ordinaryGate(),
    })
    const approval = await suspendedApproval(
      { id: 'call-wire', name: CONNECTOR, arguments: {} },
      config
    )
    expect(approval.gate_cause).toBe('ordinary')

    expect(JSON.stringify(pendingApprovalWireFields(approval))).not.toContain('gate_cause')
  })
})

describe('a loop controller refusal at admission', () => {
  it.each([
    { site: 'approval mode, guardrail allow', mode: true, guarded: true },
    { site: 'approval mode, no guardrails', mode: true, guarded: false },
    { site: 'approvals off, guardrail allow', mode: false, guarded: true },
    { site: 'approvals off, no guardrails', mode: false, guarded: false },
  ])(
    '$site: an error result with the refusal text, and the tool never runs',
    async ({ mode, guarded }) => {
      const tool = new StubTool(CONNECTOR)
      const beforeTool = vi.fn<BeforeTool>(() => ({ type: 'refuse', content: REFUSAL }))
      const config = makeConfig({
        tools: [tool],
        ...(guarded ? { guardrails: guardrail('allow').lane } : {}),
        ...(mode ? { approvalMode: rpcInputs({ stored: () => 'allow_all' }).inputs } : {}),
        beforeTool,
      })

      const admission = await admitToolCall(
        { id: 'call-refused', name: CONNECTOR, arguments: {} },
        config,
        0
      )

      expect(beforeTool).toHaveBeenCalledTimes(1)
      expect(admission).toEqual({
        kind: 'result',
        toolResult: {
          tool_call_id: 'call-refused',
          name: CONNECTOR,
          content: REFUSAL,
          is_error: true,
        },
      })
      expect(tool.execute).not.toHaveBeenCalled()
    }
  )

  it('in auto, a shell call the classifier escalates whose second check refuses gets the refusal text', async () => {
    const { inputs, classify } = rpcInputs({
      stored: () => 'auto',
      classifierAvailable: true,
      verdict: 'ESCALATE',
    })
    const answers: ReturnType<BeforeTool>[] = [
      suspendGate('ordinary', { id: 'call-post', name: 'shell_exec', args: { command: 'ls' } }),
      { type: 'refuse', content: REFUSAL },
    ]
    const beforeTool = vi.fn<BeforeTool>(() => answers.shift()!)
    const config = makeConfig({
      tools: [new StubTool('shell_exec')],
      approvalMode: inputs,
      beforeTool,
    })

    const admission = await admitToolCall(
      { id: 'call-post', name: 'shell_exec', arguments: { command: 'ls' } },
      config,
      0
    )

    // Positive control: the classifier ran, then the second check.
    expect(classify).toHaveBeenCalledTimes(1)
    expect(beforeTool).toHaveBeenCalledTimes(2)
    expect(admission).toEqual({
      kind: 'result',
      toolResult: {
        tool_call_id: 'call-post',
        name: 'shell_exec',
        content: REFUSAL,
        is_error: true,
      },
    })
  })
})
