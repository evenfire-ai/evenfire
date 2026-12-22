import React from 'react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { listHostSecrets } from '../../../control-api/src/routes/admin/hostSecrets'
import HostDetailsPage from '../../app/hosts/[name]/page'
import * as api from '../../lib/api'
import { materializeHostResource } from '../../test/fixtures/contextResource'
import { buildGuardrailDetailScenario } from '../../test/fixtures/guardrailProducer'
import { ToastProvider } from '../Toast'

vi.mock('../../../control-api/src/config', () => ({
  config: { hostSecretLabelKey: 'clerum.io/host-secret', hostSecretLabelValue: 'true' },
}))

const replaceMock = vi.fn()
const pushMock = vi.fn()
let mockParams: { name: string; tab?: string } = { name: 'foo' }

vi.mock('next/navigation', () => ({
  useParams: () => mockParams,
  usePathname: () => '/agents/foo',
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('../AuthContext', () => ({
  useAuth: () => ({ logout: vi.fn() }),
}))

vi.mock('../Sidebar', () => ({
  Sidebar: () => <aside data-testid="sidebar" />,
}))

vi.mock('../HostIdentityTab', () => ({
  HostIdentityTab: ({ hostName }: { hostName: string }) => (
    <div data-testid="identity-tab">Identity editor for {hostName}</div>
  ),
}))

vi.mock('../HostAccessTab', () => ({
  HostAccessTab: ({ hostName }: { hostName: string }) => (
    <div data-testid="access-tab">Access editor for {hostName}</div>
  ),
}))

vi.mock('../../lib/api', () => ({
  apiGet: vi.fn(),
  apiSend: vi.fn(),
  getAdminTeamAgents: vi.fn(),
  getAdminUserAgents: vi.fn(),
  getAgentTeams: vi.fn(),
  getAgentUsers: vi.fn(),
  getHost: vi.fn(),
  getHostDetailBundle: vi.fn(),
  getMcpServers: vi.fn(),
  getLlmModels: vi.fn().mockResolvedValue({ rows: [] }),
  isSilentApiError: vi.fn().mockReturnValue(false),
  updateAdminTeamAgents: vi.fn(),
  updateAdminUserAgents: vi.fn(),
  updateContext: vi.fn(),
}))

const baseSpec = {
  approval: { tools: { shell_exec: true } },
  channels: [],
  contextRef: 'ctx',
  host: 'foo-display',
  model: { name: 'gpt-5.4-mini', provider: 'openai' },
  secretRef: 'openai-secret',
}

type TestHost = {
  metadata: { name: string; resourceVersion?: string }
  spec: Record<string, unknown>
  status?: Record<string, unknown>
}

// The version the edit form is BUILT FROM (the loadData read).
const formLoadHost: TestHost = {
  metadata: { name: 'foo', resourceVersion: 'rv-form-load' },
  spec: { ...baseSpec },
}

// A NEWER version returned by saveHost's pre-save re-fetch — proves the PUT
// carries the form-load version, not the re-fetch one (AP-6: the guard must
// cover the whole human edit window).
const refetchedHost: TestHost = {
  metadata: { name: 'foo', resourceVersion: 'rv-refetch' },
  spec: { ...baseSpec },
}

const modelCatalogRows = [
  {
    id: 'openai-gpt-5-4-mini',
    provider: 'openai',
    model: 'gpt-5.4-mini',
    vendor: 'OpenAI',
    display_name: null,
    context_window_tokens: 400000,
    enabled: true,
    source: 'manual' as const,
    stale: false,
    created_at: '',
    updated_at: '',
  },
  {
    id: 'openai-gpt-5-4',
    provider: 'openai',
    model: 'gpt-5.4',
    vendor: 'OpenAI',
    display_name: null,
    context_window_tokens: 400000,
    enabled: true,
    source: 'manual' as const,
    stale: false,
    created_at: '',
    updated_at: '',
  },
  {
    id: 'openai-gpt-4-1',
    provider: 'openai',
    model: 'gpt-4.1',
    vendor: 'OpenAI',
    display_name: null,
    context_window_tokens: 1047576,
    enabled: true,
    source: 'manual' as const,
    stale: false,
    created_at: '',
    updated_at: '',
  },
]

const defaultSecretResources = [
  { name: 'openai-secret', keys: ['openai-api-key'] },
  { name: 'anthropic-secret', keys: ['claude-api-key'] },
]

function detailBundle(bundleHost: TestHost, secrets = defaultSecretResources) {
  return {
    host: bundleHost,
    contexts: [{ metadata: { name: 'ctx' }, spec: { contextId: 'ctx', mcpServers: [] } }],
    secrets,
    users: [],
    teams: [],
    agentUsers: [],
    agentTeams: [],
  }
}

function produceHostSecretResources(name: string, keys: string[]) {
  return listHostSecrets({
    listSecrets: async () => [
      {
        metadata: {
          name,
          labels: {
            'clerum.io/host-secret': 'true',
          },
        },
        keys,
      },
    ],
  } as Parameters<typeof listHostSecrets>[0])
}

function setupApiMocks(
  bundleHost: TestHost,
  refetchHost: TestHost = bundleHost,
  secrets = defaultSecretResources
) {
  ;(api.getHostDetailBundle as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    ...detailBundle(bundleHost, secrets),
  })
  ;(api.getHost as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(refetchHost)
  ;(api.apiSend as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({})
}

function render(children: ReactNode) {
  return rtlRender(<ToastProvider>{children}</ToastProvider>)
}

function navigateToTab(view: ReturnType<typeof rtlRender>, tab: 'overview' | 'model'): void {
  mockParams = tab === 'overview' ? { name: 'foo' } : { name: 'foo', tab }
  view.rerender(
    <ToastProvider>
      <HostDetailsPage />
    </ToastProvider>
  )
}

async function openOverviewEdit() {
  const overviewEditButton = await screen.findByRole('button', { name: 'Edit agent name' })
  await waitFor(() => expect(overviewEditButton).toBeEnabled())
  fireEvent.click(overviewEditButton)
  fireEvent.change(screen.getByLabelText('Agent name'), {
    target: { value: 'updated-display-name' },
  })
}

function findHostPutPayload(): Record<string, unknown> {
  const call = (api.apiSend as unknown as ReturnType<typeof vi.fn>).mock.calls.find(
    args => args[0] === 'PUT' && args[1] === '/api/v1/admin/hosts/foo'
  )
  expect(call).toBeDefined()
  return call![2] as Record<string, unknown>
}

function configureModelCatalog() {
  vi.mocked(api.getLlmModels).mockResolvedValue({ rows: modelCatalogRows })
}

// Shape produced by lib/api formatApiError for the facade's AP-6 response
// body {error:'conflict', reason:'resource_changed'}.
function makeConflictError(): Error {
  return Object.assign(new Error('409 Conflict - conflict'), {
    status: 409,
    code: 'conflict',
  })
}

afterEach(() => {
  cleanup()
})

describe('HostDetailsPage AP-6 save conflict handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockParams = { name: 'foo' }
  })

  it('saves agent type in both directions using the refreshed version', async () => {
    mockParams = { name: 'foo', tab: 'advanced' }
    const initial = { ...formLoadHost, spec: { ...baseSpec, lifecycle: { stateless: true } } }
    setupApiMocks(initial)
    render(<HostDetailsPage />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Agent type' }))
    const select = await screen.findByLabelText('Agent type')
    await waitFor(() => expect(select).toHaveValue('stateless'))
    const save = screen.getByRole('button', { name: 'Save' })
    for (const [type, version, nextVersion] of [
      ['stateful', 'rv-form-load', 'rv-two'],
      ['stateless', 'rv-two', 'rv-three'],
    ]) {
      const spec = { ...baseSpec, lifecycle: { stateless: type === 'stateless' } }
      setupApiMocks(
        { metadata: { name: 'foo', resourceVersion: nextVersion }, spec },
        refetchedHost
      )
      fireEvent.change(select, { target: { value: type } })
      expect(save).toBeEnabled()
      fireEvent.click(save)
      await waitFor(() =>
        expect(api.apiSend).toHaveBeenLastCalledWith('PUT', '/api/v1/admin/hosts/foo', {
          metadata: { resourceVersion: version },
          spec,
        })
      )
      await waitFor(() => expect(select).toBeEnabled())
      expect(save).toBeDisabled()
      expect(select).toHaveValue(type)
    }
  })

  it('retains the agent type draft on conflict', async () => {
    mockParams = { name: 'foo', tab: 'advanced' }
    setupApiMocks(formLoadHost)
    vi.mocked(api.apiSend).mockRejectedValueOnce(makeConflictError())
    render(<HostDetailsPage />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Agent type' }))
    const select = await screen.findByLabelText('Agent type')
    fireEvent.change(select, { target: { value: 'stateless' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/This agent changed since/)).toBeInTheDocument()
    expect(select).toHaveValue('stateless')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('sends the resourceVersion captured at form load, not the pre-save re-fetch version', async () => {
    setupApiMocks(formLoadHost, refetchedHost)
    render(<HostDetailsPage />)
    await openOverviewEdit()

    fireEvent.click(screen.getByRole('button', { name: 'Save agent name' }))
    await waitFor(() =>
      expect(api.apiSend).toHaveBeenCalledWith('PUT', '/api/v1/admin/hosts/foo', expect.any(Object))
    )
    const payload = findHostPutPayload() as { metadata?: { resourceVersion?: string } }
    expect(payload.metadata?.resourceVersion).toBe('rv-form-load')
  })

  it('PUTs once, with the form-load version, when the form-load read carried one (Overview partner)', async () => {
    setupApiMocks(formLoadHost, refetchedHost)
    render(<HostDetailsPage />)
    await openOverviewEdit()

    fireEvent.click(screen.getByRole('button', { name: 'Save agent name' }))

    expect(await screen.findByText('Agent configuration saved.')).toBeInTheDocument()
    const puts = (api.apiSend as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      args => args[0] === 'PUT' && args[1] === '/api/v1/admin/hosts/foo'
    )
    expect(puts).toHaveLength(1)
    expect(
      (puts[0][2] as { metadata?: { resourceVersion?: string } }).metadata?.resourceVersion
    ).toBe('rv-form-load')
    expect(screen.queryByText('Reload the page to save')).not.toBeInTheDocument()
  })

  // Each older save, given a form-load read with no resourceVersion (M4). The
  // fake control-api never produces one, so this file's mocked api does; the
  // real failed-first-load path is in HostDetailsPage.olderSaves.test.tsx.
  // Overview and Model have that real path. The guardrails save has none (with
  // no Host read there is no hook to remove), so its case is guard hardening:
  // it only checks the guard against this hand-written read.
  const NO_VERSION_SAVES = [
    {
      kind: 'Overview',
      press: async () => {
        setupApiMocks({ metadata: { name: 'foo' }, spec: { ...baseSpec } })
        render(<HostDetailsPage />)
        await openOverviewEdit()
        fireEvent.click(screen.getByRole('button', { name: 'Save agent name' }))
      },
      savedText: 'Agent configuration saved.',
      stillOpen: () => screen.getByRole('button', { name: 'Save agent name' }),
    },
    {
      kind: 'Model',
      press: async () => {
        configureModelCatalog()
        setupApiMocks({ metadata: { name: 'foo' }, spec: { ...baseSpec } })
        const view = render(<HostDetailsPage />)
        navigateToTab(view, 'model')
        await screen.findByText('Current model')
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
        fireEvent.click(screen.getByLabelText('Current model', { selector: '#llm-primary-model' }))
        fireEvent.click(await screen.findByRole('option', { name: 'gpt-5.4' }))
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      },
      savedText: 'Model configuration saved.',
      stillOpen: () => screen.getByRole('button', { name: 'Save' }),
    },
    {
      kind: 'Guardrails',
      press: async () => {
        const [scenarioHost] = buildGuardrailDetailScenario('sample-hook', 'foo').hosts.items
        setupApiMocks({
          metadata: { name: 'foo' },
          spec: { ...baseSpec, guardrails: scenarioHost.spec?.guardrails },
        })
        mockParams = { name: 'foo', tab: 'advanced' }
        render(<HostDetailsPage />)
        fireEvent.click(await screen.findByRole('button', { name: 'Actions for sample-hook' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from Pre-call' }))
        fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
      },
      savedText: null,
      stillOpen: null,
      guardHardening: true,
    },
  ]

  async function refusedWithoutPut({
    press,
    savedText,
    stillOpen,
  }: (typeof NO_VERSION_SAVES)[number]): Promise<void> {
    await press()

    // The refusal is the save's own: it ran, and it sent nothing.
    expect(await screen.findByText('Reload the page to save')).toBeInTheDocument()
    expect(
      (api.apiSend as unknown as ReturnType<typeof vi.fn>).mock.calls.some(
        args => args[0] === 'PUT' && args[1] === '/api/v1/admin/hosts/foo'
      ),
      'a Host PUT was sent'
    ).toBe(false)
    if (savedText) expect(screen.queryByText(savedText)).not.toBeInTheDocument()
    // The form stays open so the operator's draft is kept.
    if (stillOpen) expect(stillOpen()).toBeInTheDocument()
  }

  it.each(NO_VERSION_SAVES.filter(save => !('guardHardening' in save)))(
    'a $kind save does not PUT and asks to reload when the form-load read carried no resourceVersion',
    refusedWithoutPut
  )

  it.each(NO_VERSION_SAVES.filter(save => 'guardHardening' in save))(
    'guard hardening: a $kind save does not PUT and asks to reload when the form-load read carried no resourceVersion',
    refusedWithoutPut
  )

  it('renders the both-causes conflict banner on 409, keeps the edit form open, and shows no success toast', async () => {
    setupApiMocks(formLoadHost, refetchedHost)
    ;(api.apiSend as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(makeConflictError())
    render(<HostDetailsPage />)
    await openOverviewEdit()

    fireEvent.click(screen.getByRole('button', { name: 'Save agent name' }))

    // The resourceVersion precondition is whole-object, so a 409 cannot tell a
    // human edit apart from the agent's own lifecycle tick. The banner must
    // cover BOTH causes truthfully rather than asserting "someone else edited".
    expect(
      await screen.findByText(
        "This agent changed since you opened the form (another edit, or the agent's own lifecycle state updated). Reload to see the latest, then re-apply your change."
      )
    ).toBeInTheDocument()
    // It must NOT overclaim the human-edit cause.
    expect(screen.queryByText(/modified by someone else/i)).not.toBeInTheDocument()
    // No silent success…
    expect(screen.queryByText('Agent configuration saved.')).not.toBeInTheDocument()
    // …and the edit form stays open so the operator's draft is preserved.
    expect(screen.getByRole('button', { name: 'Save agent name' })).toBeInTheDocument()
  })

  it('recovers after a 409: reloading then re-applying the same save succeeds and clears the banner', async () => {
    setupApiMocks(formLoadHost, refetchedHost)
    const apiSendMock = api.apiSend as unknown as ReturnType<typeof vi.fn>
    // First save conflicts (lifecycle tick or concurrent edit); the retry — the
    // operator's re-applied change after a reload — succeeds.
    apiSendMock.mockRejectedValueOnce(makeConflictError()).mockResolvedValue({})
    render(<HostDetailsPage />)
    await openOverviewEdit()

    fireEvent.click(screen.getByRole('button', { name: 'Save agent name' }))
    expect(
      await screen.findByText(
        "This agent changed since you opened the form (another edit, or the agent's own lifecycle state updated). Reload to see the latest, then re-apply your change."
      )
    ).toBeInTheDocument()
    // Draft survives: the form is still in edit mode after the conflict.
    expect(screen.getByRole('button', { name: 'Save agent name' })).toBeInTheDocument()

    // Re-apply the change (the reload+re-apply recovery the banner instructs).
    fireEvent.click(screen.getByRole('button', { name: 'Save agent name' }))

    // The retry succeeds: success toast shows and the conflict banner is gone.
    expect(await screen.findByText('Agent configuration saved.')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.queryByText(/lifecycle state updated/i)).not.toBeInTheDocument()
    )
    expect(apiSendMock).toHaveBeenCalledTimes(2)
  })

  it('keeps the non-conflict error path intact (generic message, form stays open)', async () => {
    setupApiMocks(formLoadHost, refetchedHost)
    ;(api.apiSend as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'))
    render(<HostDetailsPage />)
    await openOverviewEdit()

    fireEvent.click(screen.getByRole('button', { name: 'Save agent name' }))

    expect(await screen.findByText('boom')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save agent name' })).toBeInTheDocument()
  })
})

describe('HostDetailsPage current model and credential flow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockParams = { name: 'foo' }
    vi.mocked(api.getLlmModels).mockResolvedValue({ rows: [] })
    setupApiMocks(formLoadHost, refetchedHost)
  })

  it('navigates from the model editor pencil to the full-screen secret editor without saving the Host', async () => {
    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    expect(await screen.findByText('Current model')).toBeInTheDocument()
    // No pencil on the read-only summary — editing affordances live in the dialog.
    expect(
      screen.queryByRole('button', { name: 'Edit LLM Secret credentials' })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit model & credentials' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit LLM Secret credentials' }))

    // The secret editor is a full-screen route; `from` returns to this tab.
    expect(pushMock).toHaveBeenCalledWith(
      '/secrets/llm/openai-secret/edit?from=%2Fagents%2Ffoo%2Fmodel'
    )
    // Nothing is written to the Host by opening the secret editor.
    expect(
      (api.apiSend as unknown as ReturnType<typeof vi.fn>).mock.calls.some(
        args => args[0] === 'PUT' && args[1] === '/api/v1/admin/hosts/foo'
      )
    ).toBe(false)
  })

  it('opens the model configuration editor separately from credential editing', async () => {
    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    expect(await screen.findByText('Current model')).toBeInTheDocument()
    // Summary = static display: shows the linked secret, no dropdown button, no pencil.
    expect(screen.getByText('openai-secret')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'LLM Secret' })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Edit LLM Secret credentials' })
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    const dialog = await screen.findByRole('dialog', { name: 'Edit model & credentials' })
    // Compact default shell: the 35rem content stack (.cu-form-stack--wide)
    // fills the base 34rem dialog edge to edge — no large-size dead space.
    expect(dialog).not.toHaveClass('eft-dialog--large')
    expect(dialog).not.toHaveClass('cu-model-creds-dialog')
    expect(dialog).toHaveClass('eft-dialog')
    expect(within(dialog).getByRole('region', { name: 'LLM configuration' })).toBeInTheDocument()
    // The credential picker lives INSIDE the editor and is the enabled way to
    // change the linked LLM Secret (the summary picker stays read-only).
    expect(within(dialog).getByLabelText('LLM Secret')).toBeEnabled()
    expect(
      within(dialog).getByRole('button', { name: 'Edit LLM Secret credentials' })
    ).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Update secret' })).not.toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(api.apiSend).toHaveBeenCalledWith('PUT', '/api/v1/admin/hosts/foo', expect.any(Object))
    )
    const payload = findHostPutPayload() as { spec: Record<string, unknown> }
    expect(payload.spec.model).toEqual(baseSpec.model)
    expect(payload.spec.secretRef).toBe('openai-secret')
    expect(await screen.findByText('Model configuration saved.')).toBeInTheDocument()
  })

  it('cancels model changes, reloads the Host, and restores authoritative server state', async () => {
    configureModelCatalog()
    const authoritativeHost: TestHost = {
      metadata: { name: 'foo', resourceVersion: 'rv-authoritative-cancel' },
      spec: {
        ...baseSpec,
        model: { name: 'gpt-4.1', provider: 'openai' },
      },
    }
    vi.mocked(api.getHostDetailBundle)
      .mockResolvedValueOnce(detailBundle(formLoadHost))
      .mockResolvedValue(detailBundle(authoritativeHost))

    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    await screen.findByText('Current model')

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByLabelText('Current model', { selector: '#llm-primary-model' }))
    fireEvent.click(await screen.findByRole('option', { name: 'gpt-5.4' }))
    expect(
      screen.getByLabelText('Current model', { selector: '#llm-primary-model' })
    ).toHaveTextContent('gpt-5.4')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(await screen.findByText('gpt-4.1')).toBeInTheDocument()
    await waitFor(() => expect(api.getHostDetailBundle).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
    expect(
      (api.apiSend as unknown as ReturnType<typeof vi.fn>).mock.calls.some(
        args => args[0] === 'PUT' && args[1] === '/api/v1/admin/hosts/foo'
      )
    ).toBe(false)
  })

  it('keeps the model draft and displays the error when the Host save fails', async () => {
    configureModelCatalog()
    const formSpec = {
      ...baseSpec,
      description: 'Preserve this unrelated field',
      channels: ['slack'],
      approval: { tools: { shell_exec: true, web_search: false } },
      workflowControl: { scopes: ['chat'] },
      customField: { keep: true },
    }
    const formHost: TestHost = {
      metadata: { name: 'foo', resourceVersion: 'rv-model-form' },
      spec: formSpec,
    }
    setupApiMocks(formHost, formHost)
    ;(api.apiSend as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('model save failed')
    )

    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    await screen.findByText('Current model')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByLabelText('Current model', { selector: '#llm-primary-model' }))
    fireEvent.click(await screen.findByRole('option', { name: 'gpt-5.4' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('model save failed')).toBeInTheDocument()
    expect(
      screen.getByLabelText('Current model', { selector: '#llm-primary-model' })
    ).toHaveTextContent('gpt-5.4')
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(screen.queryByText('Model configuration saved.')).not.toBeInTheDocument()

    const payload = findHostPutPayload() as {
      metadata?: { resourceVersion?: string }
      spec: Record<string, unknown>
    }
    expect(payload.metadata?.resourceVersion).toBe('rv-model-form')
    expect(payload.spec).toMatchObject({
      description: 'Preserve this unrelated field',
      channels: ['slack'],
      approval: { tools: { shell_exec: true, web_search: false } },
      workflowControl: { scopes: ['chat'] },
      customField: { keep: true },
      model: { provider: 'openai', name: 'gpt-5.4' },
      secretRef: 'openai-secret',
    })
  })

  it('renders the authoritative Host state after a successful model save', async () => {
    configureModelCatalog()
    const formSpec = {
      ...baseSpec,
      description: 'Keep this description',
      channels: ['telegram'],
      approval: { tools: { shell_exec: true } },
      lifecycle: { stateless: false },
      customField: 'keep-me',
    }
    const formHost: TestHost = {
      metadata: { name: 'foo', resourceVersion: 'rv-model-form' },
      spec: formSpec,
    }
    const preSaveHost: TestHost = {
      metadata: { name: 'foo', resourceVersion: 'rv-model-refetch' },
      spec: formSpec,
    }
    const authoritativeHost: TestHost = {
      metadata: { name: 'foo', resourceVersion: 'rv-model-after-save' },
      spec: {
        ...formSpec,
        // The refresh is authoritative even if the server normalizes the
        // selected model or another writer changes it during the save.
        model: { provider: 'openai', name: 'gpt-4.1' },
      },
    }
    setupApiMocks(formHost, preSaveHost)
    vi.mocked(api.getHostDetailBundle)
      .mockResolvedValueOnce(detailBundle(formHost))
      .mockResolvedValue(detailBundle(authoritativeHost))

    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    await screen.findByText('Current model')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByLabelText('Current model', { selector: '#llm-primary-model' }))
    fireEvent.click(await screen.findByRole('option', { name: 'gpt-5.4' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Model configuration saved.')).toBeInTheDocument()
    expect(await screen.findByText('gpt-4.1')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()

    const payload = findHostPutPayload() as {
      metadata?: { resourceVersion?: string }
      spec: Record<string, unknown>
    }
    expect(payload.metadata?.resourceVersion).toBe('rv-model-form')
    expect(payload.spec).toMatchObject({
      description: 'Keep this description',
      channels: ['telegram'],
      approval: { tools: { shell_exec: true } },
      lifecycle: { stateless: false },
      customField: 'keep-me',
      model: { provider: 'openai', name: 'gpt-5.4' },
      secretRef: 'openai-secret',
    })
    expect(api.getHost).toHaveBeenCalledWith('foo', { signal: expect.any(AbortSignal) })
    expect(api.getHostDetailBundle).toHaveBeenCalledTimes(2)
  })

  it('still navigates to the secret editor when the Host policy references an extra slot', async () => {
    // The retirement guard for a fallback credentialSlot lives in the
    // full-screen secret editor (it scans Hosts); the pencil itself must never
    // pre-block navigation. The blocking journey is covered by the
    // secrets/llm/[name]/edit page suite.
    const fallbackSlot = 'claude-api-key-fb1'
    const hostWithFallback = materializeHostResource(
      {
        metadata: { name: 'foo' },
        spec: {
          ...baseSpec,
          llmPolicy: {
            fallbacks: [
              {
                provider: 'claude',
                model: 'claude-sonnet-4-6',
                credentialSlot: fallbackSlot,
              },
            ],
          },
        },
      },
      { metadata: { resourceVersion: 'rv-fallback-policy' } }
    )
    setupApiMocks(hostWithFallback, hostWithFallback, [
      { name: 'openai-secret', keys: ['openai-api-key', fallbackSlot] },
      { name: 'anthropic-secret', keys: ['claude-api-key'] },
    ])

    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    await screen.findByText('Current model')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const editorDialog = await screen.findByRole('dialog', { name: 'Edit model & credentials' })
    const pencil = within(editorDialog).getByRole('button', {
      name: 'Edit LLM Secret credentials',
    })
    expect(pencil).toBeEnabled()
    fireEvent.click(pencil)

    expect(pushMock).toHaveBeenCalledWith(
      '/secrets/llm/openai-secret/edit?from=%2Fagents%2Ffoo%2Fmodel'
    )
  })

  it('changes the linked LLM Secret from the inline credentials dropdown', async () => {
    setupApiMocks(formLoadHost, refetchedHost, [
      { name: 'openai-secret', keys: ['openai-api-key'] },
      { name: 'openai-secret-b', keys: ['openai-api-key'] },
    ])
    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    await screen.findByText('Current model')
    // The summary is a static display; the editor owns the change.
    expect(screen.getByText('openai-secret')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'LLM Secret' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit model & credentials' })
    const picker = within(dialog).getByRole('button', { name: 'LLM Secret' })
    expect(picker).toBeEnabled()
    fireEvent.click(picker)
    fireEvent.click(screen.getByRole('option', { name: /openai-secret-b/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(api.apiSend).toHaveBeenCalledWith('PUT', '/api/v1/admin/hosts/foo', expect.any(Object))
    )
    const payload = findHostPutPayload() as { spec: Record<string, unknown> }
    expect(payload.spec.secretRef).toBe('openai-secret-b')
    expect(payload.spec.model).toEqual(baseSpec.model)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('syncs the primary provider when the picked LLM Secret serves another provider', async () => {
    vi.mocked(api.getLlmModels).mockResolvedValue({
      rows: [
        ...modelCatalogRows,
        {
          id: 'zai-glm-5-1',
          provider: 'zai',
          model: 'glm-5.1',
          vendor: 'Z.AI',
          display_name: null,
          context_window_tokens: 128000,
          enabled: true,
          source: 'manual' as const,
          stale: false,
          created_at: '',
          updated_at: '',
        },
      ],
    })
    setupApiMocks(formLoadHost, refetchedHost, [
      { name: 'openai-secret', keys: ['openai-api-key'] },
      { name: 'zai-secret', keys: ['zai-api-key'] },
    ])
    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    await screen.findByText('Current model')

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit model & credentials' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'LLM Secret' }))
    fireEvent.click(screen.getByRole('option', { name: /zai-secret/ }))

    // Provider and current model follow the picked secret's provider.
    expect(
      screen.getByLabelText('Provider', { selector: '#llm-primary-provider' })
    ).toHaveTextContent('Z.AI')
    expect(
      screen.getByLabelText('Current model', { selector: '#llm-primary-model' })
    ).toHaveTextContent('glm-5.1')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(api.apiSend).toHaveBeenCalledWith('PUT', '/api/v1/admin/hosts/foo', expect.any(Object))
    )
    const payload = findHostPutPayload() as { spec: Record<string, unknown> }
    expect(payload.spec.model).toEqual({ provider: 'zai', name: 'glm-5.1' })
    expect(payload.spec.secretRef).toBe('zai-secret')
  })

  it('keeps the explicit provider when the picked LLM Secret has no recognized provider', async () => {
    configureModelCatalog()
    setupApiMocks(formLoadHost, refetchedHost, [
      { name: 'openai-secret', keys: ['openai-api-key'] },
      { name: 'custom-secret', keys: ['some-custom-key'] },
    ])
    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    await screen.findByText('Current model')

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit model & credentials' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'LLM Secret' }))
    fireEvent.click(screen.getByRole('option', { name: /custom-secret/ }))

    // A provider-less secret never clobbers the operator's provider/model pair.
    expect(
      screen.getByLabelText('Provider', { selector: '#llm-primary-provider' })
    ).toHaveTextContent('OpenAI')
    expect(
      screen.getByLabelText('Current model', { selector: '#llm-primary-model' })
    ).toHaveTextContent('gpt-5.4-mini')
  })

  it('preserves a Grok provider and model when selecting a provider-less Secret', async () => {
    const grokModel = { provider: 'grok-subscription', name: 'grok-4.6' }
    const brokerHost = materializeHostResource(
      {
        metadata: { name: 'foo' },
        spec: {
          host: 'foo-display',
          contextRef: 'ctx',
          secretRef: '',
          channels: [],
          model: Object.assign(grokModel, { connectionRef: 'team-grok' }),
        },
      },
      { metadata: { resourceVersion: 'rv-form-load' } }
    )
    const brokerSecretResources = await produceHostSecretResources('custom-secret', [
      'some-custom-key',
    ])
    vi.mocked(api.apiGet).mockImplementation(async path => {
      if (path.endsWith('/connections/team-grok/models')) {
        return { models: [{ model: 'grok-4.6', enabled: true, stale: false }] }
      }
      if (path.includes('/grok-subscription/connections')) {
        return {
          connections: [
            {
              connectionKey: 'team-grok',
              displayName: 'Team Grok',
              status: 'connected',
              credentialRevision: 1,
              catalogRevision: 1,
              accountFingerprint: 'account-fingerprint',
              catalogStatus: 'ready',
              catalogSyncedAt: '2026-09-01T00:00:00.000Z',
              lastRefreshAt: '2026-09-01T00:00:00.000Z',
              lastAuthAt: '2026-09-01T00:00:00.000Z',
              refreshLockHeld: false,
              defaultModel: 'grok-4.6',
            },
          ],
        }
      }
      return { rows: [] }
    })
    vi.mocked(api.getLlmModels).mockResolvedValue({
      rows: [
        {
          id: 'grok-grok-4-6',
          provider: 'grok-subscription',
          model: 'grok-4.6',
          vendor: 'xAI',
          display_name: null,
          context_window_tokens: null,
          enabled: true,
          source: 'manual',
          stale: false,
          created_at: '',
          updated_at: '',
        },
        ...modelCatalogRows,
      ],
    })
    setupApiMocks(brokerHost, brokerHost, brokerSecretResources)
    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    await screen.findByText('Current model')

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit model & credentials' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Credential' }))
    expect(
      screen
        .getByLabelText('Provider', { selector: '#llm-primary-provider' })
        .querySelector('[data-provider]')
    ).toHaveAttribute('data-provider', 'grok-subscription')
    fireEvent.click(screen.getByRole('option', { name: /custom-secret/ }))

    expect(
      screen
        .getByLabelText('Provider', { selector: '#llm-primary-provider' })
        .querySelector('[data-provider]')
    ).toHaveAttribute('data-provider', 'grok-subscription')
    expect(
      screen.getByLabelText('Current model', { selector: '#llm-primary-model' })
    ).toHaveTextContent('grok-4.6')

    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(api.apiSend).toHaveBeenCalledWith('PUT', '/api/v1/admin/hosts/foo', expect.any(Object))
    )
    const payload = findHostPutPayload() as { spec: Record<string, unknown> }
    expect(payload.spec.model).toEqual({
      provider: 'grok-subscription',
      name: 'grok-4.6',
      connectionRef: 'team-grok',
    })
  })

  it('routes the secret editor to the credential picked in the dialog, not the saved one', async () => {
    setupApiMocks(formLoadHost, refetchedHost, [
      { name: 'openai-secret', keys: ['openai-api-key'] },
      { name: 'openai-secret-b', keys: ['openai-api-key'] },
    ])
    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    await screen.findByText('Current model')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit model & credentials' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'LLM Secret' }))
    fireEvent.click(screen.getByRole('option', { name: /openai-secret-b/ }))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit LLM Secret credentials' }))

    // The draft pick — not the persisted secretRef — names the edit route, and
    // the Host itself is never written from this surface.
    expect(pushMock).toHaveBeenCalledWith(
      '/secrets/llm/openai-secret-b/edit?from=%2Fagents%2Ffoo%2Fmodel'
    )
    expect(
      (api.apiSend as unknown as ReturnType<typeof vi.fn>).mock.calls.some(
        args => args[0] === 'PUT' && args[1] === '/api/v1/admin/hosts/foo'
      )
    ).toBe(false)
  })
})

describe('HostDetailsPage cross-tab draft preservation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockParams = { name: 'foo' }
    vi.mocked(api.getLlmModels).mockResolvedValue({ rows: [] })
    setupApiMocks(formLoadHost, refetchedHost)
  })

  it('preserves an open Overview draft when model configuration is saved', async () => {
    const view = render(<HostDetailsPage />)
    await openOverviewEdit()
    fireEvent.change(screen.getByLabelText('Agent name'), {
      target: { value: 'unsaved-overview-name' },
    })

    navigateToTab(view, 'model')
    expect(await screen.findByText('Current model')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    // Keep the existing static-credentials secret. Emptying it now fails
    // closed (Codex broker chains omit secretRef; OpenAI still requires one).
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Model configuration saved.')).toBeInTheDocument()

    navigateToTab(view, 'overview')
    expect(await screen.findByDisplayValue('unsaved-overview-name')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save agent name' })).toBeInTheDocument()
  })

  it('fails closed instead of writing an unassigned Codex connectionRef', async () => {
    const { secretRef: _omit, ...specWithoutSecret } = baseSpec
    void _omit
    const codexHost: TestHost = {
      metadata: { name: 'foo', resourceVersion: 'rv-form-load' },
      spec: {
        ...specWithoutSecret,
        model: { provider: 'codex-subscription', name: 'gpt-5.1' },
      },
    }
    setupApiMocks(codexHost, codexHost)

    const view = render(<HostDetailsPage />)
    navigateToTab(view, 'model')
    expect(await screen.findByText('Current model')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    expect(screen.getByLabelText('Credential')).toBeInTheDocument()
    expect(screen.queryByText('Secret reference')).not.toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: /ChatGPT subscription/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(api.apiSend).not.toHaveBeenCalledWith(
      'PUT',
      '/api/v1/admin/hosts/foo',
      expect.objectContaining({
        spec: expect.objectContaining({
          model: expect.objectContaining({ connectionRef: 'unassigned' }),
        }),
      })
    )
  })
})
