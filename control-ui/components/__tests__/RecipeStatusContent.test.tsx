import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import {
  deleteWorkflowRunArtifact,
  deleteWorkflowRunArtifacts,
  getRecipe,
  getRecipeStatus,
  getWorkflowRunArtifactDownloadUrl,
  listWorkflowApprovalAllowedTeams,
  listWorkflowGrants,
  listWorkflowTeamGrants,
} from '../../lib/api'
import type { WorkflowRecipeStatus } from '../../lib/api'
import { RecipeStatusContent } from '../RecipeStatusContent'
import { ToastProvider } from '../Toast'

vi.mock('../../lib/api', () => ({
  getRecipeStatus: vi.fn(),
  // `getRecipe` is hit by every render: once on mount to load the
  // declared `spec.steps[]` list (so the progress bar denominator is the
  // canonical step total, not the auto-incrementing runtime list), and
  // again as the runtime fetcher whenever a runId is provided. Default
  // resolves to an empty recipe so tests that don't care about the spec
  // path still render cleanly.
  getRecipe: vi.fn().mockResolvedValue({}),
  deleteWorkflowRunArtifact: vi.fn(),
  deleteWorkflowRunArtifacts: vi.fn(),
  getWorkflowRunArtifactDownloadUrl: vi.fn(() => 'http://localhost/run-download'),
  // Grants wrapper used by the read-only panel.
  listWorkflowGrants: vi.fn().mockResolvedValue({ items: [] }),
  listWorkflowTeamGrants: vi.fn().mockResolvedValue({ items: [] }),
  listWorkflowApprovalAllowedTeams: vi.fn().mockResolvedValue({ items: [] }),
}))

const mockGetStatus = vi.mocked(getRecipeStatus)
const mockGetRecipe = vi.mocked(getRecipe)
const mockListGrants = vi.mocked(listWorkflowGrants)
const mockListTeamGrants = vi.mocked(listWorkflowTeamGrants)
const mockListApprovalAllowedTeams = vi.mocked(listWorkflowApprovalAllowedTeams)
const mockDeleteWorkflowRunArtifact = vi.mocked(deleteWorkflowRunArtifact)
const mockDeleteWorkflowRunArtifacts = vi.mocked(deleteWorkflowRunArtifacts)
const mockGetWorkflowRunArtifactDownloadUrl = vi.mocked(getWorkflowRunArtifactDownloadUrl)
const DEFAULT_PROPS = { name: 'test-recipe', namespace: 'sandbox-recipes' }

function render(children: ReactNode) {
  const result = rtlRender(<ToastProvider>{children}</ToastProvider>)
  return {
    ...result,
    rerender: (nextChildren: ReactNode) =>
      result.rerender(<ToastProvider>{nextChildren}</ToastProvider>),
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

// ─── Render: workload recipe (no workflow execution) ──────────────────────────
describe('RecipeStatusContent — workload recipe', () => {
  it('shows loading state initially', () => {
    mockGetStatus.mockReturnValue(new Promise(() => {}))
    mockListGrants.mockReturnValueOnce(new Promise(() => {}))
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    expect(screen.getByText('Loading status…')).toBeInTheDocument()
  })

  it('shows error message on fetch failure', async () => {
    mockGetStatus.mockRejectedValue(new Error('API timeout'))
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('API timeout')).toBeInTheDocument())
  })

  it('shows empty state when status has no keys', async () => {
    mockGetStatus.mockResolvedValue({})
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    // Names the Deployment, so the operator knows which service to check.
    expect(
      await screen.findByText(/No status reported yet — the plugin controller \(workflow-recipes\)/)
    ).toBeInTheDocument()
  })

  it('shows workload phase badge', async () => {
    mockGetStatus.mockResolvedValue({ phase: 'active' })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Workload Phase:')).toBeInTheDocument())
    expect(screen.getByText('active')).toBeInTheDocument()
  })

  it('shows workloads list with Ready/Not Ready', async () => {
    mockGetStatus.mockResolvedValue({
      phase: 'active',
      workloads: [
        { id: 'z-worker', ready: true, replicas: 2 },
        { id: 'a-worker', ready: false },
      ],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('z-worker')).toBeInTheDocument())
    expect(screen.getByText('Ready')).toBeInTheDocument()
    expect(screen.getByText('Not Ready')).toBeInTheDocument()
    expect(screen.getByText('×2')).toBeInTheDocument()
    const list = screen.getByRole('list', { name: 'Execution workloads' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map(row => row.textContent)
    ).toEqual(['z-workerReady×2', 'a-workerNot Ready'])
  })

  it('shows message section with copy button', async () => {
    mockGetStatus.mockResolvedValue({ phase: 'failed', message: 'Pod CrashLoopBackOff' })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Pod CrashLoopBackOff')).toBeInTheDocument())
    expect(screen.getByText('Message')).toBeInTheDocument()
  })

  it('shows Raw JSON section with copy button', async () => {
    mockGetStatus.mockResolvedValue({ phase: 'active' })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Raw JSON')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Copy JSON' })).toBeInTheDocument()
  })
})

// ─── Render: agentic workflow recipe ─────────────────────────────────────────
describe('RecipeStatusContent — agentic workflow recipe', () => {
  const WF_STATUS = {
    phase: 'active',
    workflowExecution: { phase: 'running', attempt: 1, startedAt: new Date().toISOString() },
    steps: [
      {
        id: 'research',
        phase: 'completed',
        output: 'Found 10 results about AI agents.',
        modelUsed: 'glm-4.7',
      },
      { id: 'summarize', phase: 'running' },
    ],
  } satisfies WorkflowRecipeStatus

  it('shows Run Details section', async () => {
    mockGetStatus.mockResolvedValue(WF_STATUS)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Run Details')).toBeInTheDocument())
  })

  it('shows workflow execution phase badge', async () => {
    mockGetStatus.mockResolvedValue(WF_STATUS)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => {
      const phaseBadges = screen.getAllByText('running')
      expect(phaseBadges.length).toBeGreaterThan(0)
    })
  })

  it('shows Live badge when workflow is running', async () => {
    mockGetStatus.mockResolvedValue(WF_STATUS)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('● Live')).toBeInTheDocument())
  })

  it('shows steps list with phases and model used', async () => {
    mockGetStatus.mockResolvedValue(WF_STATUS)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Steps (2)')).toBeInTheDocument())
    expect(screen.getByText('research')).toBeInTheDocument()
    expect(screen.getByText('summarize')).toBeInTheDocument()
    expect(screen.getByText('completed')).toBeInTheDocument()
    expect(screen.getByText('glm-4.7')).toBeInTheDocument()
  })

  it('shows step output with copy button', async () => {
    mockGetStatus.mockResolvedValue(WF_STATUS)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() =>
      expect(screen.getByText('Found 10 results about AI agents.')).toBeInTheDocument()
    )
    expect(screen.getByRole('button', { name: 'Copy output' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save .md' })).toBeInTheDocument()
    expect(screen.queryByText(/truncated status preview/i)).not.toBeInTheDocument()
  })

  it('warns when a step output preview is truncated', async () => {
    mockGetStatus.mockResolvedValue({
      ...WF_STATUS,
      steps: [
        {
          id: 'research',
          phase: 'completed',
          output: 'Preview only',
          outputTruncated: true,
          outputLength: 50_000,
          outputPreviewMaxChars: 32_768,
        },
      ],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)

    await waitFor(() =>
      expect(screen.getByText(/Step output is a truncated status preview/i)).toBeInTheDocument()
    )
    expect(screen.getByText(/32,768 of 50,000 characters/i)).toBeInTheDocument()
    expect(screen.getByText(/Download run artifacts for the complete file/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save preview .md' })).toBeInTheDocument()
  })

  it('does NOT show Live badge when workflow is completed', async () => {
    mockGetStatus.mockResolvedValue({
      ...WF_STATUS,
      workflowExecution: { phase: 'completed' },
      steps: [
        { id: 'research', phase: 'completed' },
        { id: 'summarize', phase: 'completed' },
      ],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Run Details')).toBeInTheDocument())
    expect(screen.queryByText('● Live')).not.toBeInTheDocument()
  })

  it('does not present a completed workflow as succeeded while declared steps are still open', async () => {
    mockGetStatus.mockResolvedValue({
      ...WF_STATUS,
      workflowExecution: { phase: 'completed' },
      steps: [
        { id: 'research', phase: 'completed' },
        { id: 'summarize', phase: 'running' },
      ],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() =>
      expect(screen.getByTestId('wf-execution-phase')).toHaveTextContent('inconsistent')
    )
    expect(
      screen.getByText('Run completion is inconsistent: declared steps are still open.')
    ).toBeInTheDocument()
    expect(screen.getByText('● Live')).toBeInTheDocument()
  })
})

// ─── Auto-refresh polling ─────────────────────────────────────────────────────
describe('RecipeStatusContent — auto-refresh', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('polls every 3s when workflow is running', async () => {
    const running = {
      phase: 'active',
      workflowExecution: { phase: 'running' },
      steps: [{ id: 'step1', phase: 'running' }],
    } satisfies WorkflowRecipeStatus
    mockGetStatus.mockResolvedValue(running)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await act(async () => {
      await Promise.resolve()
    })

    expect(mockGetStatus).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(3_000)
      await Promise.resolve()
    })
    expect(mockGetStatus).toHaveBeenCalledTimes(2)

    await act(async () => {
      vi.advanceTimersByTime(3_000)
      await Promise.resolve()
    })
    expect(mockGetStatus).toHaveBeenCalledTimes(3)
  })

  it('stops polling when workflow completes', async () => {
    const completed = {
      phase: 'active',
      workflowExecution: { phase: 'completed' },
      steps: [{ id: 'step1', phase: 'completed' }],
    } satisfies WorkflowRecipeStatus
    mockGetStatus.mockResolvedValue(completed)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await act(async () => {
      await Promise.resolve()
    })

    expect(mockGetStatus).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(9_000)
      await Promise.resolve()
    })
    expect(mockGetStatus).toHaveBeenCalledTimes(1)
  })

  it('stops polling when workflow is cancelled', async () => {
    const cancelled = {
      phase: 'failed',
      workflowExecution: { phase: 'cancelled' },
      steps: [{ id: 'step1', phase: 'cancelled' }],
    } satisfies WorkflowRecipeStatus
    mockGetStatus.mockResolvedValue(cancelled)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await act(async () => {
      await Promise.resolve()
    })

    expect(mockGetStatus).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(9_000)
      await Promise.resolve()
    })
    expect(mockGetStatus).toHaveBeenCalledTimes(1)
  })

  // Regression: PR #122 — on GCP-dev, status opened right after installRecipe
  // while WRC had not yet set workflowExecution.phase='running'. Old code only
  // polled when phase==='running' at initial fetch → polling never started →
  // status stayed frozen → e2e hit WORKFLOW_TIMEOUT. Fix: poll unless terminal.
  it('polls when initial fetch has no workflowExecution yet (pre-run window)', async () => {
    const preRun = {
      phase: 'active',
      workloads: [{ id: 'web-search', ready: true }],
    } satisfies WorkflowRecipeStatus
    mockGetStatus.mockResolvedValue(preRun)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await act(async () => {
      await Promise.resolve()
    })

    expect(mockGetStatus).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(3_000)
      await Promise.resolve()
    })
    expect(mockGetStatus).toHaveBeenCalledTimes(2)

    await act(async () => {
      vi.advanceTimersByTime(3_000)
      await Promise.resolve()
    })
    expect(mockGetStatus).toHaveBeenCalledTimes(3)
  })

  it('keeps polling when phase transitions pending → running (any non-terminal)', async () => {
    const pending = {
      phase: 'active',
      workflowExecution: { phase: 'pending' },
    } satisfies WorkflowRecipeStatus
    mockGetStatus.mockResolvedValue(pending)
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await act(async () => {
      await Promise.resolve()
    })

    expect(mockGetStatus).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(3_000)
      await Promise.resolve()
    })
    expect(mockGetStatus).toHaveBeenCalledTimes(2)
  })
})

// ─── Failure analysis ─────────────────────────────────────────────────────────
describe('RecipeStatusContent — failure analysis', () => {
  const debugCommands = () => screen.getByText(/^kubectl /).textContent?.split('\n')

  it.each([
    'spec.workloads[1].env[DB_MODE].value: Unresolved template reference: "computed.db_mode"',
    'fetch failed: ECONNREFUSED',
    'provider zai returned 401: model request failed',
    'Step "research" failed: 404 page not found',
    'something went wrong',
  ])('shows the original message with the same general advice: %s', async message => {
    mockGetStatus.mockResolvedValue({
      phase: 'failed',
      workflowExecution: { phase: 'failed', message },
      steps: [],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)

    expect(await screen.findByText('Run Failed')).toBeInTheDocument()
    expect(screen.getByText(message)).toBeInTheDocument()
    expect(
      screen.getByText(
        'Start with the error above and the plugin spec. If the run started, check the coordinator and agent runtime (mcp-host) logs.'
      )
    ).toBeInTheDocument()
    expect(debugCommands()).toEqual([
      'kubectl --context=<context> -n sandbox-recipes get workflowrecipe -l clerum.io/parent-recipe=test-recipe --sort-by=.metadata.creationTimestamp',
      'kubectl --context=<context> -n sandbox-recipes get workflowrecipe <run-name> -o yaml',
      'kubectl --context=<context> -n sandbox-recipes logs -l clerum.io/recipe=<run-name> --tail=100',
      'kubectl --context=<context> -n sandbox-recipes describe pod -l clerum.io/recipe=<run-name>',
    ])
    expect(screen.getByText(/^Replace <run-name> with the last name/)).toBeInTheDocument()
  })

  it('names the recipe of the run in the debug commands of a run', async () => {
    mockGetRecipe.mockResolvedValue({
      metadata: { name: 'test-recipe-abcd1234' },
      status: { workflowExecution: { phase: 'failed', message: 'boom' } },
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} runId="ABCD1234-aaaa-bbbb-cccc-dddddddddddd" />)

    expect(await screen.findByText('Run Failed')).toBeInTheDocument()
    expect(debugCommands()).toEqual([
      'kubectl --context=<context> -n sandbox-recipes get workflowrecipe test-recipe-abcd1234 -o yaml',
      'kubectl --context=<context> -n sandbox-recipes logs -l clerum.io/recipe=test-recipe-abcd1234 --tail=100',
      'kubectl --context=<context> -n sandbox-recipes describe pod -l clerum.io/recipe=test-recipe-abcd1234',
    ])
    expect(screen.queryByText(/Replace <run-name>/)).not.toBeInTheDocument()
  })

  it('shows failure analysis with copy button for debug commands', async () => {
    mockGetStatus.mockResolvedValue({
      phase: 'failed',
      workflowExecution: { phase: 'failed' },
      message: 'fetch failed: connection refused',
      steps: [],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Debug commands:')).toBeInTheDocument())
    expect(screen.getAllByRole('button', { name: 'Copy' }).length).toBeGreaterThan(0)
  })

  it.each(['error', 'output'])(
    'shows the advice when only the %s of a step says why',
    async field => {
      mockGetStatus.mockResolvedValue({
        phase: 'failed',
        workflowExecution: { phase: 'failed' },
        steps: [{ id: 's1', phase: 'failed', [field]: 'boom' }],
      })
      render(<RecipeStatusContent {...DEFAULT_PROPS} />)
      expect(await screen.findByText('Run Failed')).toBeInTheDocument()
    }
  )

  it('does NOT show failure analysis when nothing says why the recipe failed', async () => {
    mockGetStatus.mockResolvedValue({
      phase: 'failed',
      workflowExecution: { phase: 'failed' },
      steps: [{ id: 's1', phase: 'failed' }],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    expect(await screen.findByTestId('wf-execution-phase')).toHaveTextContent('failed')
    expect(screen.queryByText('Run Failed')).not.toBeInTheDocument()
    expect(screen.queryByText('Debug commands:')).not.toBeInTheDocument()
  })

  it('does NOT show failure analysis when workflow succeeded', async () => {
    mockGetStatus.mockResolvedValue({
      phase: 'active',
      workflowExecution: { phase: 'completed', message: 'All steps completed' },
      steps: [{ id: 's1', phase: 'completed' }],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Run Details')).toBeInTheDocument())
    expect(screen.queryByText('Debug commands:')).not.toBeInTheDocument()
  })
})

// ─── Read-only grants panel ─────────────────────────────────────────────────
describe('RecipeStatusContent — GrantsReadonlyPanel', () => {
  beforeEach(() => {
    mockGetStatus.mockResolvedValue({ phase: 'active' })
  })

  it('renders trigger users when listWorkflowGrants returns a non-empty set', async () => {
    mockListGrants.mockResolvedValueOnce({
      items: [
        { id: 'u1', email: 'alice@example.com', name: 'Alice', displayName: 'Alice A.' },
        { id: 'u2', email: 'bob@example.com', name: null, displayName: null },
      ],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Trigger users (2)')).toBeInTheDocument())
    expect(screen.getByText('Alice A.')).toBeInTheDocument()
    expect(screen.getByText('bob@example.com')).toBeInTheDocument()
    expect(screen.getByText('Open the Users tab to modify')).toBeInTheDocument()
  })

  it('shows empty-state copy when listWorkflowGrants returns an empty set', async () => {
    mockListGrants.mockResolvedValueOnce({ items: [] })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Trigger users (0)')).toBeInTheDocument())
    expect(screen.getByText(/No users authorized to trigger this plugin yet/i)).toBeInTheDocument()
  })

  it('renders trigger teams and approval target teams independently', async () => {
    mockListTeamGrants.mockResolvedValueOnce({
      items: [{ id: 'team-trigger', name: 'Trigger Team' }],
    })
    mockListApprovalAllowedTeams.mockResolvedValueOnce({
      items: [{ id: 'team-approval', name: 'Approval Team', createdAt: '2026-05-21T00:00:00Z' }],
    })

    render(<RecipeStatusContent {...DEFAULT_PROPS} />)

    await waitFor(() => expect(screen.getByText('Trigger teams (1)')).toBeInTheDocument())
    expect(screen.getByText('Approval target teams (1)')).toBeInTheDocument()
    expect(screen.getByText('Trigger Team')).toBeInTheDocument()
    expect(screen.getByText('Approval Team')).toBeInTheDocument()
    expect(screen.queryByText('team-trigger')).not.toBeInTheDocument()
    expect(screen.queryByText('team-approval')).not.toBeInTheDocument()
  })

  it('sorts readonly access groups by visible identity with stable id tie-breaks', async () => {
    mockListGrants.mockResolvedValueOnce({
      items: [
        { id: 'u-z', email: 'zed@example.com', name: 'Zed', displayName: null },
        { id: 'u-10', email: 'same-10@example.com', name: 'Same', displayName: null },
        { id: 'u-2', email: 'same-2@example.com', name: 'Same', displayName: null },
        { id: 'u-a', email: 'alpha@example.com', name: null, displayName: 'Alpha' },
      ],
    })
    mockListTeamGrants.mockResolvedValueOnce({
      items: [
        { id: 'team-z', name: 'Zulu' },
        { id: 'team-10', name: 'Same Team' },
        { id: 'team-2', name: 'Same Team' },
        { id: 'team-a', name: 'Alpha Team' },
      ],
    })
    mockListApprovalAllowedTeams.mockResolvedValueOnce({
      items: [
        { id: 'approval-z', name: 'Zulu Approval', createdAt: '2026-05-21T00:00:00Z' },
        { id: 'approval-10', name: 'Same Approval', createdAt: '2026-05-21T00:00:00Z' },
        { id: 'approval-2', name: 'Same Approval', createdAt: '2026-05-21T00:00:00Z' },
        { id: 'approval-a', name: 'Alpha Approval', createdAt: '2026-05-21T00:00:00Z' },
      ],
    })

    render(<RecipeStatusContent {...DEFAULT_PROPS} />)

    const triggerUsers = await screen.findByRole('list', { name: 'Trigger users' })
    const triggerTeams = await screen.findByRole('list', { name: 'Trigger teams' })
    const approvalTargetTeams = await screen.findByRole('list', {
      name: 'Approval target teams',
    })

    expect(
      within(triggerUsers)
        .getAllByRole('listitem')
        .map(row => row.textContent)
    ).toEqual([
      'Alpha(alpha@example.com)',
      'Same(same-2@example.com)',
      'Same(same-10@example.com)',
      'Zed(zed@example.com)',
    ])
    expect(
      within(triggerUsers)
        .getAllByRole('listitem')
        .map(row => row.getAttribute('data-access-id'))
    ).toEqual(['u-a', 'u-2', 'u-10', 'u-z'])
    expect(
      within(triggerTeams)
        .getAllByRole('listitem')
        .map(row => row.textContent)
    ).toEqual(['Alpha Team', 'Same Team', 'Same Team', 'Zulu'])
    expect(
      within(triggerTeams)
        .getAllByRole('listitem')
        .map(row => row.getAttribute('data-access-id'))
    ).toEqual(['team-a', 'team-2', 'team-10', 'team-z'])
    expect(
      within(approvalTargetTeams)
        .getAllByRole('listitem')
        .map(row => row.textContent)
    ).toEqual(['Alpha Approval', 'Same Approval', 'Same Approval', 'Zulu Approval'])
    expect(
      within(approvalTargetTeams)
        .getAllByRole('listitem')
        .map(row => row.getAttribute('data-access-id'))
    ).toEqual(['approval-a', 'approval-2', 'approval-10', 'approval-z'])
  })

  it('ignores stale grants responses after switching recipes', async () => {
    const first = createDeferred<Awaited<ReturnType<typeof listWorkflowGrants>>>()
    const second = createDeferred<Awaited<ReturnType<typeof listWorkflowGrants>>>()
    mockGetStatus.mockResolvedValue({ phase: 'active' })
    mockListGrants.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const { rerender } = render(<RecipeStatusContent {...DEFAULT_PROPS} name="recipe-a" />)
    rerender(<RecipeStatusContent {...DEFAULT_PROPS} name="recipe-b" />)

    await act(async () => {
      second.resolve({
        items: [{ id: 'b', email: 'bob@example.com', name: 'Bob', displayName: 'Bob B.' }],
      })
      await second.promise
    })
    await waitFor(() => expect(screen.getByText('Bob B.')).toBeInTheDocument())

    await act(async () => {
      first.resolve({
        items: [{ id: 'a', email: 'alice@example.com', name: 'Alice', displayName: 'Alice A.' }],
      })
      await first.promise
    })

    expect(screen.getByText('Bob B.')).toBeInTheDocument()
    expect(screen.queryByText('Alice A.')).not.toBeInTheDocument()
  })
})

// ─── runId-based child resolution ────────────────────────────────────────────
//
// When a runId is supplied, the run-detail page passes it down so the view
// shows the EXACT child recipe for that run, not whatever the parent's
// `/status` endpoint resolves to (the latest run). The child recipe name is
// `<parent>-<runId.toLowerCase().slice(0, 8)>` (RUN_ID_SHORT_LEN = 8 in
// workflow-recipes/src/workflow/childRecipeFactory.ts).
describe('RecipeStatusContent — runId child resolution', () => {
  it('fetches the child recipe when runId is provided', async () => {
    // The status object on a child WorkflowRecipe holds workflow-execution
    // fields (workflowExecution, steps, ...) that the narrow K8s status
    // type in @lib/api intentionally doesn't model — the component reads
    // it as Record<string, unknown>. Cast through unknown for the mock.
    mockGetRecipe.mockResolvedValue({
      apiVersion: 'clerum.io/v1alpha1',
      kind: 'WorkflowRecipe',
      metadata: { name: 'test-recipe-abcd1234', namespace: 'sandbox-recipes' },
      // The component fires both a one-shot getRecipe to load spec.steps
      // and a polling getRecipe to read status. Same payload satisfies
      // both — the spec block here is irrelevant because the runtime
      // status.steps already covers what this test asserts.
      status: {
        phase: 'active',
        workflowExecution: { phase: 'completed' },
        steps: [{ id: 'research', phase: 'completed', output: 'child-output' }],
      },
    } as unknown as Awaited<ReturnType<typeof getRecipe>>)
    render(<RecipeStatusContent {...DEFAULT_PROPS} runId="ABCD1234-aaaa-bbbb-cccc-dddddddddddd" />)
    await waitFor(() => expect(mockGetRecipe).toHaveBeenCalledWith('test-recipe-abcd1234'))
    // Parent /status endpoint must NOT be touched when runId is set —
    // otherwise we'd re-introduce the "stale parent status" bug.
    expect(mockGetStatus).not.toHaveBeenCalled()
    expect(await screen.findByText('child-output')).toBeInTheDocument()
  })

  it('falls back to /status (latest run) when runId is omitted', async () => {
    mockGetStatus.mockResolvedValue({ phase: 'active' })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(mockGetStatus).toHaveBeenCalledWith('test-recipe'))
    // `getRecipe` is still hit once on mount with the parent name to load
    // the declared spec.steps list, but the runtime fetcher must NOT take
    // the child-recipe path (otherwise the stale-parent-status bug returns).
    expect(mockGetRecipe).toHaveBeenCalledWith('test-recipe')
    expect(mockGetRecipe).not.toHaveBeenCalledWith(expect.stringMatching(/-[0-9a-f]{8}$/))
  })

  it('renders a friendly message (not a 404 banner) when the child recipe is missing', async () => {
    // First call: spec one-shot — child fetch fails with 404.
    // Second call: spec one-shot fallback to parent — also empty (best-effort).
    // Third call: runtime status fetcher with childName — also 404.
    const { getRecipe: realGetRecipe } =
      await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: 'workflowrecipes/test-recipe-abcd1234 not found in namespace sandbox-recipes',
              correlationId: 'c1',
            }),
            { status: 404, statusText: 'Not Found' }
          )
      )
    )
    const missing: Error = await realGetRecipe('test-recipe-abcd1234')
      .then(
        () => expect.unreachable('the read must fail'),
        caught => caught
      )
      .finally(() => vi.unstubAllGlobals())
    missing.message = 'Reworded'
    mockGetRecipe.mockRejectedValue(missing)
    render(<RecipeStatusContent {...DEFAULT_PROPS} runId="ABCD1234-aaaa-bbbb-cccc-dddddddddddd" />)
    await waitFor(() =>
      expect(screen.getByText(/This run isn.t in the cluster/i)).toBeInTheDocument()
    )
    expect(
      screen.getByText(/The Kubernetes WorkflowRecipe resource for this run/)
    ).toBeInTheDocument()
    expect(screen.queryByText('Reworded')).not.toBeInTheDocument()
  })

  it('shows the error, not a missing run, when the read of a run is refused', async () => {
    const { getRecipe: realGetRecipe } =
      await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: 'workflowrecipes.clerum.io "test-recipe-abcd1234" is forbidden',
              correlationId: 'c1',
            }),
            { status: 403, statusText: 'Forbidden' }
          )
      )
    )
    mockGetRecipe.mockImplementation(realGetRecipe)
    try {
      render(
        <RecipeStatusContent {...DEFAULT_PROPS} runId="ABCD1234-aaaa-bbbb-cccc-dddddddddddd" />
      )
      expect(await screen.findByText('403 Forbidden')).toBeInTheDocument()
      expect(screen.queryByText(/This run isn.t in the cluster/i)).not.toBeInTheDocument()
    } finally {
      mockGetRecipe.mockReset().mockResolvedValue({})
      vi.unstubAllGlobals()
    }
  })

  it('shows the error, not a missing run, when the recipe itself answers 404', async () => {
    const { getRecipeStatus: realGetRecipeStatus } =
      await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: 'workflowrecipes/test-recipe not found in namespace sandbox-recipes',
            }),
            {
              status: 404,
              statusText: 'Not Found',
            }
          )
      )
    )
    mockGetStatus.mockImplementation(realGetRecipeStatus)
    try {
      render(<RecipeStatusContent {...DEFAULT_PROPS} />)
      expect(await screen.findByText('404 Not Found')).toBeInTheDocument()
      expect(screen.queryByText(/This run isn.t in the cluster/i)).not.toBeInTheDocument()
    } finally {
      mockGetStatus.mockReset()
      vi.unstubAllGlobals()
    }
  })

  it('downloads artifacts through the run-scoped admin URL when runId is provided', async () => {
    mockGetRecipe.mockResolvedValue({
      apiVersion: 'clerum.io/v1alpha1',
      kind: 'WorkflowRecipe',
      metadata: { name: 'test-recipe-abcd1234', namespace: 'sandbox-recipes' },
      status: {
        phase: 'active',
        workflowExecution: { phase: 'completed' },
        steps: [{ id: 'emit', phase: 'completed' }],
        artifacts: [
          {
            name: 'custom-sdk-result.json',
            format: 'json',
            sizeBytes: 42,
            createdAt: '2026-05-06T00:00:00.000Z',
          },
          {
            name: 'audit-log.txt',
            format: 'txt',
            sizeBytes: 84,
            createdAt: '2026-05-06T00:01:00.000Z',
          },
        ],
      },
    } as unknown as Awaited<ReturnType<typeof getRecipe>>)
    mockGetWorkflowRunArtifactDownloadUrl.mockReturnValue('http://localhost/run-download')
    const fetchMock = vi.fn().mockResolvedValue(new Response('artifact-bytes', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:workflow-run'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    })
    let downloadName = ''
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      downloadName = this.download
    })

    render(<RecipeStatusContent {...DEFAULT_PROPS} runId="ABCD1234-aaaa-bbbb-cccc-dddddddddddd" />)
    await screen.findByText('custom-sdk-result.json')

    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for artifact custom-sdk-result.json' })
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Download' }))

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('http://localhost/run-download', {
        credentials: 'include',
      })
    })
    expect(mockGetWorkflowRunArtifactDownloadUrl).toHaveBeenCalledWith(
      'sandbox-recipes',
      'test-recipe',
      'ABCD1234-aaaa-bbbb-cccc-dddddddddddd',
      'custom-sdk-result.json'
    )
    expect(downloadName).toBe('ABCD1234-custom-sdk-result.json')
    expect(screen.getByText('Clear All')).toBeInTheDocument()
    const artifacts = screen.getByRole('list', { name: 'Output artifacts' })
    expect(
      within(artifacts)
        .getAllByRole('listitem')
        .map(row => row.textContent)
    ).toEqual(['JSONcustom-sdk-result.json42 B⋮', 'TXTaudit-log.txt84 B⋮'])
    expect(
      within(artifacts)
        .getAllByRole('listitem')
        .map(row => row.getAttribute('data-artifact-name'))
    ).toEqual(['custom-sdk-result.json', 'audit-log.txt'])
    expect(click).toHaveBeenCalled()
  })

  it('deletes artifacts through the run-scoped admin URL when runId is provided', async () => {
    mockGetRecipe.mockResolvedValue({
      apiVersion: 'clerum.io/v1alpha1',
      kind: 'WorkflowRecipe',
      metadata: { name: 'test-recipe-abcd1234', namespace: 'sandbox-recipes' },
      status: {
        phase: 'active',
        workflowExecution: { phase: 'completed' },
        steps: [{ id: 'emit', phase: 'completed' }],
        artifacts: [
          {
            name: 'custom-sdk-result.json',
            format: 'json',
            sizeBytes: 42,
            createdAt: '2026-05-06T00:00:00.000Z',
          },
        ],
      },
    } as unknown as Awaited<ReturnType<typeof getRecipe>>)

    render(<RecipeStatusContent {...DEFAULT_PROPS} runId="ABCD1234-aaaa-bbbb-cccc-dddddddddddd" />)
    await screen.findByText('custom-sdk-result.json')

    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for artifact custom-sdk-result.json' })
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    expect(mockDeleteWorkflowRunArtifact).not.toHaveBeenCalled()
    expect(await screen.findByRole('alertdialog', { name: 'Delete Artifact' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() =>
      expect(mockDeleteWorkflowRunArtifact).toHaveBeenCalledWith(
        'sandbox-recipes',
        'test-recipe',
        'ABCD1234-aaaa-bbbb-cccc-dddddddddddd',
        'custom-sdk-result.json'
      )
    )
  })

  it('clears all artifacts through the run-scoped admin URL when runId is provided', async () => {
    mockGetRecipe.mockResolvedValue({
      apiVersion: 'clerum.io/v1alpha1',
      kind: 'WorkflowRecipe',
      metadata: { name: 'test-recipe-abcd1234', namespace: 'sandbox-recipes' },
      status: {
        phase: 'active',
        workflowExecution: { phase: 'completed' },
        steps: [{ id: 'emit', phase: 'completed' }],
        artifacts: [
          {
            name: 'custom-sdk-result.json',
            format: 'json',
            sizeBytes: 42,
            createdAt: '2026-05-06T00:00:00.000Z',
          },
        ],
      },
    } as unknown as Awaited<ReturnType<typeof getRecipe>>)

    render(<RecipeStatusContent {...DEFAULT_PROPS} runId="ABCD1234-aaaa-bbbb-cccc-dddddddddddd" />)
    await screen.findByText('custom-sdk-result.json')

    fireEvent.click(screen.getByText('Clear All'))
    expect(mockDeleteWorkflowRunArtifacts).not.toHaveBeenCalled()
    expect(
      await screen.findByRole('alertdialog', { name: 'Delete All Artifacts' })
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete all' }))

    await waitFor(() =>
      expect(mockDeleteWorkflowRunArtifacts).toHaveBeenCalledWith(
        'sandbox-recipes',
        'test-recipe',
        'ABCD1234-aaaa-bbbb-cccc-dddddddddddd'
      )
    )
  })
})

// ─── Declared step count from spec.steps[] ──────────────────────────────────
//
// Regression: the progress bar used to read the runtime status.steps[]
// (incrementally populated as steps execute) for its denominator, so a
// 5-step workflow with 1 step in flight rendered "Steps (1)" until more
// runtime entries arrived. Now the canonical list comes from spec.steps[]
// so the count is stable across the run.
describe('RecipeStatusContent — declared step count', () => {
  const RECIPE_WITH_SPEC = {
    apiVersion: 'clerum.io/v1alpha1',
    kind: 'WorkflowRecipe',
    metadata: { name: 'test-recipe', namespace: 'sandbox-recipes' },
    spec: {
      steps: [
        { id: 'research', instruction: '…' },
        { id: 'analyze', instruction: '…' },
        { id: 'generate-report', instruction: '…' },
      ],
    },
  }

  it('renders all declared steps with pending state when none have started yet', async () => {
    // mockResolvedValueOnce so this test's payload does not leak into the
    // next test (vi.clearAllMocks does not reset implementations).
    mockGetRecipe.mockResolvedValueOnce(
      RECIPE_WITH_SPEC as unknown as Awaited<ReturnType<typeof getRecipe>>
    )
    mockGetStatus.mockResolvedValue({
      phase: 'active',
      workflowExecution: { phase: 'pending' },
      // Runtime status.steps not populated yet
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Steps (3)')).toBeInTheDocument())
    expect(screen.getByText('research')).toBeInTheDocument()
    expect(screen.getByText('analyze')).toBeInTheDocument()
    expect(screen.getByText('generate-report')).toBeInTheDocument()
  })

  it('keeps Steps (3) when only 1 of 3 declared steps has runtime state', async () => {
    mockGetRecipe.mockResolvedValueOnce(
      RECIPE_WITH_SPEC as unknown as Awaited<ReturnType<typeof getRecipe>>
    )
    mockGetStatus.mockResolvedValue({
      phase: 'active',
      workflowExecution: { phase: 'running' },
      steps: [{ id: 'research', phase: 'running' }],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Steps (3)')).toBeInTheDocument())
    expect(screen.getByText(/Progress: 0\/3 steps/)).toBeInTheDocument()
  })

  it('falls back to runtime steps when spec.steps fetch returns no spec', async () => {
    // Default `getRecipe` mock resolves to {} → no spec.steps → use runtime.
    mockGetStatus.mockResolvedValue({
      phase: 'active',
      workflowExecution: { phase: 'running' },
      steps: [{ id: 's1', phase: 'completed' }],
    })
    render(<RecipeStatusContent {...DEFAULT_PROPS} />)
    await waitFor(() => expect(screen.getByText('Steps (1)')).toBeInTheDocument())
  })
})
