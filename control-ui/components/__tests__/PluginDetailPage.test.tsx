import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import WorkflowRecipePage from '../../app/workflow-recipes/[namespace]/[name]/page'
import * as api from '../../lib/api'
import { ToastProvider } from '../Toast'

let mockTab = 'conditions'

vi.mock('next/navigation', () => ({
  useParams: () => ({ namespace: 'sandbox-recipes', name: 'digest', tab: mockTab }),
  usePathname: () => '/plugins/sandbox-recipes/digest',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('../AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('../DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}))

vi.mock('../RecipeStatusContent', () => ({
  GrantsReadonlyPanel: () => null,
  RecipeStatusContent: () => null,
}))

vi.mock('../../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof api>()),
  getRecipe: vi.fn(),
  getRecipePods: vi.fn(),
  getRecipeStatus: vi.fn(),
  getWorkflowRuns: vi.fn(),
}))

function renderTab(tab: string, status: api.WorkflowRecipeStatus) {
  mockTab = tab
  vi.mocked(api.getRecipe).mockResolvedValue({
    apiVersion: 'clerum.io/v1alpha1',
    kind: 'WorkflowRecipe',
    metadata: { name: 'digest', namespace: 'sandbox-recipes' },
    spec: { steps: [{ id: 's1', instruction: 'do work' }], triggers: { onDemand: {} } },
  })
  vi.mocked(api.getRecipeStatus).mockResolvedValue(status)
  vi.mocked(api.getRecipePods).mockResolvedValue({ pods: [] } as never)
  vi.mocked(api.getWorkflowRuns).mockResolvedValue({ items: [], count: 0 })
  render(
    <ToastProvider>
      <WorkflowRecipePage />
    </ToastProvider>
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('plugin detail page', () => {
  it('names the service that reports the conditions', async () => {
    renderTab('conditions', { phase: 'active' })
    expect(
      await screen.findByText(
        'Plugin-level signals reported by the plugin controller (workflow-recipes).'
      )
    ).toBeInTheDocument()
  })

  it('calls the current run a run, and its trigger a plugin', async () => {
    renderTab('runs', {
      phase: 'active',
      workflowExecution: { phase: 'running', startedAt: '2026-05-07T23:11:01.000Z' },
    })
    const row = await screen.findByRole('link', { name: 'Open current run status' })
    expect(within(row).getByText('current run')).toBeInTheDocument()
    expect(within(row).getByText('plugin')).toBeInTheDocument()
    expect(within(row).queryByText('workflow')).not.toBeInTheDocument()
  })
})
