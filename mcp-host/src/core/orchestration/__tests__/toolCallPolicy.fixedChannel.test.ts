/**
 * Admission of a call in a Telegram, Slack or Teams session that runs at
 * allow_all: the real admitToolCall and decideApproval, a fake LoopConfig with
 * real ApprovalModeInputs objects, and a spy on the guardrail metric
 * (`guardrailDecisionsTotal`, the counter `recordDecision` increments).
 */
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import type { CronScheduler } from '../../../agent/cronScheduler'
import type { CronJob } from '../../../agent/types'
import { logger } from '../../../logger'
import {
  type ApprovalConfigSnapshot,
  type ApprovalMode,
  readChannelCap,
  readModeCeiling,
  requestedApprovalMode,
} from '../../approval/approvalMode'
import type { ApprovalModeInputs, GateCause } from '../../approval/gateCause'
import type { ShellVerdict } from '../../approval/shellClassifier'
import { ApprovalController } from '../../extensions/approvalController'
import type { ApprovalConfig } from '../../extensions/approvalTypes'
import { UnifiedApprovalGateController } from '../../extensions/mcpApprovalGateController'
import { type Decision, type ToolLaneGuardrail, guardrailDecisionsTotal } from '../../guardrails'
import type { AgentEventEmitter, Safety, Tool, ToolRegistry } from '../../interfaces'
import { CronManageTool, STATELESS_CRON_FORBIDDEN_MESSAGE } from '../../tools/cronManage'
import type { Conversation, PendingApproval, ToolCall, ToolOutput } from '../../types'
import type { LoopConfig } from '../loopConfig'
import { type ToolCallAdmission, admitToolCall } from '../toolCallPolicy'

const ARG_SENTINEL = 'SENTINEL-ARG-5d81'
const SOURCE = 'host_rule'
const STATELESS_TEXT =
  'Blocked: "cron_manage" cannot create or enable a scheduled task on a stateless agent from this channel.'

function guardrailText(reasonCode: string, toolName: string): string {
  return (
    `Blocked by guardrail policy (${reasonCode}): "${toolName}" needs an approval and this ` +
    'channel has no approval step.'
  )
}

class StubTool implements Tool {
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
  async execute(): Promise<ToolOutput> {
    return { content: 'ok', duration_ms: 1, is_error: false }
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

function guardrail(decision: Decision, reasonCode = 'unmatched_ask') {
  const decide = vi.fn<ToolLaneGuardrail['decide']>(async (_identity, input) => ({
    decision,
    reasonCode,
    effectiveInput: input,
    source: SOURCE,
  }))
  const lane: ToolLaneGuardrail = { derivedFileReadDecision: () => undefined, decide }
  return { lane, decide }
}

/** Mode inputs of a session whose ceiling and cap are allow_all. */
function modeInputs(
  channelType: string,
  options: { stored?: ApprovalMode; stateless?: boolean } = {}
): ApprovalModeInputs {
  return {
    storedMode: () => requestedApprovalMode(channelType, options.stored ?? 'manual'),
    ceiling: () => 'allow_all',
    channelCap: () => 'allow_all',
    channelType: () => channelType,
    statelessLifecycle: () => options.stateless === true,
    classifierAvailable: () => false,
    classify: async () => 'ESCALATE',
  }
}

function suspendGate(cause: GateCause, call: ToolCall) {
  return {
    type: 'suspend' as const,
    cause,
    approval: {
      request_id: `card-${call.id}`,
      tool_name: call.name,
      authorization_scope: 'turn_tools' as const,
      parameters: call.arguments,
      description: 'needs approval',
      tool_call_id: call.id,
      context_snapshot: [],
    } satisfies PendingApproval,
  }
}

function conversation(id: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id,
    channel_type: 'slack',
    pending_approval: undefined,
    auto_approved_tools: new Set<string>(),
    task_approved_tools: new Set<string>(),
    auto_shell_grants: { wholeTool: false, commands: new Set<string>() },
    ...extra,
  } as Conversation
}

function makeConfig(options: {
  tools: Tool[]
  guardrails?: ToolLaneGuardrail
  approvalMode?: ApprovalModeInputs
  beforeTool?: LoopConfig['loopController']['beforeTool']
  conversation?: Conversation
  executionMode?: 'interactive' | 'unattended'
}): LoopConfig {
  return {
    reasoning: {} as never,
    toolRegistry: registry(options.tools),
    safety: noopSafety,
    events: noopEvents,
    conversation: options.conversation ?? conversation('fixed-channel-session'),
    loopController: {
      shouldAccept: () => true,
      onTextRejected: () => null,
      beforeTool: options.beforeTool ?? (() => 'proceed'),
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
    ...(options.executionMode ? { executionMode: options.executionMode } : {}),
    maxIterations: 10,
    toolTimeout: 5000,
    toolProgressInterval: 0,
  }
}

function l4Events(spy: { mock: { calls: unknown[][] } }): { tool?: string }[] {
  return spy.mock.calls
    .map(call => call[0] as { event?: string; tool?: string })
    .filter(fields => fields?.event === 'L4')
}

let metric: MockInstance

/** Guardrail records, in `recordDecision`'s argument order. */
function records(): unknown[][] {
  return metric.mock.calls.map(([labels]) => {
    const l = labels as Record<string, string>
    return [l.lane, l.decision, l.source, l.outcome, l.reason_code, l.execution_mode]
  })
}

beforeEach(() => {
  metric = vi.spyOn(guardrailDecisionsTotal, 'inc')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('admitToolCall in a Telegram, Slack or Teams session at allow_all', () => {
  it('a guardrail ask in a Slack allow_all session returns a blocked result and no card', async () => {
    for (const toolName of ['shell_exec', 'http_request']) {
      metric.mockClear()
      const call: ToolCall = {
        id: `ask-${toolName}`,
        name: toolName,
        arguments: { command: `echo ${ARG_SENTINEL}`, url: `https://example.test/${ARG_SENTINEL}` },
      }
      const slackAsk = guardrail('ask')
      const admission = await admitToolCall(
        call,
        makeConfig({
          tools: [new StubTool(toolName)],
          guardrails: slackAsk.lane,
          approvalMode: modeInputs('slack'),
        }),
        0
      )
      expect(slackAsk.decide).toHaveBeenCalledTimes(1)
      expect(admission).toEqual({
        kind: 'result',
        toolResult: {
          tool_call_id: call.id,
          name: toolName,
          is_error: true,
          content: guardrailText('unmatched_ask', toolName),
        },
      })
      expect('stopBatch' in admission).toBe(false)
      expect(JSON.stringify(admission)).not.toContain(ARG_SENTINEL)
      expect(records()).toEqual([
        ['tool', 'deny', SOURCE, 'denied', 'approval_unavailable', 'interactive'],
      ])

      // The same call in an rpc session that stored allow_all shows its card.
      metric.mockClear()
      const rpcAsk = guardrail('ask')
      const rpc = await admitToolCall(
        { ...call, id: `rpc-${call.id}` },
        makeConfig({
          tools: [new StubTool(toolName)],
          guardrails: rpcAsk.lane,
          approvalMode: modeInputs('rpc', { stored: 'allow_all' }),
          conversation: conversation('rpc-session', { channel_type: 'rpc' }),
        }),
        0
      )
      expect(rpc.kind).toBe('suspend')
      expect(records()).toEqual([['tool', 'ask', SOURCE, 'ask', 'unmatched_ask', 'interactive']])
    }
  })

  it('guardrail deny blocks and guardrail allow runs in a Slack allow_all session', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const mcpTool = 'github__create_issue'
    const ordinary: LoopConfig['loopController']['beforeTool'] = (name, args, id) =>
      suspendGate('ordinary', { id: id ?? 'x', name, arguments: args })

    const deny = guardrail('deny', 'blocked_host')
    const denied = await admitToolCall(
      { id: 'deny-1', name: mcpTool, arguments: {} },
      makeConfig({
        tools: [new StubTool(mcpTool)],
        guardrails: deny.lane,
        approvalMode: modeInputs('slack'),
        beforeTool: ordinary,
      }),
      0
    )
    expect(denied).toEqual({
      kind: 'result',
      toolResult: {
        tool_call_id: 'deny-1',
        name: mcpTool,
        is_error: true,
        content: 'Blocked by guardrail policy (blocked_host).',
      },
    })
    expect(records()).toEqual([['tool', 'deny', SOURCE, 'denied', 'blocked_host', 'interactive']])

    const allow = guardrail('allow', 'allowed')
    const allowed = await admitToolCall(
      { id: 'allow-1', name: mcpTool, arguments: {} },
      makeConfig({
        tools: [new StubTool(mcpTool)],
        guardrails: allow.lane,
        approvalMode: modeInputs('slack'),
        beforeTool: ordinary,
      }),
      0
    )
    expect(allowed).toMatchObject({ kind: 'execute', cause: 'ordinary' })

    const unguarded = await admitToolCall(
      { id: 'none-1', name: mcpTool, arguments: {} },
      makeConfig({
        tools: [new StubTool(mcpTool)],
        approvalMode: modeInputs('slack'),
        beforeTool: ordinary,
      }),
      0
    )
    expect(unguarded).toMatchObject({ kind: 'execute', cause: 'ordinary' })
    expect(l4Events(info)).toEqual([
      expect.objectContaining({ tool: mcpTool }),
      expect.objectContaining({ tool: mcpTool }),
    ])
  })

  it('without approval-mode inputs the base paths are unchanged', async () => {
    const call: ToolCall = { id: 'plain-1', name: 'shell_exec', arguments: { command: 'ls' } }
    const ask = guardrail('ask')
    const suspended = await admitToolCall(
      call,
      makeConfig({ tools: [new StubTool('shell_exec')], guardrails: ask.lane }),
      0
    )
    expect(suspended.kind).toBe('suspend')
    expect(records()).toEqual([['tool', 'ask', SOURCE, 'ask', 'unmatched_ask', 'interactive']])

    metric.mockClear()
    const unattended = await admitToolCall(
      { ...call, id: 'plain-2' },
      makeConfig({
        tools: [new StubTool('shell_exec')],
        guardrails: guardrail('ask').lane,
        executionMode: 'unattended',
      }),
      0
    )
    expect(unattended).toEqual({
      kind: 'result',
      toolResult: {
        tool_call_id: 'plain-2',
        name: 'shell_exec',
        is_error: true,
        content: 'Blocked: approval required but no approver is available in an autonomous run.',
      },
    })
    expect(records()).toEqual([
      ['tool', 'deny', SOURCE, 'denied', 'approval_unavailable', 'unattended'],
    ])
  })

  it('a matching one-shot still executes the guardrail ask', async () => {
    const call: ToolCall = { id: 'once-1', name: 'shell_exec', arguments: { command: 'ls' } }
    const session = conversation('one-shot-session', {
      pending_approval: {
        request_id: 'req-once',
        tool_name: call.name,
        tool_call_id: call.id,
        parameters: { command: 'ls' },
        description: 'Guardrail requires approval (unmatched_ask)',
        authorization_scope: 'exact_invocation',
        context_snapshot: [],
      },
    })
    const admission = await admitToolCall(
      call,
      makeConfig({
        tools: [new StubTool('shell_exec')],
        guardrails: guardrail('ask').lane,
        approvalMode: modeInputs('slack'),
        conversation: session,
      }),
      0
    )
    expect(admission).toMatchObject({ kind: 'execute', cause: 'none' })
    expect(session.pending_approval).toBeUndefined()
    expect(records()).toEqual([['tool', 'ask', SOURCE, 'executed', 'unmatched_ask', 'interactive']])
  })
})

/**
 * The loop controller taskExecutor builds for an interactive channel task
 * (`taskExecutor.ts:3058-3081`): the real gate inside the real
 * ApprovalController, with one `stateless` value feeding the gate, the
 * cron_manage tool and `inputs.statelessLifecycle()`, as the single
 * `appConfig.statelessLifecycle` does in production (`taskExecutor.ts:2877, 3058`).
 */
function slackHost(options: {
  stateless: boolean
  allowStatelessCron?: boolean
  approvalTools?: Record<string, boolean>
  denials?: [string, string | null][]
  extraTools?: Tool[]
}) {
  const job = { id: 'job-1', name: 'nightly', schedule: '0 0 * * *', task: 'ping' } as CronJob
  const scheduler = {
    getAllJobs: vi.fn(() => [job]),
    getJob: vi.fn(() => job),
    createJob: vi.fn(),
    deleteJob: vi.fn(() => true),
    enableJob: vi.fn(() => true),
    disableJob: vi.fn(() => true),
    triggerJob: vi.fn(),
  }
  const cronTool = new CronManageTool(
    scheduler as unknown as CronScheduler,
    undefined,
    options.stateless,
    options.allowStatelessCron === true
  )
  const tools: Tool[] = [cronTool, ...(options.extraTools ?? [])]
  const toolRegistry = registry(tools)
  const approvalConfig: ApprovalConfig | undefined = options.approvalTools
    ? { defaultPolicy: 'channel_users', channels: {}, tools: options.approvalTools }
    : undefined
  const gate = new UnifiedApprovalGateController(toolRegistry, () => approvalConfig, undefined, {
    statelessLifecycle: options.stateless,
    cronManageGateOnly: false,
  })
  const session = conversation('slack-host-session', {
    ...(options.denials ? { denials: new Map(options.denials) } : {}),
  })
  const controller = new ApprovalController(session, gate, {
    honorDenials: true,
    toolRegistry,
    forcedApprovalGate: gate,
    modeAware: true,
  })
  const decisions: ReturnType<LoopConfig['loopController']['beforeTool']>[] = []
  const beforeTool = vi.fn<LoopConfig['loopController']['beforeTool']>((name, args, id) => {
    const decision = controller.beforeTool(name, args, id)
    decisions.push(decision)
    return decision
  })
  const config = makeConfig({
    tools,
    approvalMode: modeInputs('slack', { stateless: options.stateless }),
    beforeTool,
    conversation: session,
  })
  return { config, beforeTool, decisions, cronTool, scheduler }
}

function cronCall(action: string): ToolCall {
  return {
    id: `cron-${action}`,
    name: 'cron_manage',
    arguments: { action, jobId: 'job-1', task: ARG_SENTINEL, schedule: '0 0 * * *' },
  }
}

describe('cron_manage and the schedule input in a Slack allow_all session, through the real gate', () => {
  // T1: the schedule input reads the tool name. An MCP tool whose arguments
  // carry action create is an ordinary MCP call, not a stateless schedule.
  it.each([
    { host: 'stateless', stateless: true },
    { host: 'stateful', stateless: false },
  ])('an MCP call with action create runs on a $host Host', async ({ stateless }) => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const mcpTool = 'srv__issues'
    const host = slackHost({ stateless, extraTools: [new StubTool(mcpTool)] })
    const call: ToolCall = { id: 'mcp-create', name: mcpTool, arguments: { action: 'create' } }

    const admission = await admitToolCall(call, host.config, 0)

    expect(host.beforeTool).toHaveBeenCalledTimes(1)
    expect(host.decisions[0]).toMatchObject({ type: 'suspend', cause: 'ordinary' })
    expect(admission).toMatchObject({ kind: 'execute', cause: 'ordinary' })
    // Cell X1: the allow-all execution log.
    expect(l4Events(info)).toEqual([expect.objectContaining({ tool: mcpTool, cause: 'ordinary' })])
  })

  // R1-L1: every row is a combination the real gate produces.
  it.each([
    {
      row: 'stateless with the flag: create',
      allow: true,
      action: 'create',
      gateCause: 'cron_forced',
    },
    {
      row: 'stateless with the flag: enable',
      allow: true,
      action: 'enable',
      gateCause: 'cron_forced',
    },
    {
      row: 'stateless with the flag, cron_manage denied: create',
      allow: true,
      action: 'create',
      denials: [['cron_manage', 'U-denier']] as [string, string | null][],
      gateCause: 'denied',
    },
    {
      row: 'stateless with the flag, another tool denied: enable',
      allow: true,
      action: 'enable',
      denials: [['shell_exec', 'U-denier']] as [string, string | null][],
      gateCause: 'denials_active',
    },
    {
      row: 'stateless without the flag, tools.cron_manage true: create',
      allow: false,
      action: 'create',
      approvalTools: { cron_manage: true },
      gateCause: 'admin_forced',
    },
    {
      row: 'stateless without the flag, tools.cron_manage true: enable',
      allow: false,
      action: 'enable',
      approvalTools: { cron_manage: true },
      gateCause: 'admin_forced',
    },
    {
      row: 'stateless without the flag, cron_manage denied: create',
      allow: false,
      action: 'create',
      denials: [['cron_manage', 'U-denier']] as [string, string | null][],
      gateCause: 'denied',
    },
    {
      row: 'stateless without the flag, another tool denied: enable',
      allow: false,
      action: 'enable',
      denials: [['shell_exec', 'U-denier']] as [string, string | null][],
      gateCause: 'denials_active',
    },
  ])(
    'X4 refuses the schedule: $row',
    async ({ allow, action, approvalTools, denials, gateCause }) => {
      const host = slackHost({
        stateless: true,
        allowStatelessCron: allow,
        ...(approvalTools ? { approvalTools } : {}),
        ...(denials ? { denials } : {}),
      })
      const call = cronCall(action)

      const refused = await admitToolCall(call, host.config, 0)

      expect(host.beforeTool).toHaveBeenCalledTimes(1)
      expect(host.decisions[0]).toMatchObject({ type: 'suspend', cause: gateCause })
      expect(refused).toEqual({
        kind: 'result',
        toolResult: {
          tool_call_id: call.id,
          name: 'cron_manage',
          is_error: true,
          content: STATELESS_TEXT,
        },
      })
      expect('stopBatch' in refused).toBe(false)
      expect(JSON.stringify(refused)).not.toContain(ARG_SENTINEL)
      expect(host.scheduler.createJob).not.toHaveBeenCalled()
      expect(host.scheduler.enableJob).not.toHaveBeenCalled()
    }
  )

  it.each(['create', 'enable'])(
    'stateless without the flag: %s runs and the tool refuses it',
    async action => {
      const host = slackHost({ stateless: true, allowStatelessCron: false })

      const proceeded = await admitToolCall(cronCall(action), host.config, 0)

      expect(host.beforeTool).toHaveBeenCalledTimes(1)
      expect(host.decisions[0]).toBe('proceed')
      expect(proceeded).toMatchObject({ kind: 'execute', cause: 'none' })
      const refusal = await host.cronTool.execute(
        (proceeded as Extract<ToolCallAdmission, { kind: 'execute' }>).call.arguments
      )
      expect(refusal.is_error).toBe(true)
      expect(refusal.content).toContain(STATELESS_CRON_FORBIDDEN_MESSAGE)
      expect(host.scheduler.createJob).not.toHaveBeenCalled()
      expect(host.scheduler.enableJob).not.toHaveBeenCalled()
    }
  )

  it.each([
    { allow: true, cause: 'ordinary' },
    { allow: false, cause: 'none' },
  ])('stateless, flag $allow: cleanup actions run with cause $cause', async ({ allow, cause }) => {
    const host = slackHost({ stateless: true, allowStatelessCron: allow })
    for (const action of ['delete', 'disable', 'list']) {
      expect(await admitToolCall(cronCall(action), host.config, 0)).toMatchObject({
        kind: 'execute',
        cause,
      })
    }
    const cleanup = await admitToolCall(cronCall('delete'), host.config, 0)
    expect(cleanup.kind).toBe('execute')
    await host.cronTool.execute(
      (cleanup as Extract<ToolCallAdmission, { kind: 'execute' }>).call.arguments
    )
    expect(host.beforeTool).toHaveBeenCalledTimes(4)
    expect(host.scheduler.deleteJob).toHaveBeenCalledTimes(1)
  })

  it('a stateful Host runs the same create (X1)', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const host = slackHost({ stateless: false })

    const admission = await admitToolCall(cronCall('create'), host.config, 0)

    expect(host.beforeTool).toHaveBeenCalledTimes(1)
    expect(host.decisions[0]).toMatchObject({ type: 'suspend', cause: 'ordinary' })
    expect(admission).toMatchObject({ kind: 'execute', cause: 'ordinary' })
    expect(l4Events(info)).toEqual([expect.objectContaining({ tool: 'cron_manage' })])
  })
})

describe('the classifier gap cannot reach or skip the fixed-channel branches', () => {
  type CallKind = 'shell_ordinary' | 'shell_ask' | 'cron_ordinary'
  type Outcome = {
    kind: CallKind
    verdict: ShellVerdict
    source: string
    ceilingReads: ApprovalMode[]
    classifyCalls: number
    admission?: ToolCallAdmission
  }
  interface Real {
    s: fc.Scheduler
    snapshot: ApprovalConfigSnapshot
    session: Conversation
    outcomes: Outcome[]
    pending: Promise<unknown>[]
  }
  type Model = Record<string, never>

  const OWNER = 'U-gap'
  const tools = [new StubTool('shell_exec'), new StubTool('cron_manage')]

  function hostSnapshot(ceiling: ApprovalMode): ApprovalConfigSnapshot {
    const spec: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      modeCeiling: ceiling,
      channels: { slack: { enabled: true, allowModeChange: true } },
    }
    return { effective: spec, hostSpec: spec, hostLoaded: true }
  }

  class HostEventCmd implements fc.Command<Model, Real> {
    constructor(readonly ceiling: ApprovalMode) {}
    check(): boolean {
      return true
    }
    run(_model: Model, real: Real): void {
      real.pending.push(
        real.s.schedule(Promise.resolve(this.ceiling), `host ${this.ceiling}`).then(ceiling => {
          real.snapshot = hostSnapshot(ceiling)
        })
      )
    }
    toString(): string {
      return `host(${this.ceiling})`
    }
  }

  class AdmitCmd implements fc.Command<Model, Real> {
    constructor(
      readonly kind: CallKind,
      readonly verdict: ShellVerdict
    ) {}
    check(): boolean {
      return true
    }
    run(_model: Model, real: Real): void {
      const n = real.outcomes.length
      const outcome: Outcome = {
        kind: this.kind,
        verdict: this.verdict,
        source: `rule-${n}`,
        ceilingReads: [],
        classifyCalls: 0,
      }
      real.outcomes.push(outcome)
      const verdict = this.verdict
      const decision: Decision = this.kind === 'shell_ask' ? 'ask' : 'allow'
      const lane: ToolLaneGuardrail = {
        derivedFileReadDecision: () => undefined,
        decide: (_identity, input) =>
          real.s.schedule(
            Promise.resolve({
              decision,
              reasonCode: 'gap_rule',
              effectiveInput: input,
              source: outcome.source,
            }),
            `guardrail ${n}`
          ),
      }
      const inputs: ApprovalModeInputs = {
        storedMode: () => requestedApprovalMode('slack', 'manual'),
        ceiling: () => {
          const ceiling = readModeCeiling(real.snapshot, 'slack')
          outcome.ceilingReads.push(ceiling)
          return ceiling
        },
        channelCap: () => readChannelCap(real.snapshot, 'slack', OWNER),
        channelType: () => 'slack',
        statelessLifecycle: () => false,
        classifierAvailable: () => true,
        classify: () => {
          outcome.classifyCalls += 1
          return real.s.schedule(Promise.resolve(verdict), `classify ${n} ${verdict}`)
        },
      }
      const call: ToolCall =
        this.kind === 'cron_ordinary'
          ? { id: `gap-${n}`, name: 'cron_manage', arguments: { action: 'list', n } }
          : { id: `gap-${n}`, name: 'shell_exec', arguments: { command: 'ls', n } }
      const config = makeConfig({
        tools,
        guardrails: lane,
        approvalMode: inputs,
        conversation: real.session,
        beforeTool: (name, args, id) =>
          suspendGate('ordinary', { id: id ?? call.id, name, arguments: args }),
      })
      real.pending.push(
        admitToolCall(call, config, 0).then(admission => {
          outcome.admission = admission
        })
      )
    }
    toString(): string {
      return `admit(${this.kind}, ${this.verdict})`
    }
  }

  /** Trivial reference model over the ceilings the admission actually read. */
  function expected(o: Outcome): 'execute' | 'deny' | 'stop' | 'suspend' {
    const [first, second] = o.ceilingReads
    if (o.kind === 'shell_ask') return first === 'allow_all' ? 'deny' : 'suspend'
    if (o.kind === 'cron_ordinary') return first === 'allow_all' ? 'execute' : 'suspend'
    if (first === 'allow_all') return 'execute'
    if (first === 'manual') return 'suspend'
    if (o.verdict === 'CANCELLED') return 'stop'
    if (second === 'allow_all') return 'execute'
    if (second === 'manual') return 'suspend'
    return o.verdict === 'APPROVE' ? 'execute' : 'suspend'
  }

  function observed(admission: ToolCallAdmission): 'execute' | 'deny' | 'stop' | 'suspend' {
    if (admission.kind === 'execute' || admission.kind === 'suspend') return admission.kind
    return admission.stopBatch === true ? 'stop' : 'deny'
  }

  const MODES: ApprovalMode[] = ['manual', 'auto', 'allow_all']
  const commandArb = fc.commands(
    [
      fc.constantFrom(...MODES).map(mode => new HostEventCmd(mode)),
      fc
        .record({
          kind: fc.constantFrom<CallKind>('shell_ordinary', 'shell_ask', 'cron_ordinary'),
          verdict: fc.constantFrom<ShellVerdict>('APPROVE', 'ESCALATE', 'CANCELLED'),
        })
        .map(r => new AdmitCmd(r.kind, r.verdict)),
    ],
    { maxCommands: 8 }
  )

  it('the classifier gap cannot reach or skip the fixed-channel branches', async () => {
    vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    const seen = { askDenied: 0, askCarded: 0, classified: 0, gapChanged: 0 }
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom(...MODES),
        commandArb,
        async (s, initial, cmds) => {
          metric.mockClear()
          const real: Real = {
            s,
            snapshot: hostSnapshot(initial),
            session: conversation('gap-session', { user_id: OWNER }),
            outcomes: [],
            pending: [],
          }
          fc.modelRun(() => ({ model: {}, real }), cmds)
          await s.waitFor(Promise.all(real.pending))
          await s.waitIdle()

          // At rest: every admission settled, and against the reference model.
          for (const o of real.outcomes) {
            expect(o.admission).toBeDefined()
            const kind = observed(o.admission!)
            expect(kind).toBe(expected(o))
            const deciding = o.ceilingReads[o.ceilingReads.length - 1]
            if (kind === 'suspend') expect(deciding).not.toBe('allow_all')
            if (o.kind === 'shell_ask') {
              // S-2: a guardrail ask never executes and never reaches the classifier.
              expect(kind).not.toBe('execute')
              expect(o.classifyCalls).toBe(0)
              expect(o.ceilingReads).toHaveLength(1)
              if (kind === 'deny') {
                expect(o.admission).toMatchObject({
                  toolResult: { content: guardrailText('gap_rule', 'shell_exec') },
                })
                seen.askDenied += 1
              } else {
                seen.askCarded += 1
              }
            }
            if (o.kind === 'cron_ordinary') expect(o.classifyCalls).toBe(0)
            if (o.classifyCalls > 0) {
              seen.classified += 1
              expect(o.ceilingReads[0]).toBe('auto')
              if (o.ceilingReads[1] !== undefined && o.ceilingReads[1] !== 'auto') {
                seen.gapChanged += 1
              }
            }
            // C-1: one guardrail metric record per admitted call.
            const own = records().filter(record => record[2] === o.source)
            expect(own).toHaveLength(1)
            if (o.kind === 'shell_ask') {
              expect(own[0]![1]).toBe(kind === 'deny' ? 'deny' : 'ask')
            }
          }
        }
      ),
      { numRuns: 300, seed: 5051 }
    )
    // Witness: the gap was reached and the fixed-channel branch was taken.
    expect(seen.askDenied).toBeGreaterThan(0)
    expect(seen.askCarded).toBeGreaterThan(0)
    expect(seen.classified).toBeGreaterThan(0)
    expect(seen.gapChanged).toBeGreaterThan(0)
  })
})
