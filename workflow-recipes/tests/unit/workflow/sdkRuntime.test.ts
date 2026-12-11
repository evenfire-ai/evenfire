import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import {
  McpHostClient,
  SignalPoller,
  StatusReporter,
  StepCoordinator,
  WorkflowAuthorizationPausedError,
  WorkflowRunStateUnavailableError,
  createStaticRuntimeTokenProvider,
} from '@clerum/workflow-runtime-core'
import { registry, workflowStepDurationSeconds, workflowStepTotal } from '../../../src/metrics'
import { runWorkflowRuntime } from '../../../src/workflow/sdkRuntime'

function runtimeConfig() {
  return {
    workflowName: 'runtime-test',
    namespace: 'sandbox-recipes',
    wrcUrl: 'http://wrc.test',
    tokenProvider: createStaticRuntimeTokenProvider({
      wrcToken: 'wrc-token',
      mcpHostToken: 'mcp-token',
      snippetRunnerToken: 'snippet-token',
    }),
    wrcTokenFile: '/var/run/clerum/workflow-tokens/wrc-token',
    mcpHostUrl: 'http://mcp-host.test',
    mcpHostTokenFile: '/var/run/clerum/workflow-tokens/mcp-host-token',
    snippetRunnerUrl: 'http://snippet-runner.test',
    snippetRunnerTokenFile: '/var/run/clerum/workflow-tokens/snippet-runner-token',
    correlationId: 'corr-1',
    traceContext: { origin: 'workflow_runtime' as const, runId: null, correlationId: 'corr-1' },
    signalPollIntervalMs: 5000,
    restPort: 8090,
  }
}

function snippetRun(code = 'return { ok: true }') {
  return { type: 'snippet' as const, language: 'typescript' as const, code }
}

function makeStatus(
  snapshot = { workflowPhase: 'pending', steps: [] as Array<Record<string, unknown>> }
) {
  const calls: Array<{ kind: 'workflow' | 'step'; args: unknown[] }> = []
  const status = {
    getWorkflowStatus: vi.fn().mockResolvedValue(snapshot),
    reportWorkflowStatus: vi.fn().mockImplementation(async (...args: unknown[]) => {
      calls.push({ kind: 'workflow', args })
    }),
    reportStepStatus: vi.fn().mockImplementation(async (...args: unknown[]) => {
      calls.push({ kind: 'step', args })
    }),
  }
  return { status: status as unknown as StatusReporter, calls }
}

function makeSignals(cancelled = false) {
  const signals = {
    pollSignals: vi.fn().mockReturnValue(vi.fn()),
    hasSignal: vi.fn().mockReturnValue(cancelled),
  }
  return signals as unknown as SignalPoller
}

function makeMcpHost(result = 'agent-output') {
  const mcpHost = {
    healthCheck: vi.fn().mockResolvedValue({ status: 'healthy' }),
    executeAgentStep: vi.fn().mockResolvedValue({
      stepId: 'agent',
      status: 'completed',
      output: result,
      durationMs: 10,
      toolsCalled: [{ serverName: 'mock', toolName: 'echo', args: {}, result, durationMs: 1 }],
    }),
  }
  return mcpHost as unknown as McpHostClient
}

function makeSnippetRunner(
  impl: (request: Record<string, unknown>) => Promise<Record<string, unknown>>
) {
  return {
    execute: vi.fn().mockImplementation(impl),
    healthCheck: vi.fn().mockResolvedValue({ status: 'healthy' }),
  }
}

function expectMetricLine(
  metrics: string,
  name: string,
  labels: Record<string, string>,
  value: number
): void {
  const lookaheads = Object.entries(labels)
    .map(
      ([key, labelValue]) =>
        `(?=[^\\n]*${key}="${labelValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}")`
    )
    .join('')
  expect(metrics).toMatch(new RegExp(`^${name}\\{${lookaheads}[^\\n]*\\} ${value}$`, 'm'))
}

describe('sdk workflow runtime', () => {
  beforeEach(() => {
    vi.stubEnv('CLERUM_WORKFLOW_RUN_ID', '00000000-0000-4000-8000-000000000abc')
    vi.stubEnv('CLERUM_WORKFLOW_TEAM_ID', '11111111-1111-4111-8111-111111111111')
    workflowStepTotal.reset()
    workflowStepDurationSeconds.reset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    workflowStepTotal.reset()
    workflowStepDurationSeconds.reset()
  })

  it('runs pure snippet workflows without mcp-host or model injection', async () => {
    const { status, calls } = makeStatus()
    const modelInjection = vi.fn()
    const mcpHost = makeMcpHost()
    const snippetRunner = makeSnippetRunner(async request => ({
      status: 'completed',
      output:
        request.stepId === 'seed'
          ? { value: 'abc' }
          : { rendered: `value=${JSON.stringify(request.previousOutputs)}` },
    }))

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [
          { id: 'seed', run: snippetRun() },
          { id: 'render', dependsOn: ['seed'], run: snippetRun() },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      snippetRunner: snippetRunner as never,
      modelInjection,
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(mcpHost.healthCheck).not.toHaveBeenCalled()
    expect(modelInjection).not.toHaveBeenCalled()
    expect(snippetRunner.execute).toHaveBeenCalledTimes(2)
    expect(snippetRunner.execute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        workflowName: 'runtime-test',
        stepId: 'render',
        previousOutputs: { seed: { value: 'abc' } },
      })
    )
    expect(calls.some(call => call.kind === 'step' && call.args[2]?.executor === 'snippet')).toBe(
      true
    )

    const metrics = await registry.metrics()
    expectMetricLine(
      metrics,
      'workflow_step_total',
      { executor: 'snippet', stepKind: 'snippet.typescript', status: 'succeeded' },
      2
    )
  })

  it('waits for the snippet runner to become healthy before dispatching snippet steps', async () => {
    const { status } = makeStatus()
    const snippetRunner = makeSnippetRunner(async () => ({
      status: 'completed',
      output: { ok: true },
    }))
    let healthy = false
    snippetRunner.healthCheck
      .mockResolvedValueOnce({ status: 'unhealthy' })
      .mockResolvedValueOnce({ status: 'unhealthy' })
      .mockImplementationOnce(async () => {
        healthy = true
        return { status: 'healthy' }
      })
    snippetRunner.execute.mockImplementation(async () => {
      expect(healthy).toBe(true)
      return { status: 'completed', output: { ok: true } }
    })

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'emit', run: snippetRun() }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: null,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
      snippetRunnerReadyDelayMs: 0,
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(snippetRunner.healthCheck).toHaveBeenCalledTimes(3)
    expect(snippetRunner.execute).toHaveBeenCalledTimes(1)
  })

  it('reports recovering when the snippet runner never becomes ready', async () => {
    const { status } = makeStatus()
    const statusMock = status as unknown as {
      reportWorkflowStatus: ReturnType<typeof vi.fn>
    }
    const snippetRunner = makeSnippetRunner(async () => ({
      status: 'completed',
      output: { ok: true },
    }))
    snippetRunner.healthCheck.mockResolvedValue({ status: 'unhealthy' })

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'emit', run: snippetRun() }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: null,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
      snippetRunnerReadyAttempts: 2,
      snippetRunnerReadyDelayMs: 0,
    })

    expect(result).toEqual({
      exitCode: 1,
      workflowPhase: 'recovering',
      failureReason: 'snippet_runner not ready',
    })
    expect(snippetRunner.healthCheck).toHaveBeenCalledTimes(2)
    expect(snippetRunner.execute).not.toHaveBeenCalled()
    expect(statusMock.reportWorkflowStatus).toHaveBeenCalledWith('recovering', {
      failureReason: 'snippet_runner not ready',
    })
  })

  it('does not probe the snippet runner for workflows without snippet steps', async () => {
    const { status } = makeStatus()
    const mcpHost = makeMcpHost('agent-output')
    const snippetRunner = makeSnippetRunner(async () => ({ status: 'completed', output: {} }))

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'openai', model: 'gpt-4o' },
        steps: [{ id: 'agent', instruction: 'Summarize the input' }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(snippetRunner.healthCheck).not.toHaveBeenCalled()
    expect(snippetRunner.execute).not.toHaveBeenCalled()
  })

  it('skips the snippet runner readiness probe when waitForSnippetRunner is false', async () => {
    const { status } = makeStatus()
    const snippetRunner = makeSnippetRunner(async () => ({
      status: 'completed',
      output: { ok: true },
    }))

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'emit', run: snippetRun() }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: null,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
      waitForSnippetRunner: false,
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(snippetRunner.healthCheck).not.toHaveBeenCalled()
    expect(snippetRunner.execute).toHaveBeenCalledTimes(1)
  })

  it('waits 120 probes 2 s apart before reporting the snippet runner not ready', async () => {
    vi.useFakeTimers()
    const { status } = makeStatus()
    const snippetRunner = makeSnippetRunner(async () => ({ status: 'completed', output: {} }))
    snippetRunner.healthCheck.mockResolvedValue({ status: 'unhealthy' })

    let settled = false
    const pending = runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'emit', run: snippetRun() }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: null,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
    }).then(result => {
      settled = true
      return result
    })

    await vi.advanceTimersByTimeAsync(119 * 2000 - 1)
    expect(settled).toBe(false)
    expect(snippetRunner.healthCheck).toHaveBeenCalledTimes(119)

    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
    expect(snippetRunner.healthCheck).toHaveBeenCalledTimes(120)
    await expect(pending).resolves.toEqual({
      exitCode: 1,
      workflowPhase: 'recovering',
      failureReason: 'snippet_runner not ready',
    })
    expect(snippetRunner.execute).not.toHaveBeenCalled()
  })

  it('completes a resumed workflow without probing the snippet runner when every step is already completed', async () => {
    const { status } = makeStatus({
      workflowPhase: 'recovering',
      steps: [
        { id: 'seed', phase: 'completed', output: '{"value":"a"}' },
        { id: 'render', phase: 'completed', output: '{"value":"b"}' },
      ],
    })
    const statusMock = status as unknown as {
      getWorkflowStatus: ReturnType<typeof vi.fn>
      reportWorkflowStatus: ReturnType<typeof vi.fn>
    }
    const snippetRunner = makeSnippetRunner(async () => ({ status: 'completed', output: {} }))
    snippetRunner.healthCheck.mockResolvedValue({ status: 'unhealthy' })

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [
          { id: 'seed', run: snippetRun() },
          { id: 'render', dependsOn: ['seed'], run: snippetRun() },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: null,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
      snippetRunnerReadyAttempts: 2,
      snippetRunnerReadyDelayMs: 0,
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    // Liveness witness: the status was read and the all-completed exit reported completion.
    expect(statusMock.getWorkflowStatus).toHaveBeenCalledTimes(1)
    expect(statusMock.reportWorkflowStatus).toHaveBeenCalledWith('completed', {
      completedAt: expect.any(String),
    })
    expect(snippetRunner.healthCheck).not.toHaveBeenCalled()
    expect(snippetRunner.execute).not.toHaveBeenCalled()
  })

  it('does not probe the snippet runner on resume when only agentic steps remain', async () => {
    const { status } = makeStatus({
      workflowPhase: 'recovering',
      steps: [{ id: 'seed', phase: 'completed', output: '{"value":"a"}' }],
    })
    const mcpHost = makeMcpHost('agent-output')
    const mcpHostMock = mcpHost as unknown as {
      healthCheck: ReturnType<typeof vi.fn>
      executeAgentStep: ReturnType<typeof vi.fn>
    }
    const snippetRunner = makeSnippetRunner(async () => ({ status: 'completed', output: {} }))
    snippetRunner.healthCheck.mockResolvedValue({ status: 'unhealthy' })

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'openai', model: 'gpt-4o' },
        steps: [
          { id: 'seed', run: snippetRun() },
          { id: 'agent', instruction: 'Summarize seed output', dependsOn: ['seed'] },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
      snippetRunnerReadyAttempts: 2,
      snippetRunnerReadyDelayMs: 0,
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    // Liveness witness: the remaining agentic step ran after the mcp-host wait.
    expect(mcpHostMock.healthCheck).toHaveBeenCalled()
    expect(mcpHostMock.executeAgentStep).toHaveBeenCalledTimes(1)
    expect(mcpHostMock.executeAgentStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: 'agent' })
    )
    expect(snippetRunner.healthCheck).not.toHaveBeenCalled()
    expect(snippetRunner.execute).not.toHaveBeenCalled()
  })

  it('waits for the snippet runner on resume when a snippet step is still pending', async () => {
    const { status } = makeStatus({
      workflowPhase: 'recovering',
      steps: [{ id: 'seed', phase: 'completed', output: '{"value":"a"}' }],
    })
    const snippetRunner = makeSnippetRunner(async () => ({ status: 'completed', output: {} }))
    snippetRunner.healthCheck
      .mockResolvedValueOnce({ status: 'unhealthy' })
      .mockResolvedValueOnce({ status: 'healthy' })

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [
          { id: 'seed', run: snippetRun() },
          { id: 'after', dependsOn: ['seed'], run: snippetRun() },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: null,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
      snippetRunnerReadyAttempts: 2,
      snippetRunnerReadyDelayMs: 0,
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(snippetRunner.healthCheck).toHaveBeenCalledTimes(2)
    expect(snippetRunner.execute).toHaveBeenCalledTimes(1)
    expect(snippetRunner.execute).toHaveBeenCalledWith(expect.objectContaining({ stepId: 'after' }))
    expect(snippetRunner.healthCheck.mock.invocationCallOrder[1]).toBeLessThan(
      snippetRunner.execute.mock.invocationCallOrder[0]
    )
  })

  it('waits for the snippet runner on resume when a snippet step was left running by a replaced coordinator', async () => {
    // A coordinator that crashes mid-step leaves that step persisted as `running`: the executor
    // reports `running` before it calls the runner, and coordinator replacement patches only
    // status.workflowExecution. The step still has to run, so the runner must be ready first.
    const { status } = makeStatus({
      workflowPhase: 'recovering',
      steps: [
        { id: 'seed', phase: 'completed', output: '{"value":"a"}' },
        {
          id: 'after',
          phase: 'running',
          executor: 'snippet',
          startedAt: '2026-11-13T10:00:00.000Z',
        },
      ],
    })
    const statusMock = status as unknown as {
      getWorkflowStatus: ReturnType<typeof vi.fn>
      reportWorkflowStatus: ReturnType<typeof vi.fn>
    }
    const snippetRunner = makeSnippetRunner(async () => ({ status: 'completed', output: {} }))
    snippetRunner.healthCheck
      .mockResolvedValueOnce({ status: 'unhealthy' })
      .mockResolvedValueOnce({ status: 'healthy' })

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [
          { id: 'seed', run: snippetRun() },
          { id: 'after', dependsOn: ['seed'], run: snippetRun() },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: null,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
      snippetRunnerReadyAttempts: 2,
      snippetRunnerReadyDelayMs: 0,
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(statusMock.getWorkflowStatus).toHaveBeenCalledTimes(1)
    // Liveness witness: the step persisted as running runs again; the completed one does not.
    expect(snippetRunner.execute).toHaveBeenCalledTimes(1)
    expect(snippetRunner.execute).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: 'after', previousOutputs: { seed: '{"value":"a"}' } })
    )
    expect(snippetRunner.healthCheck).toHaveBeenCalledTimes(2)
    expect(snippetRunner.healthCheck.mock.invocationCallOrder[1]).toBeLessThan(
      snippetRunner.execute.mock.invocationCallOrder[0]
    )
    const runningCall = statusMock.reportWorkflowStatus.mock.calls.findIndex(
      call => call[0] === 'running'
    )
    expect(runningCall).toBeGreaterThanOrEqual(0)
    expect(snippetRunner.healthCheck.mock.invocationCallOrder[1]).toBeLessThan(
      statusMock.reportWorkflowStatus.mock.invocationCallOrder[runningCall]
    )
  })

  it('reads the workflow status before waiting for the snippet runner and reports running after it', async () => {
    const { status } = makeStatus()
    const statusMock = status as unknown as {
      getWorkflowStatus: ReturnType<typeof vi.fn>
      reportWorkflowStatus: ReturnType<typeof vi.fn>
    }
    const snippetRunner = makeSnippetRunner(async () => ({ status: 'completed', output: {} }))
    snippetRunner.healthCheck
      .mockResolvedValueOnce({ status: 'unhealthy' })
      .mockResolvedValueOnce({ status: 'healthy' })

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'emit', run: snippetRun() }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: null,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
      snippetRunnerReadyAttempts: 2,
      snippetRunnerReadyDelayMs: 0,
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(snippetRunner.healthCheck).toHaveBeenCalledTimes(2)
    expect(statusMock.getWorkflowStatus.mock.invocationCallOrder[0]).toBeLessThan(
      snippetRunner.healthCheck.mock.invocationCallOrder[0]
    )
    const runningCall = statusMock.reportWorkflowStatus.mock.calls.findIndex(
      call => call[0] === 'running'
    )
    expect(runningCall).toBeGreaterThanOrEqual(0)
    expect(snippetRunner.healthCheck.mock.invocationCallOrder[1]).toBeLessThan(
      statusMock.reportWorkflowStatus.mock.invocationCallOrder[runningCall]
    )
  })

  it('fails the workflow when a completed step status cannot be persisted', async () => {
    const { status } = makeStatus()
    const statusMock = status as unknown as {
      reportStepStatus: ReturnType<typeof vi.fn>
      reportWorkflowStatus: ReturnType<typeof vi.fn>
    }
    statusMock.reportStepStatus.mockImplementation(async (stepId: string, phase: string) => {
      if (stepId === 'emit' && phase === 'completed') {
        throw new Error('WRC rejected step status with HTTP 500')
      }
    })
    const snippetRunner = makeSnippetRunner(async () => ({
      status: 'completed',
      output: { ok: true },
    }))

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'emit', run: snippetRun() }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: null,
      snippetRunner: snippetRunner as never,
      modelInjection: vi.fn(),
    })

    expect(result.workflowPhase).toBe('failed')
    expect(result.failureReason).toContain('WRC rejected step status')
    expect(statusMock.reportWorkflowStatus).toHaveBeenLastCalledWith('failed', {
      failureReason: expect.stringContaining('WRC rejected step status'),
    })
    expect(statusMock.reportWorkflowStatus).not.toHaveBeenCalledWith('completed', expect.anything())
  })

  it('runs hybrid snippet and agentic workflows through the right executors', async () => {
    const { status, calls } = makeStatus()
    const modelInjection = vi.fn()
    const mcpHost = makeMcpHost('agent-output')
    const snippetRunner = makeSnippetRunner(async request => ({
      status: 'completed',
      output: { stepId: request.stepId },
    }))
    const config = runtimeConfig()

    const result = await runWorkflowRuntime({
      config,
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'openai', model: 'gpt-4o' },
        steps: [
          { id: 'prep', run: snippetRun() },
          { id: 'agent', instruction: 'Summarize prep output', dependsOn: ['prep'] },
          { id: 'finalize', run: snippetRun(), dependsOn: ['agent'] },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      snippetRunner: snippetRunner as never,
      modelInjection,
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(mcpHost.healthCheck).toHaveBeenCalled()
    expect(modelInjection).toHaveBeenCalledWith(
      'http://wrc.test',
      'runtime-test',
      config.tokenProvider,
      expect.objectContaining({ stepId: 'agent', provider: 'openai', model: 'gpt-4o' })
    )
    expect(snippetRunner.execute).toHaveBeenCalledTimes(2)
    expect(
      calls.some(
        call =>
          call.kind === 'step' && call.args[0] === 'agent' && call.args[2]?.executor === 'agentic'
      )
    ).toBe(true)
    expect(
      calls.some(
        call =>
          call.kind === 'step' &&
          call.args[0] === 'finalize' &&
          call.args[2]?.executor === 'snippet'
      )
    ).toBe(true)
  })

  it('binds approval-gated agentic steps with an ephemeral proof and persisted hash', async () => {
    const { status } = makeStatus()
    const statusMock = status as unknown as {
      reportStepStatus: ReturnType<typeof vi.fn>
    }
    const executeAgentStep = vi.fn().mockResolvedValue({
      stepId: 'approve',
      status: 'completed',
      output: 'approved output',
      durationMs: 10,
      toolsCalled: [],
    })
    const mcpHost = {
      healthCheck: vi.fn().mockResolvedValue({ status: 'healthy' }),
      executeAgentStep,
    } as unknown as McpHostClient

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'openai', model: 'gpt-4o' },
        steps: [
          {
            id: 'approve',
            instruction: 'Perform the approved action',
            requiresApproval: {
              target: { userId: '11111111-1111-4111-8111-111111111111' },
              message: 'Approve this step?',
            },
          },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      snippetRunner: null,
      modelInjection: vi.fn(),
    })

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    const request = executeAgentStep.mock.calls[0]?.[0] as { approvalBindingProof?: string }
    expect(request.approvalBindingProof).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
    const runningCall = statusMock.reportStepStatus.mock.calls.find(
      ([stepId, phase]) => stepId === 'approve' && phase === 'running'
    )
    expect(runningCall?.[2]?.approvalBindingSha256).toBe(
      createHash('sha256').update(request.approvalBindingProof!).digest('hex')
    )
  })

  it('forwards agentic approval gates to mcp-host', async () => {
    const { status } = makeStatus()
    const mcpHost = makeMcpHost()
    const requiresApproval = {
      target: { userId: 'operator' },
      message: 'Approve?',
      timeoutSeconds: 60,
    }

    await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'zai', model: 'glm-4.7' },
        steps: [{ id: 'agent', instruction: 'run', requiresApproval }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      modelInjection: vi.fn().mockResolvedValue(undefined),
      waitForMcpHost: false,
    })

    expect(mcpHost.executeAgentStep).toHaveBeenCalledWith(
      expect.objectContaining({ requiresApproval })
    )
  })

  it('forwards explicit agentic tool choice to mcp-host', async () => {
    const { status } = makeStatus()
    const mcpHost = makeMcpHost()

    await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'zai', model: 'glm-4.7' },
        steps: [
          {
            id: 'agent',
            instruction: 'run',
            allowedTools: { include: ['clerum__trigger_workflow'] },
            toolChoice: 'required',
          },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      modelInjection: vi.fn().mockResolvedValue(undefined),
      waitForMcpHost: false,
    })

    expect(mcpHost.executeAgentStep).toHaveBeenCalledWith(
      expect.objectContaining({ toolChoice: 'required' })
    )
  })

  it('does not retry provider output length failures as a new agentic step attempt', async () => {
    const { status } = makeStatus()
    const executeAgentStep = vi.fn().mockResolvedValue({
      stepId: 'agent',
      status: 'failed',
      error: 'provider_output_length_exceeded: provider stopped because output reached max tokens',
    })
    const mcpHost = {
      healthCheck: vi.fn().mockResolvedValue({ status: 'healthy' }),
      executeAgentStep,
    } as unknown as McpHostClient

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'zai', model: 'glm-4.7' },
        steps: [{ id: 'agent', instruction: 'run', maxRetries: 3, backoffSeconds: 0 }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      modelInjection: vi.fn().mockResolvedValue(undefined),
      waitForMcpHost: false,
    })

    expect(result.workflowPhase).toBe('failed')
    expect(result.failureReason).toContain('provider_output_length_exceeded')
    expect(executeAgentStep).toHaveBeenCalledTimes(1)
  })

  it('still retries ordinary agentic failures with the configured retry policy', async () => {
    const { status } = makeStatus()
    const executeAgentStep = vi
      .fn()
      .mockResolvedValueOnce({ stepId: 'agent', status: 'failed', error: 'temporary provider 502' })
      .mockResolvedValueOnce({
        stepId: 'agent',
        status: 'completed',
        output: 'retry-ok',
        durationMs: 10,
      })
    const mcpHost = {
      healthCheck: vi.fn().mockResolvedValue({ status: 'healthy' }),
      executeAgentStep,
    } as unknown as McpHostClient

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'zai', model: 'glm-4.7' },
        steps: [{ id: 'agent', instruction: 'run', maxRetries: 2, backoffSeconds: 0 }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      modelInjection: vi.fn().mockResolvedValue(undefined),
      waitForMcpHost: false,
    })

    expect(result.workflowPhase).toBe('completed')
    expect(executeAgentStep).toHaveBeenCalledTimes(2)
  })

  it('stamps workflow run id into agentic usage execution context', async () => {
    vi.stubEnv('CLERUM_WORKFLOW_RUN_ID', '00000000-0000-4000-8000-000000000001')
    vi.stubEnv('CLERUM_WORKFLOW_TEAM_ID', '22222222-2222-4222-8222-222222222222')
    vi.stubEnv('CLERUM_WORKFLOW_USER_ID', '33333333-3333-4333-8333-333333333333')
    const { status } = makeStatus({
      workflowPhase: 'pending',
      startedAt: '2026-05-09T00:00:00.000Z',
      steps: [],
    })
    const mcpHost = makeMcpHost()

    await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'zai', model: 'glm-4.7' },
        steps: [{ id: 'agent', instruction: 'run' }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost,
      modelInjection: vi.fn().mockResolvedValue(undefined),
      waitForMcpHost: false,
    })

    expect(mcpHost.executeAgentStep).toHaveBeenCalledWith(
      expect.objectContaining({
        contextVars: expect.objectContaining({
          workflowExecutionId:
            '00000000-0000-4000-8000-000000000001:runtime-test:2026-05-09T00:00:00.000Z',
          workflowTeamId: '22222222-2222-4222-8222-222222222222',
          workflowUserId: '33333333-3333-4333-8333-333333333333',
        }),
      })
    )
  })

  it('fails closed for agentic workflow usage when the parent run id is absent', async () => {
    vi.unstubAllEnvs()
    const { status } = makeStatus()
    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        agent: { provider: 'zai', model: 'glm-4.7' },
        steps: [{ id: 'agent', instruction: 'run' }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      mcpHost: makeMcpHost(),
      modelInjection: vi.fn().mockResolvedValue(undefined),
      waitForMcpHost: false,
    })

    expect(result.workflowPhase).toBe('failed')
    expect(result.failureReason).toContain('CLERUM_WORKFLOW_RUN_ID')
  })

  it('requires a snippet runner for snippet steps', async () => {
    const { status } = makeStatus()

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'emit', run: snippetRun() }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      snippetRunner: null,
      mcpHost: null,
    })

    expect(result.workflowPhase).toBe('failed')
    expect(result.failureReason).toContain('snippet runner endpoint and token are required')
  })

  it('merges snippet artifacts into step output', async () => {
    const { status, calls } = makeStatus()
    const snippetRunner = makeSnippetRunner(async () => ({
      status: 'completed',
      output: { ok: true },
      artifacts: [
        {
          name: 'result.json',
          format: 'json',
          sizeBytes: 17,
          path: '/output/result.json',
          createdAt: '2026-05-08T00:00:00.000Z',
        },
      ],
    }))

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'emit', run: snippetRun() }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      snippetRunner: snippetRunner as never,
      mcpHost: null,
    })

    expect(result.workflowPhase).toBe('completed')
    const completed = calls.find(
      call => call.kind === 'step' && call.args[0] === 'emit' && call.args[1] === 'completed'
    )
    expect(JSON.parse(completed?.args[2]?.output as string)).toEqual({
      ok: true,
      artifacts: [
        {
          name: 'result.json',
          format: 'json',
          sizeBytes: 17,
          path: '/output/result.json',
          createdAt: '2026-05-08T00:00:00.000Z',
        },
      ],
    })
  })

  it('retries snippet steps with the configured retry policy', async () => {
    const { status } = makeStatus()
    const snippetRunner = makeSnippetRunner(
      vi
        .fn()
        .mockResolvedValueOnce({ status: 'failed', error: 'temporary failure' })
        .mockResolvedValueOnce({ status: 'completed', output: 'retry-ok' })
    )

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'retry', run: snippetRun(), maxRetries: 2, backoffSeconds: 0 }],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      snippetRunner: snippetRunner as never,
      mcpHost: null,
    })

    expect(result.workflowPhase).toBe('completed')
    expect(snippetRunner.execute).toHaveBeenCalledTimes(2)
  })

  it('fails and skips downstream steps when a snippet fails', async () => {
    const { status } = makeStatus()
    const snippetRunner = makeSnippetRunner(async request =>
      request.stepId === 'bad'
        ? { status: 'failed', error: 'bad snippet' }
        : { status: 'completed', output: 'ok' }
    )

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [
          { id: 'bad', run: snippetRun() },
          { id: 'after', dependsOn: ['bad'], run: snippetRun() },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      snippetRunner: snippetRunner as never,
      mcpHost: null,
    })

    expect(result.workflowPhase).toBe('failed')
    expect(result.failureReason).toContain('bad snippet')
    expect(status.reportStepStatus).toHaveBeenCalledWith('after', 'skipped')
  })

  it('does not rerun completed steps during resume', async () => {
    const { status } = makeStatus({
      workflowPhase: 'running',
      steps: [{ id: 'seed', phase: 'completed', output: '{"value":"cached"}' }],
    })
    const snippetRunner = makeSnippetRunner(async request => ({
      status: 'completed',
      output: { previous: request.previousOutputs },
    }))

    const result = await runWorkflowRuntime({
      config: runtimeConfig(),
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [
          { id: 'seed', run: snippetRun() },
          { id: 'after', dependsOn: ['seed'], run: snippetRun() },
        ],
      },
      coordinator: new StepCoordinator(),
      status,
      signals: makeSignals(),
      snippetRunner: snippetRunner as never,
      mcpHost: null,
    })

    expect(result.workflowPhase).toBe('completed')
    expect(snippetRunner.execute).toHaveBeenCalledTimes(1)
    expect(snippetRunner.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        stepId: 'after',
        previousOutputs: { seed: '{"value":"cached"}' },
      })
    )
  })
})

// ─── Run-store wait at running boundaries (C13 spec §4.3) ───────────────────

describe('sdk workflow runtime: run store unavailable at a running boundary', () => {
  const STORE_MESSAGE = 'Failed to report step status after 3 attempts: HTTP 503'
  const WAIT_LINE = 'Workflow run state unavailable at a running boundary; waiting before retry'
  const BOUND_LINE = 'Workflow run state unavailable beyond the wait bound'

  type Harness = {
    status: StatusReporter
    statusMock: {
      getWorkflowStatus: ReturnType<typeof vi.fn>
      reportWorkflowStatus: ReturnType<typeof vi.fn>
      reportStepStatus: ReturnType<typeof vi.fn>
    }
    signals: SignalPoller
    order: string[]
    snippetRunner: ReturnType<typeof makeSnippetRunner>
    state: { cancel: boolean }
  }

  function harness(snapshot = { workflowPhase: 'pending', steps: [] as unknown[] }): Harness {
    const order: string[] = []
    const state = { cancel: false }
    const statusMock = {
      getWorkflowStatus: vi.fn().mockResolvedValue(snapshot),
      reportWorkflowStatus: vi.fn().mockImplementation(async (phase: string) => {
        order.push(`workflow:${phase}`)
      }),
      reportStepStatus: vi.fn().mockImplementation(async (stepId: string, phase: string) => {
        order.push(`step:${stepId}:${phase}`)
      }),
    }
    const signals = {
      pollSignals: vi.fn().mockReturnValue(vi.fn()),
      hasSignal: vi.fn((signal: string) => signal === 'cancel' && state.cancel),
    }
    const snippetRunner = makeSnippetRunner(async () => {
      order.push('snippet')
      return { status: 'completed', output: { ok: true } }
    })
    return {
      status: statusMock as unknown as StatusReporter,
      statusMock,
      signals: signals as unknown as SignalPoller,
      order,
      snippetRunner,
      state,
    }
  }

  function run(h: Harness, overrides: { signalPollIntervalMs?: number; runStateWaitMs?: number }) {
    return runWorkflowRuntime({
      config: { ...runtimeConfig(), signalPollIntervalMs: overrides.signalPollIntervalMs ?? 1 },
      spec: {
        name: 'runtime-test',
        namespace: 'sandbox-recipes',
        steps: [{ id: 'emit', run: snippetRun() }],
      },
      coordinator: new StepCoordinator(),
      status: h.status,
      signals: h.signals,
      mcpHost: null,
      snippetRunner: h.snippetRunner as never,
      modelInjection: vi.fn(),
      ...(overrides.runStateWaitMs === undefined
        ? {}
        : { runStateWaitMs: overrides.runStateWaitMs }),
    })
  }

  async function withDeadline<T>(promise: Promise<T>, ms = 5_000): Promise<T | 'deadline'> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<'deadline'>(resolve => {
          timer = setTimeout(() => resolve('deadline'), ms)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  function runtimeLogLines(write: { mock: { calls: unknown[][] } }, message: string): unknown[] {
    return write.mock.calls
      .map(call => String(call[0]))
      .filter(line => line.includes(`"message":"${message}"`))
      .map(line => JSON.parse(line))
  }

  function storeUnavailable(): WorkflowRunStateUnavailableError {
    return new WorkflowRunStateUnavailableError(STORE_MESSAGE)
  }

  it('T-4f: waits and retries the step running report, then runs the step once', async () => {
    const h = harness()
    let runningCalls = 0
    h.statusMock.reportStepStatus.mockImplementation(async (stepId: string, phase: string) => {
      h.order.push(`step:${stepId}:${phase}`)
      if (phase === 'running') {
        runningCalls += 1
        if (runningCalls <= 2) throw storeUnavailable()
      }
    })

    const result = await run(h, {})

    expect(result).toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(h.order).toEqual([
      'workflow:running',
      'step:emit:running',
      'step:emit:running',
      'step:emit:running',
      'snippet',
      'step:emit:completed',
      'workflow:completed',
    ])
    expect(h.snippetRunner.execute).toHaveBeenCalledOnce()
    expect(h.statusMock.reportWorkflowStatus).not.toHaveBeenCalledWith('failed', expect.anything())
    // Only readCurrentStatus read the status: the store wait never consults it.
    expect(h.statusMock.getWorkflowStatus).toHaveBeenCalledOnce()
  })

  it('T-4g: waits at the workflow-level boundary of a run still initializing', async () => {
    const h = harness({ workflowPhase: 'initializing', steps: [] })
    let workflowRunningCalls = 0
    h.statusMock.reportWorkflowStatus.mockImplementation(async (phase: string) => {
      h.order.push(`workflow:${phase}`)
      if (phase === 'running') {
        workflowRunningCalls += 1
        if (workflowRunningCalls === 1) throw storeUnavailable()
      }
    })

    const runtime = run(h, {})
    try {
      const outcome = await withDeadline(runtime)
      expect(outcome).toEqual({ exitCode: 0, workflowPhase: 'completed' })
      expect(workflowRunningCalls).toBe(2)
    } finally {
      h.state.cancel = true
      await withDeadline(runtime)
    }
  })

  it('T-4h: honours cancel while waiting for the run store', async () => {
    const h = harness()
    let runningCalls = 0
    h.statusMock.reportStepStatus.mockImplementation(async (stepId: string, phase: string) => {
      h.order.push(`step:${stepId}:${phase}`)
      if (phase !== 'running') return
      runningCalls += 1
      if (h.state.cancel && runningCalls > 50) throw new Error('stop the mutated wait loop')
      // The cancel arrives after the first wait.
      if (runningCalls === 2) h.state.cancel = true
      throw storeUnavailable()
    })

    const runtime = run(h, {})
    try {
      const outcome = await withDeadline(runtime)
      expect(outcome).toEqual({ exitCode: 1, workflowPhase: 'cancelled' })
      expect(runningCalls).toBeGreaterThanOrEqual(1)
      expect(
        h.statusMock.reportWorkflowStatus.mock.calls.filter(c => c[0] === 'cancelled')
      ).toHaveLength(1)
      expect(h.snippetRunner.execute).not.toHaveBeenCalled()
    } finally {
      runningCalls = 1_000
      await withDeadline(runtime)
    }
  })

  it('T-4i: fails the run on a plain Error from the step running report, as before', async () => {
    const h = harness()
    h.statusMock.reportStepStatus.mockImplementation(async (stepId: string, phase: string) => {
      h.order.push(`step:${stepId}:${phase}`)
      if (phase === 'running')
        throw new Error('Failed to report step status after 3 attempts: HTTP 500')
    })

    const runtime = run(h, {})
    try {
      const outcome = await withDeadline(runtime)
      expect(outcome).toMatchObject({ exitCode: 1, workflowPhase: 'failed' })
      expect(h.statusMock.reportStepStatus.mock.calls.filter(c => c[1] === 'running')).toHaveLength(
        1
      )
      expect(h.statusMock.reportWorkflowStatus).toHaveBeenCalledWith('failed', {
        failureReason: 'Failed to report step status after 3 attempts: HTTP 500',
      })
      expect(h.snippetRunner.execute).not.toHaveBeenCalled()
    } finally {
      h.state.cancel = true
      await withDeadline(runtime)
    }
  })

  it('T-4k: fails the run once the consecutive wait passes runStateWaitMs', async () => {
    const write = vi.spyOn(process.stdout, 'write')
    const h = harness()
    h.statusMock.reportStepStatus.mockImplementation(async (stepId: string, phase: string) => {
      h.order.push(`step:${stepId}:${phase}`)
      if (phase === 'running') throw storeUnavailable()
    })

    const runtime = run(h, { runStateWaitMs: 600 })
    try {
      const outcome = await withDeadline(runtime)
      expect(outcome).toEqual({
        exitCode: 1,
        workflowPhase: 'failed',
        failureReason: STORE_MESSAGE,
      })
      expect(
        h.statusMock.reportStepStatus.mock.calls.filter(c => c[1] === 'running').length
      ).toBeGreaterThanOrEqual(2)
      expect(runtimeLogLines(write, BOUND_LINE)).toEqual([
        expect.objectContaining({
          level: 'error',
          context: { boundary: 'emit', waitedMs: expect.any(Number) },
        }),
      ])
      expect(runtimeLogLines(write, WAIT_LINE).length).toBeGreaterThanOrEqual(1)
      expect(h.snippetRunner.execute).not.toHaveBeenCalled()
    } finally {
      h.state.cancel = true
      await withDeadline(runtime)
      write.mockRestore()
    }
  })

  it('T-4l: a 423 between two store outages starts a new wait window', async () => {
    const h = harness()
    const startedAt = Date.now()
    h.statusMock.getWorkflowStatus.mockImplementation(async () =>
      h.statusMock.getWorkflowStatus.mock.calls.length === 1
        ? { workflowPhase: 'pending', steps: [] }
        : {
            workflowPhase: Date.now() - startedAt < 800 ? 'authorization_paused' : 'running',
            steps: [],
          }
    )
    const answers: Array<() => void> = [
      () => {
        throw storeUnavailable()
      },
      () => {
        throw new WorkflowAuthorizationPausedError()
      },
      () => {
        throw storeUnavailable()
      },
      () => undefined,
    ]
    let runningCalls = 0
    h.statusMock.reportStepStatus.mockImplementation(async (stepId: string, phase: string) => {
      h.order.push(`step:${stepId}:${phase}`)
      if (phase !== 'running') return
      runningCalls += 1
      const answer = answers[runningCalls - 1]
      if (!answer) throw new Error(`unexpected running report ${runningCalls}`)
      answer()
    })

    const runtime = run(h, { runStateWaitMs: 600 })
    try {
      const outcome = await withDeadline(runtime)
      expect(outcome).toEqual({ exitCode: 0, workflowPhase: 'completed' })
      expect(runningCalls).toBe(4)
      expect(h.order.slice(h.order.lastIndexOf('step:emit:running'))).toEqual([
        'step:emit:running',
        'snippet',
        'step:emit:completed',
        'workflow:completed',
      ])
      expect(h.snippetRunner.execute).toHaveBeenCalledOnce()
    } finally {
      h.state.cancel = true
      await withDeadline(runtime)
    }
  })

  it('T-4m: the production bound is 150 000 ms of consecutive unavailability', async () => {
    vi.useFakeTimers()
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const h = harness()
    h.statusMock.reportStepStatus.mockImplementation(async (stepId: string, phase: string) => {
      h.order.push(`step:${stepId}:${phase}`)
      if (phase === 'running') throw storeUnavailable()
    })
    let settled: unknown = 'pending'
    const runtime = run(h, { signalPollIntervalMs: 5_000 }).then(result => {
      settled = result
      return result
    })
    try {
      await vi.advanceTimersByTimeAsync(149_000)
      expect(settled).toBe('pending')
      expect(
        h.statusMock.reportStepStatus.mock.calls.filter(c => c[1] === 'running').length
      ).toBeGreaterThan(1)

      await vi.advanceTimersByTimeAsync(1_500)
      expect(settled).toEqual({
        exitCode: 1,
        workflowPhase: 'failed',
        failureReason: STORE_MESSAGE,
      })
    } finally {
      h.state.cancel = true
      await vi.advanceTimersByTimeAsync(10_000)
      await runtime
      write.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('step soul injection', () => {
  const AGENT = { provider: 'openai' as const, model: 'gpt-4o' }

  beforeEach(() => {
    vi.stubEnv('CLERUM_WORKFLOW_RUN_ID', '00000000-0000-4000-8000-000000000abc')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  /** Records injections and attempts in one ordered list. */
  function recordingRun(
    steps: Array<Record<string, unknown>>,
    attempts: Array<{ status: 'completed' | 'failed' }> = [],
    injectionFailures: number[] = [],
    failureMessage = 'Model injection failed: 502 Bad Gateway'
  ) {
    const events: string[] = []
    let injectionCount = 0
    const modelInjection = vi.fn(
      async (_url: string, _name: string, _tp: unknown, req: { stepId: string }) => {
        injectionCount += 1
        events.push(`inject:${req.stepId}`)
        if (injectionFailures.includes(injectionCount)) throw new Error(failureMessage)
      }
    )
    let attemptCount = 0
    const executeAgentStep = vi.fn(async (req: { stepId: string }) => {
      const scripted = attempts[attemptCount++] ?? { status: 'completed' as const }
      events.push(`execute:${req.stepId}`)
      return scripted.status === 'completed'
        ? { stepId: req.stepId, status: 'completed', output: `${req.stepId}-output`, durationMs: 1 }
        : { stepId: req.stepId, status: 'failed', error: 'temporary provider 502' }
    })
    const mcpHost = {
      healthCheck: vi.fn().mockResolvedValue({ status: 'healthy' }),
      executeAgentStep,
    } as unknown as McpHostClient
    const run = runWorkflowRuntime({
      config: runtimeConfig(),
      spec: { name: 'runtime-test', namespace: 'sandbox-recipes', steps: steps as never },
      coordinator: new StepCoordinator(),
      status: makeStatus().status,
      signals: makeSignals(),
      mcpHost,
      modelInjection: modelInjection as never,
      soulInjectionRetryDelaysMs: [0, 0, 0],
      waitForMcpHost: false,
    })
    return { run, events }
  }

  it('injects a soul step again before its retry', async () => {
    const { run, events } = recordingRun(
      [
        {
          id: 'review',
          instruction: 'go',
          maxRetries: 2,
          backoffSeconds: 0,
          agent: { ...AGENT, soul: 'Soul' },
        },
      ],
      [{ status: 'failed' }, { status: 'completed' }]
    )

    await expect(run).resolves.toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(events).toEqual(['inject:review', 'execute:review', 'inject:review', 'execute:review'])
  })

  it('fails the step without another attempt when the injection before a retry is refused', async () => {
    const { run, events } = recordingRun(
      [
        {
          id: 'review',
          instruction: 'go',
          maxRetries: 3,
          backoffSeconds: 0,
          agent: { ...AGENT, soul: 'Soul' },
        },
      ],
      [{ status: 'failed' }, { status: 'completed' }],
      [2],
      'Model injection failed: 422 Unprocessable Entity'
    )

    const result = await run
    expect(result.workflowPhase).toBe('failed')
    expect(result.failureReason).toContain('Model injection failed: 422 Unprocessable Entity')
    expect(events).toEqual(['inject:review', 'execute:review', 'inject:review'])
  })

  it('tries a soul injection again after a transient failure, before the first attempt and before a retry', async () => {
    const { run, events } = recordingRun(
      [
        {
          id: 'review',
          instruction: 'go',
          maxRetries: 2,
          backoffSeconds: 0,
          agent: { ...AGENT, soul: 'Soul' },
        },
      ],
      [{ status: 'failed' }, { status: 'completed' }],
      [1, 3, 4]
    )

    await expect(run).resolves.toEqual({ exitCode: 0, workflowPhase: 'completed' })
    expect(events).toEqual([
      'inject:review',
      'inject:review',
      'execute:review',
      'inject:review',
      'inject:review',
      'inject:review',
      'execute:review',
    ])
  })

  it('retries what requestModelInjection throws for a network error, 408, 429 or 5xx, and nothing else', async () => {
    const cases: Array<{
      label: string
      provider: string
      response?: { status: number; statusText: string; body?: unknown }
      calls: number
    }> = [
      { label: 'network', provider: 'openai', calls: 4 },
      {
        label: '500',
        provider: 'openai',
        response: { status: 500, statusText: 'Internal Server Error' },
        calls: 4,
      },
      {
        label: '502',
        provider: 'openai',
        response: { status: 502, statusText: 'Bad Gateway' },
        calls: 4,
      },
      {
        label: '503',
        provider: 'openai',
        response: { status: 503, statusText: 'Service Unavailable' },
        calls: 4,
      },
      {
        label: '429',
        provider: 'openai',
        response: { status: 429, statusText: 'Too Many Requests' },
        calls: 4,
      },
      {
        label: '408',
        provider: 'openai',
        response: { status: 408, statusText: 'Request Timeout' },
        calls: 4,
      },
      {
        label: '422',
        provider: 'openai',
        response: { status: 422, statusText: 'Unprocessable Entity' },
        calls: 1,
      },
      {
        label: '404',
        provider: 'openai',
        response: { status: 404, statusText: 'Not Found' },
        calls: 1,
      },
      {
        label: 'refused grant',
        provider: 'codex-subscription',
        response: { status: 200, statusText: 'OK', body: { grantRedeemable: false } },
        calls: 1,
      },
    ]
    for (const c of cases) {
      const fetchMock = vi.fn(async () => {
        if (!c.response) throw new TypeError('fetch failed')
        const { status, statusText, body } = c.response
        return new Response(body === undefined ? null : JSON.stringify(body), {
          status,
          statusText,
        })
      })
      vi.stubGlobal('fetch', fetchMock)
      const mcpHost = makeMcpHost()

      const result = await runWorkflowRuntime({
        config: runtimeConfig(),
        spec: {
          name: 'runtime-test',
          namespace: 'sandbox-recipes',
          steps: [
            {
              id: 'review',
              instruction: 'go',
              maxRetries: 1,
              agent: { provider: c.provider, model: 'gpt-4o', soul: 'Soul' },
            },
          ] as never,
        },
        coordinator: new StepCoordinator(),
        status: makeStatus().status,
        signals: makeSignals(),
        mcpHost,
        soulInjectionRetryDelaysMs: [0, 0, 0],
        waitForMcpHost: false,
      })

      expect(result.workflowPhase, c.label).toBe('failed')
      expect(fetchMock, c.label).toHaveBeenCalledTimes(c.calls)
      expect(mcpHost.executeAgentStep, c.label).not.toHaveBeenCalled()
      vi.unstubAllGlobals()
    }
  })

  it('fails the run before its first step when a soul is over 65,536 bytes of UTF-8, saying why', async () => {
    // 32,769 characters, under the CRD's character limit, but 65,538 bytes.
    const { run, events } = recordingRun([
      { id: 'triage', instruction: 'pick', agent: AGENT },
      {
        id: 'review',
        instruction: 'go',
        dependsOn: ['triage'],
        agent: { ...AGENT, soul: 'é'.repeat(32_769) },
      },
    ])

    const result = await run
    expect(result.workflowPhase).toBe('failed')
    expect(result.failureReason).toBe(
      "step 'review' soul exceeds 65536 bytes of UTF-8 (65538 bytes)"
    )
    expect(events).toEqual([])
  })
})
