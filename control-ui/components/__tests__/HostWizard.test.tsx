import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as api from '../../lib/api'
import {
  listCodexConnectionModels,
  listCodexSubscriptionConnections,
} from '../../lib/codexSubscription'
import {
  listGrokConnectionModels,
  listGrokSubscriptionConnections,
} from '../../lib/grokSubscription'
import {
  buildHostReferencesForContext,
  materializeContextResource,
  materializeHostResource,
} from '../../test/fixtures/contextResource'
import { buildSecretSummary } from '../../test/fixtures/secretSummary'
import { wizardDirectoryFixture } from '../../test/fixtures/wizardDirectory'
import { HostWizard } from '../HostWizard'
import { ToastProvider } from '../Toast'

const grokCapabilityState = vi.hoisted(() => ({
  enabled: true,
  capabilities: {
    providers: { 'codex-subscription': { enabled: true }, 'grok-subscription': { enabled: true } },
  },
  // When set, the enabled probe fails with this error and offers this retry.
  error: null as Error | null,
  retry: vi.fn(),
}))

vi.mock('../../lib/hooks/useSubscriptionCapabilities', () => ({
  useSubscriptionCapabilities: (options?: { enabled?: boolean }) => {
    grokCapabilityState.capabilities.providers['grok-subscription'].enabled =
      grokCapabilityState.enabled
    if (grokCapabilityState.error && options?.enabled) {
      return {
        capabilities: null,
        loading: false,
        error: grokCapabilityState.error,
        retry: grokCapabilityState.retry,
      }
    }
    return {
      capabilities: grokCapabilityState.capabilities,
      loading: false,
      error: null,
      retry: vi.fn(),
    }
  },
}))

/**
 * Tests for the HostWizard refactor that closes an authorization gap: admins
 * could create agents without selecting any user in the "Access" step
 * (labeled "optional"), which silently left them unusable by everyone. The
 * fix adds:
 *
 *   1. A visible empty-access note when selection is empty
 *   2. A non-blocking access reminder before continuing
 *   3. An atomic call to updateAgentUsers/updateAgentTeams instead of
 *      the N×(GET+PUT) loop that was prone to race conditions
 *   4. Visible error surfacing when loadDirectory fails (was silently swallowed)
 *
 * These tests lock the new behavior so it cannot regress.
 */

vi.mock('../../lib/grokSubscription', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/grokSubscription')>()
  return {
    ...actual,
    listGrokSubscriptionConnections: vi.fn().mockRejectedValue({ status: 404 }),
    listGrokConnectionModels: vi.fn().mockResolvedValue([]),
  }
})

vi.mock('../../lib/codexSubscription', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/codexSubscription')>()
  return {
    ...actual,
    listCodexSubscriptionConnections: vi.fn().mockResolvedValue([
      {
        connectionKey: 'codex-aaa',
        displayName: 'Team A',
        status: 'connected',
        defaultModel: 'gpt-5.1',
        credentialRevision: 1,
        catalogRevision: 1,
        accountFingerprint: 'fp',
        catalogStatus: 'ready',
        catalogSyncedAt: '2026-08-20T00:00:00.000Z',
        lastRefreshAt: '2026-08-20T00:00:00.000Z',
        lastAuthAt: '2026-08-20T00:00:00.000Z',
        refreshLockHeld: false,
      },
    ]),
    listCodexConnectionModels: vi
      .fn()
      .mockResolvedValue([{ model: 'gpt-5.1', enabled: true, stale: false }]),
  }
})

// Mock lib/api BEFORE importing the component. vi.mock is hoisted.
vi.mock('../../lib/api', () => ({
  apiSend: vi.fn().mockResolvedValue({}),
  getAdminUsers: vi.fn().mockResolvedValue({
    items: [
      { id: 'user-a', email: 'alice@example.com', name: 'Alice', displayName: null },
      { id: 'user-b', email: 'bob@example.com', name: 'Bob', displayName: null },
    ],
  }),
  getAdminTeamMembers: vi.fn().mockResolvedValue({ items: [] }),
  getAdminTeams: vi.fn().mockResolvedValue({
    items: [{ id: 'team-1', name: 'Engineering', memberCount: 0 }],
  }),
  updateAgentUsers: vi.fn().mockResolvedValue({ agentName: '', userIds: [] }),
  updateAgentTeams: vi.fn().mockResolvedValue({ agentName: '', teamIds: [] }),
  // The model picker now loads the operator allowlist via useLlmAllowedModels.
  getLlmModels: vi.fn().mockResolvedValue({
    rows: [
      {
        id: 'm1',
        provider: 'openai',
        model: 'gpt-5.4-mini',
        vendor: 'OpenAI',
        display_name: null,
        context_window_tokens: null,
        enabled: true,
        created_at: '',
        updated_at: '',
      },
      {
        id: 'm2',
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        vendor: 'Anthropic',
        display_name: null,
        context_window_tokens: null,
        enabled: true,
        created_at: '',
        updated_at: '',
      },
      {
        id: 'm3',
        provider: 'zai',
        model: 'glm-5.1',
        vendor: 'Z.AI',
        display_name: null,
        context_window_tokens: null,
        enabled: true,
        created_at: '',
        updated_at: '',
      },
      {
        id: 'm4',
        provider: 'codex-subscription',
        model: 'gpt-5.1',
        vendor: 'OpenAI',
        display_name: null,
        context_window_tokens: null,
        enabled: true,
        stale: false,
        created_at: '',
        updated_at: '',
      },
      {
        id: 'm5',
        provider: 'codex-subscription',
        model: 'old-codex',
        vendor: 'OpenAI',
        display_name: null,
        context_window_tokens: null,
        enabled: true,
        stale: true,
        created_at: '',
        updated_at: '',
      },
    ],
  }),
  isSilentApiError: vi.fn().mockReturnValue(false),
}))

// scrollIntoView is used by some step rendering and is not implemented in jsdom
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

beforeEach(() => {
  grokCapabilityState.enabled = true
  grokCapabilityState.error = null
  grokCapabilityState.retry.mockReset()
})

async function renderWizard(props?: {
  mcpServers?: Array<{
    metadata?: { name?: string; namespace?: string; annotations?: Record<string, string> }
  }>
  existingSecrets?: Array<{ name?: string; keys?: string[] }>
}) {
  const onCreated = vi.fn().mockResolvedValue(undefined)
  const onClose = vi.fn()
  const utils = render(
    <ToastProvider>
      <HostWizard
        mcpServers={props?.mcpServers ?? [{ metadata: { name: 'mcp-a' } }]}
        existingSecrets={props?.existingSecrets ?? [buildSecretSummary({ name: 'secret-a' })]}
        onCreated={onCreated}
        onClose={onClose}
      />
    </ToastProvider>
  )
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
  return { ...utils, onCreated, onClose }
}

/**
 * Walk through the setup steps filling minimal valid values, landing on Access.
 * Each step's validation is tested elsewhere — this helper is only a
 * vehicle to reach the Access step quickly.
 */
async function walkToAccessStep(opts?: { agentName?: string }) {
  const name = opts?.agentName ?? 'testagent'

  // Wait for loadDirectory to resolve (otherwise the users list is empty)
  await waitFor(() => {
    expect(api.getAdminUsers).toHaveBeenCalled()
  })

  // Step 0: Agent name
  fireEvent.change(screen.getByLabelText(/^Agent name/, { selector: 'input' }), {
    target: { value: name },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))

  // Step 1: Model & Credentials — default model is valid; reuse the secret we provided.
  // Context/connectors moved after Access (origin/dev UX). Codex subscriptions
  // appear in the same LlmSecretSelect as API-key secrets.
  fireEvent.click(screen.getByLabelText(/Use an existing LLM Secret/i))
  fireEvent.click(screen.getByRole('button', { name: /Select LLM Secret/i }))
  fireEvent.click(screen.getByRole('option', { name: /secret-a/i }))
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))

  // Teams is the initial access tab. Most existing tests select members first.
  expect(screen.getByRole('tab', { name: /Teams/i })).toHaveAttribute('aria-selected', 'true')
  fireEvent.click(screen.getByRole('tab', { name: /Members/i }))
}

function openTeamsAccessTab() {
  fireEvent.click(screen.getByRole('tab', { name: /Teams/i }))
}

/**
 * Walk to the Access step choosing "Create a new LLM Secret" so a Secret is actually
 * created (secretMode='new'). This is the vehicle the create-only/compensation
 * tests need: an already-POSTed secret that a later failure must roll back. The
 * new LLM Secret name is auto-derived from the agent name as `${slug}-llm`.
 */
async function walkToAccessStepNewSecret(opts?: { agentName?: string }) {
  const name = opts?.agentName ?? 'newsecretagent'

  await waitFor(() => {
    expect(api.getAdminUsers).toHaveBeenCalled()
  })

  // Step 0: Agent name
  fireEvent.change(screen.getByLabelText(/^Agent name/, { selector: 'input' }), {
    target: { value: name },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))

  // Step 1: New LLM Secret → make the OpenAI primary usable; its internal name auto-derives.
  // (dev's wizard renamed the "New credential" toggle to the "Create a new LLM Secret"
  // secretMode radio — the create-only seam it drives is unchanged.)
  fireEvent.click(screen.getByLabelText(/Create a new LLM Secret/i))
  fireEvent.change(screen.getByLabelText(/OpenAI API key/i), { target: { value: 'sk-openai' } })
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled()
  })
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))

  // Now at the "Access" step.
}

function continueToConnectorsStep() {
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
}

function submitFromConnectorsStep() {
  fireEvent.click(screen.getByRole('button', { name: /Create Agent/i }))
}

/**
 * Build the exact Error object the client's fetch layer would surface for a 409,
 * derived from the REAL formatApiError (importActual, T1) — never hand-shaped —
 * so `error.status`, `error.code`, and `error.body` carry precisely what the
 * producer emits. `bodyObj` stands in for the server's JSON response body.
 */
async function build409(bodyObj: Record<string, unknown>): Promise<Error> {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  const text = JSON.stringify(bodyObj)
  const res = new Response(text, { status: 409, statusText: 'Conflict' })
  return actual.formatApiError(res, text)
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.mocked(api.apiSend).mockReset()
  vi.mocked(api.apiSend).mockResolvedValue({})
  vi.mocked(api.getAdminUsers)
    .mockReset()
    .mockResolvedValue({
      items: [
        { id: 'user-a', email: 'alice@example.com', name: 'Alice', displayName: null },
        { id: 'user-b', email: 'bob@example.com', name: 'Bob', displayName: null },
      ] as Awaited<ReturnType<typeof api.getAdminUsers>>['items'],
    })
  vi.mocked(api.getAdminTeamMembers).mockReset().mockResolvedValue({ items: [] })
  vi.mocked(api.getAdminTeams)
    .mockReset()
    .mockResolvedValue({
      items: [{ id: 'team-1', name: 'Engineering', memberCount: 0 }],
    })
})

describe('HostWizard — credential draft is projected onto the active provider domain', () => {
  it('shows every provider with complete credentials for an existing LLM Secret', async () => {
    await renderWizard({
      existingSecrets: [
        buildSecretSummary({
          name: 'shared-llm-keys',
          keys: ['openai-api-key', 'aws-access-key-id', 'aws-secret-access-key'],
        }),
      ],
    })
    await waitFor(() => expect(api.getAdminUsers).toHaveBeenCalled())

    fireEvent.change(screen.getByLabelText(/^Agent name/, { selector: 'input' }), {
      target: { value: 'testagent' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(screen.getByLabelText(/Use an existing LLM Secret/i))
    fireEvent.click(screen.getByRole('button', { name: /Select LLM Secret/i }))

    const option = screen.getByRole('option', { name: /shared-llm-keys/ })
    expect(option).toHaveTextContent(/OpenAI, Amazon Bedrock/)
  })

  it('matches the primary provider to the selected credential', async () => {
    await renderWizard({
      existingSecrets: [
        buildSecretSummary({ name: 'zai-only', keys: ['zai-api-key'] }),
        buildSecretSummary({
          name: 'anthropic-and-zai',
          keys: ['claude-api-key', 'zai-api-key'],
        }),
      ],
    })
    await waitFor(() => expect(api.getAdminUsers).toHaveBeenCalled())

    fireEvent.change(screen.getByLabelText(/^Agent name/, { selector: 'input' }), {
      target: { value: 'testagent' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    fireEvent.click(screen.getByRole('button', { name: /Select LLM Secret/i }))
    fireEvent.click(screen.getByRole('option', { name: /zai-only/i }))
    const providerField = screen.getByText('Provider', { selector: 'label' }).parentElement
    const modelField = screen.getByText('Default model', { selector: 'label' }).parentElement
    expect(providerField).toHaveTextContent('Z.AI')
    expect(modelField).toHaveTextContent('glm-5.1')

    fireEvent.click(screen.getByRole('button', { name: /zai-only/i }))
    fireEvent.click(screen.getByRole('option', { name: /anthropic-and-zai/i }))
    expect(providerField).toHaveTextContent('Anthropic')
    expect(modelField).toHaveTextContent('claude-sonnet-4-6')
  })

  it('leads with an existing LLM Secret and keeps fallback providers collapsed in create', async () => {
    await renderWizard()
    await waitFor(() => expect(api.getAdminUsers).toHaveBeenCalled())

    fireEvent.change(screen.getByLabelText(/^Agent name/, { selector: 'input' }), {
      target: { value: 'testagent' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    const existingCard = screen.getByLabelText(/Use an existing LLM Secret/i).closest('label')
    const newCard = screen.getByLabelText(/Create a new LLM Secret/i).closest('label')
    expect(existingCard).not.toBeNull()
    expect(newCard).not.toBeNull()
    expect(screen.getByLabelText(/Use an existing LLM Secret/i)).toBeChecked()
    expect(screen.getByLabelText(/Create a new LLM Secret/i)).not.toBeChecked()
    expect(screen.getByText('LLM Secret', { selector: 'strong' })).toBeInTheDocument()
    expect(existingCard?.compareDocumentPosition(newCard as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )

    const fallbackToggle = screen.getByRole('button', { name: /Fallback providers/i })
    expect(fallbackToggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Add fallback provider' })).not.toBeInTheDocument()
    fireEvent.click(fallbackToggle)
    expect(screen.getByRole('button', { name: 'Add fallback provider' })).toBeInTheDocument()
  })

  it('a Bedrock fallback key does NOT block save nor get written once the fallback is removed', async () => {
    await renderWizard()
    await waitFor(() => expect(api.getAdminUsers).toHaveBeenCalled())

    // Step 0: name.
    fireEvent.change(screen.getByLabelText(/^Agent name/, { selector: 'input' }), {
      target: { value: 'bedrock-orphan' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    // Step 1: explicitly create a new LLM Secret and make the OpenAI primary usable.
    fireEvent.click(screen.getByLabelText(/Create a new LLM Secret/i))
    fireEvent.change(screen.getByLabelText(/OpenAI API key/i), { target: { value: 'sk-openai' } })

    // Add a fallback and switch it to Bedrock (a different provider than the
    // primary), then type ONLY one of its two required keys.
    fireEvent.click(screen.getByRole('button', { name: /Fallback providers/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Add fallback provider' }))
    fireEvent.change(screen.getByLabelText('Provider', { selector: '#llm-fallback-0-provider' }), {
      target: { value: 'bedrock' },
    })
    fireEvent.change(screen.getByLabelText(/Amazon Bedrock access key ID/i), {
      target: { value: 'AKIA-half-pair' },
    })

    // While the Bedrock fallback is present, the half-pair correctly blocks.
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()

    // Remove the fallback → its keys leave the active domain. The orphaned
    // half-pair must neither block save nor get written.
    fireEvent.click(screen.getByRole('button', { name: 'Remove fallback 1' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled()
    })

    // Walk to Access, then through the final connector step and create.
    fireEvent.click(screen.getByRole('button', { name: 'Next' })) // → Access
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/secrets',
        expect.objectContaining({ stringData: { 'openai-api-key': 'sk-openai' } })
      )
    })
    const secretCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/secrets')
    const stringData = (secretCall![2] as { stringData: Record<string, string> }).stringData
    expect(stringData['aws-access-key-id']).toBeUndefined()
    expect(stringData['aws-secret-access-key']).toBeUndefined()
  })
})

describe('HostWizard — connector selection and automatic context creation', () => {
  it('moves connector selection after Access and keeps the context implementation detail hidden', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'connector-agent' })

    expect(
      screen.queryByText('Context', { selector: '.cu-agent-step-rail__title' })
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument()
    continueToConnectorsStep()

    expect(screen.getByText('Connectors', { selector: 'strong' })).toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/context-name/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Use existing context/i)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('checkbox', { name: /mcp-a/i }))
    expect(screen.getByRole('checkbox', { name: /mcp-a/i })).toBeChecked()
  })

  it('shows installed connector icons and filters without losing selections', async () => {
    await renderWizard({
      mcpServers: [
        {
          metadata: {
            name: 'arxiv',
            annotations: { 'clerum.io/catalog-id': '@evenfire/mcp-arxiv' },
          },
        },
        { metadata: { name: 'other' } },
      ],
    })
    await walkToAccessStep()
    continueToConnectorsStep()
    const group = screen.getByRole('group', { name: 'Available connectors' })
    const arxiv = screen.getByRole('checkbox', { name: /arxiv/i })
    expect(arxiv.closest('label')?.querySelector('img')).toHaveAttribute(
      'src',
      '/connector-icons/arxiv.svg'
    )
    fireEvent.click(arxiv)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connectors' }), {
      target: { value: 'other' },
    })
    expect(within(group).queryByRole('checkbox', { name: /arxiv/i })).not.toBeInTheDocument()
    expect(within(group).getByRole('checkbox', { name: /other/i })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connectors' }), {
      target: { value: 'missing' },
    })
    expect(screen.getByText('No connectors match this search.')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search connectors' }), {
      target: { value: '' },
    })
    expect(screen.getByRole('checkbox', { name: /arxiv/i })).toBeChecked()
  })

  it('writes selected connectors to the generated context before attaching it to the agent', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'connector-agent' })
    continueToConnectorsStep()
    fireEvent.click(screen.getByRole('checkbox', { name: /mcp-a/i }))
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/hosts',
        expect.objectContaining({
          spec: expect.objectContaining({
            contextRef: expect.stringMatching(/^connector-agent-[0-9]{5}$/),
          }),
        })
      )
    })

    const contextCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/contexts')
    const hostCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/hosts')
    const contextPayload = contextCall![2] as Parameters<typeof materializeContextResource>[0]
    const hostPayload = hostCall![2] as { spec: { contextRef: string } }
    const persistedContext = materializeContextResource(contextPayload)

    expect(persistedContext).toMatchObject({
      metadata: {
        name: contextPayload.metadata.name,
        namespace: 'mcp-server',
        resourceVersion: 'rv-context-read',
      },
      spec: {
        contextId: contextPayload.metadata.name,
        description: 'Connector context for agent connector-agent',
        mcpServers: ['mcp-a'],
        sharedFileSystems: [],
      },
      status: { sharedFileSystems: [] },
    })
    expect(hostPayload.spec.contextRef).toBe(contextPayload.metadata.name)
  })

  it('creates an agent-owned context with no connectors when none are selected', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'context-free-agent' })
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/contexts',
        expect.objectContaining({
          metadata: { name: expect.stringMatching(/^context-free-agent-[0-9]{5}$/) },
          spec: expect.objectContaining({ mcpServers: [] }),
        })
      )
    })

    const contextCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/contexts')
    const contextPayload = contextCall![2] as Parameters<typeof materializeContextResource>[0]
    const persistedContext = materializeContextResource(contextPayload)
    expect(persistedContext.spec.contextId).toBe(persistedContext.metadata.name)
    expect(persistedContext.spec.mcpServers).toEqual([])
    expect(persistedContext.spec.sharedFileSystems).toEqual([])

    const hostCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/hosts')
    expect((hostCall![2] as { spec: { contextRef: string } }).spec.contextRef).toBe(
      contextPayload.metadata.name
    )
  })

  it('creates a producer-shaped Context that can be referenced by two Hosts (R1-H1)', async () => {
    // Previous-head reproduction (43e0d17cc): the test only inspected a
    // hand-cast POST body. Materializing the real producer response here keeps
    // the generated Context contract explicit before checking shared references.
    await renderWizard()
    await walkToAccessStep({ agentName: 'shared-context-agent' })
    continueToConnectorsStep()
    fireEvent.click(screen.getByRole('checkbox', { name: /mcp-a/i }))
    submitFromConnectorsStep()

    await waitFor(() =>
      expect(api.apiSend).toHaveBeenCalledWith('POST', '/api/v1/admin/hosts', expect.any(Object))
    )
    const contextCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/contexts')
    const hostCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/hosts')
    expect(contextCall).toBeDefined()
    expect(hostCall).toBeDefined()

    const context = materializeContextResource(
      contextCall![2] as Parameters<typeof materializeContextResource>[0]
    )
    const createdHost = materializeHostResource(
      hostCall![2] as Parameters<typeof materializeHostResource>[0],
      { metadata: { resourceVersion: 'rv-host-created' } }
    )
    const secondHost = buildHostReferencesForContext(createdHost.spec.contextRef, ['second-agent'])[
      'second-agent'
    ]
    const twoHosts = [createdHost, secondHost]

    expect(context.spec.mcpServers).toEqual(['mcp-a'])
    expect(createdHost.spec.contextRef).toBe(context.metadata.name)
    expect(twoHosts).toHaveLength(2)
    expect(twoHosts.every(host => host.spec.contextRef === context.metadata.name)).toBe(true)
  })
})

describe("HostWizard — 'Access' empty state", () => {
  it('shows the empty-access note when no users and no teams are selected', async () => {
    await renderWizard()
    await walkToAccessStep()

    expect(screen.getByTestId('wizard-empty-access-warning')).toBeInTheDocument()
    expect(screen.getByText(/grant access later/i)).toBeInTheDocument()
  })

  it('hides the empty-access note once a user is selected', async () => {
    await renderWizard()
    await walkToAccessStep()

    expect(screen.getByTestId('wizard-empty-access-warning')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText(/alice/i))

    expect(screen.queryByTestId('wizard-empty-access-warning')).not.toBeInTheDocument()
  })

  it('hides the empty-access note once a team is selected', async () => {
    await renderWizard()
    await walkToAccessStep()

    expect(screen.getByTestId('wizard-empty-access-warning')).toBeInTheDocument()

    openTeamsAccessTab()
    fireEvent.click(screen.getByLabelText(/engineering/i))

    expect(screen.queryByTestId('wizard-empty-access-warning')).not.toBeInTheDocument()
  })
})

describe('HostWizard — inherited team access', () => {
  it('counts each member once, shows all selected teams, and preserves direct grants', async () => {
    vi.mocked(api.getAdminTeams).mockResolvedValueOnce({
      items: [
        { id: 'team-1', name: 'Engineering', memberCount: 1 },
        { id: 'team-2', name: 'Product', memberCount: 1 },
      ],
    })
    vi.mocked(api.getAdminTeamMembers).mockResolvedValue({
      items: [{ ...wizardDirectoryFixture.engineeringMembers[0], id: 'user-a' }],
    })
    await renderWizard()
    await walkToAccessStep()
    const tabs = screen.getAllByRole('tab')
    expect(tabs[0]).toHaveTextContent('Teams')
    expect(tabs[1]).toHaveTextContent('Members')
    fireEvent.click(screen.getByRole('option', { name: /alice/i }))
    openTeamsAccessTab()
    fireEvent.click(screen.getByRole('option', { name: 'Engineering' }))
    fireEvent.click(screen.getByRole('option', { name: 'Product' }))
    expect(screen.getByRole('tab', { name: /Members\s*1/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: /Members/i }))
    const alice = screen.getByRole('option', {
      name: /alice.*Access via Engineering.*Access via Product/i,
    })
    expect(alice).toHaveAttribute('aria-selected', 'true')
    expect(alice).toHaveAttribute('aria-disabled', 'true')
    openTeamsAccessTab()
    fireEvent.click(screen.getByRole('option', { name: 'Engineering' }))
    fireEvent.click(screen.getByRole('option', { name: 'Product' }))
    fireEvent.click(screen.getByRole('tab', { name: /Members/i }))
    expect(screen.getByRole('option', { name: /alice/i })).toHaveAttribute('aria-selected', 'true')
  })
})

describe('HostWizard — overlapping direct and team grants', () => {
  it('removes a direct grant without removing inherited access or submitting a hidden grant', async () => {
    vi.mocked(api.getAdminUsers).mockResolvedValueOnce({ items: wizardDirectoryFixture.users })
    vi.mocked(api.getAdminTeams).mockResolvedValueOnce({ items: wizardDirectoryFixture.teams })
    vi.mocked(api.getAdminTeamMembers)
      .mockResolvedValueOnce({ items: wizardDirectoryFixture.engineeringMembers })
      .mockResolvedValueOnce({ items: wizardDirectoryFixture.productMembers })
    await renderWizard()
    await walkToAccessStep({ agentName: 'overlap-test' })
    fireEvent.click(screen.getByRole('option', { name: /alice/i }))
    openTeamsAccessTab()
    fireEvent.click(screen.getByRole('option', { name: 'Engineering' }))
    fireEvent.click(screen.getByRole('tab', { name: /Members/i }))

    expect(screen.getByText('Direct: Alice')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove direct access for Alice' }))
    expect(screen.getByRole('option', { name: /alice.*Access via Engineering/i })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    fireEvent.click(screen.getByRole('option', { name: /bob/i }))
    openTeamsAccessTab()
    fireEvent.click(screen.getByRole('option', { name: 'Engineering' }))
    fireEvent.click(screen.getByRole('tab', { name: /Members/i }))
    expect(screen.getByRole('option', { name: /alice/i })).toHaveAttribute('aria-selected', 'false')
    openTeamsAccessTab()
    fireEvent.click(screen.getByRole('option', { name: 'Engineering' }))
    continueToConnectorsStep()
    submitFromConnectorsStep()
    await waitFor(() =>
      expect(api.updateAgentTeams).toHaveBeenCalledWith('overlap-test', [
        wizardDirectoryFixture.teams[0].id,
      ])
    )
    expect(api.updateAgentUsers).toHaveBeenCalledWith('overlap-test', [
      wizardDirectoryFixture.users[1].id,
    ])
  })
})

describe('HostWizard — members beyond the directory limit', () => {
  it('shows and searches every selected-team member, deduplicating overlapping teams', async () => {
    const fillerUsers = Array.from({ length: 98 }, (_, index) => ({
      ...wizardDirectoryFixture.users[1],
      id: `00000000-0000-4000-8000-${String(index + 3).padStart(12, '0')}`,
      email: `user${String(index).padStart(3, '0')}@example.com`,
      name: `User ${index}`,
    }))
    vi.mocked(api.getAdminUsers).mockResolvedValueOnce({
      items: [...wizardDirectoryFixture.users.slice(0, 2), ...fillerUsers],
    })
    vi.mocked(api.getAdminTeams).mockResolvedValueOnce({ items: wizardDirectoryFixture.teams })
    vi.mocked(api.getAdminTeamMembers)
      .mockResolvedValueOnce({ items: wizardDirectoryFixture.engineeringMembers })
      .mockResolvedValueOnce({ items: wizardDirectoryFixture.productMembers })
    await renderWizard()
    await walkToAccessStep()
    openTeamsAccessTab()
    fireEvent.click(screen.getByRole('option', { name: 'Engineering' }))
    fireEvent.click(screen.getByRole('option', { name: 'Product' }))
    expect(screen.getByRole('tab', { name: /Members\s*2/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: /Members/i }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search members...' }), {
      target: { value: 'zz-outside@example.com' },
    })
    const outsideRow = screen.getByRole('option', { name: /Outside Page.*Engineering.*Product/i })
    expect(outsideRow).toHaveAttribute('aria-selected', 'true')
    expect(screen.getAllByRole('option')).toHaveLength(1)
  })
})

describe('HostWizard — incomplete team membership', () => {
  it('allows deselecting a pending team and blocks forward jumps only while selected', async () => {
    vi.mocked(api.getAdminTeams).mockResolvedValueOnce({ items: wizardDirectoryFixture.teams })
    vi.mocked(api.getAdminTeamMembers)
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ items: wizardDirectoryFixture.productMembers })
    await renderWizard()
    await walkToAccessStep()
    openTeamsAccessTab()
    const team = screen.getByRole('option', { name: 'Engineering' })
    const jump = screen.getByRole('button', { name: /Add Connectors/i })
    expect(jump).toBeEnabled()
    fireEvent.click(team)
    expect(jump).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    fireEvent.click(team)
    expect(jump).toBeEnabled()
  })

  it('keeps directory choices available, warns when a selected team is incomplete, and recovers on retry', async () => {
    vi.mocked(api.getAdminUsers).mockResolvedValue({ items: wizardDirectoryFixture.users })
    vi.mocked(api.getAdminTeams).mockResolvedValue({ items: wizardDirectoryFixture.teams })
    vi.mocked(api.getAdminTeamMembers)
      .mockReset()
      .mockRejectedValueOnce(new Error('membership unavailable'))
      .mockResolvedValueOnce({ items: wizardDirectoryFixture.productMembers })
      .mockResolvedValueOnce({ items: wizardDirectoryFixture.engineeringMembers })
      .mockResolvedValueOnce({ items: wizardDirectoryFixture.productMembers })
    await renderWizard()
    await walkToAccessStep()
    expect(screen.getByRole('option', { name: /bob/i })).toBeInTheDocument()
    expect(screen.getByText(/some team memberships could not be loaded/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: /bob/i }))
    openTeamsAccessTab()
    expect(screen.getByRole('option', { name: 'Product' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'Engineering' }))
    const membersTab = screen.getByRole('tab', { name: 'Members, at least 1, count incomplete' })
    fireEvent.click(membersTab)
    const unknownAlice = screen.getByRole('option', { name: /alice.*access unknown/i })
    expect(unknownAlice).toHaveAttribute('aria-disabled', 'true')
    expect(unknownAlice).not.toHaveAttribute('aria-selected')
    expect(unknownAlice).not.toHaveAttribute('data-selected', 'true')
    expect(unknownAlice.parentElement).not.toHaveAttribute('data-selected', 'true')
    const unknownBob = screen.getByRole('option', { name: /bob.*access unknown/i })
    expect(unknownBob).toHaveAttribute('aria-disabled', 'true')
    expect(unknownBob).not.toHaveAttribute('aria-selected')
    expect(unknownBob).not.toHaveAttribute('data-selected', 'true')
    expect(unknownBob.parentElement).not.toHaveAttribute('data-selected', 'true')
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    fireEvent.click(unknownAlice)
    expect(unknownAlice).not.toHaveAttribute('aria-selected')
    expect(screen.getByText(/member selection is paused/i)).toBeInTheDocument()
    expect(api.updateAgentUsers).not.toHaveBeenCalled()
    expect(api.updateAgentTeams).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() =>
      expect(
        screen.queryByText(/some team memberships could not be loaded/i)
      ).not.toBeInTheDocument()
    )
    expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled()
    expect(screen.getByRole('option', { name: /alice.*Engineering/i })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByRole('option', { name: /bob/i })).toHaveAttribute('aria-selected', 'true')
  })
})

describe('HostWizard — Access precedes connector selection', () => {
  it("keeps 'Next' enabled when selection is empty", async () => {
    await renderWizard()
    await walkToAccessStep()

    expect(screen.queryByText('Channels')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled()
    expect(screen.queryByRole('button', { name: /Create Agent/i })).not.toBeInTheDocument()
  })

  it("keeps 'Next' enabled when a user is selected", async () => {
    await renderWizard()
    await walkToAccessStep()

    fireEvent.click(screen.getByLabelText(/alice/i))

    expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled()
  })
})

describe('HostWizard — free-text agent name with derived identifier (TASK-230)', () => {
  it('preserves mixed case while typing and derives the RFC1123 identifier live', async () => {
    await renderWizard()
    await waitFor(() => expect(api.getAdminUsers).toHaveBeenCalled())

    const input = screen.getByLabelText(/^Agent name/, { selector: 'input' })
    fireEvent.change(input, { target: { value: 'Support Bot' } })

    expect(input).toHaveValue('Support Bot')
    expect(
      screen.getByText('support-bot', { selector: '.cu-agent-slug-hint__value' })
    ).toBeInTheDocument()
  })

  it('blocks Next when the derived identifier is not a valid RFC1123 slug', async () => {
    await renderWizard()
    await waitFor(() => expect(api.getAdminUsers).toHaveBeenCalled())

    // No [a-z0-9] characters survive kebab-casing — the slug is empty. Review
    // P2: a non-empty name must NOT read as "required"; it gets its own copy,
    // surfaced through the aria-described slug note with aria-invalid set.
    const input = screen.getByLabelText(/^Agent name/, { selector: 'input' })
    fireEvent.change(input, { target: { value: '###' } })
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(
      screen.getByText(/add at least one letter or number so an identifier can be derived/i, {
        selector: '.cu-agent-slug-hint__note',
      })
    ).toBeInTheDocument()
    expect(input).toHaveAttribute('aria-invalid', 'true')

    // A slug under the 3-character minimum is equally invalid.
    fireEvent.change(input, { target: { value: 'ab' } })
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(
      screen.getByText(/at least 3 characters/i, { selector: '.cu-agent-slug-hint__note' })
    ).toBeInTheDocument()

    fireEvent.change(input, { target: { value: 'Support Bot' } })
    expect(input).toHaveAttribute('aria-invalid', 'false')
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
  })

  it('writes the display name to spec.host and the derived slug to metadata.name', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'Support Bot' })
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/hosts',
        expect.objectContaining({
          metadata: { name: 'support-bot' },
          spec: expect.objectContaining({ host: 'Support Bot' }),
        })
      )
    })
  })
})

describe('HostWizard — created-agent handoff (TASK-229)', () => {
  it('hands the created agent identifier to onCreated so hosts can route to the detail page', async () => {
    const { onCreated } = await renderWizard()
    await walkToAccessStep({ agentName: 'Support Bot' })
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith({ name: 'support-bot' })
    })
  })
})

describe('HostWizard — connectors step summary (TASK-231)', () => {
  it('summarizes the selected connectors with a live count', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'connector-agent' })
    continueToConnectorsStep()

    const summary = screen.getByText('Selected connectors').closest('.cu-agent-connectors-summary')
    expect(summary).not.toBeNull()
    expect(within(summary as HTMLElement).getByText('0')).toBeInTheDocument()
    expect(
      within(summary as HTMLElement).getByText(/None selected\. You can add connectors later/i)
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('checkbox', { name: /mcp-a/i }))

    expect(
      screen.getByText('mcp-a', { selector: '.cu-agent-connectors-summary__list li' })
    ).toBeInTheDocument()
    expect(within(summary as HTMLElement).getByText('1')).toBeInTheDocument()
  })
})

describe('HostWizard — submit path uses the atomic agent-centric endpoints', () => {
  it('creates an agent without access grants when no users or teams are selected', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'empty-access-test' })

    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(screen.queryByText(/Failed to create agent resources/i)).not.toBeInTheDocument()
      // Create-only contract (R5-C1/R5-B1): the Host is POSTed to the collection,
      // never PUT to a name (which would upsert-overwrite a foreign agent).
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/hosts',
        expect.objectContaining({
          metadata: { name: 'empty-access-test' },
          spec: expect.objectContaining({ channels: [] }),
        })
      )
    })

    expect(vi.mocked(api.updateAgentUsers)).not.toHaveBeenCalled()
    expect(vi.mocked(api.updateAgentTeams)).not.toHaveBeenCalled()
    expect(
      vi
        .mocked(api.apiSend)
        .mock.calls.some(call => String(call[1]).includes('/communication-channels'))
    ).toBe(false)
  })

  it('calls updateAgentUsers exactly ONCE when selecting multiple users (not N times as the old loop did)', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'atomic-test' })

    // Select BOTH users
    fireEvent.click(screen.getByLabelText(/alice/i))
    fireEvent.click(screen.getByLabelText(/bob/i))

    // Submit
    continueToConnectorsStep()
    submitFromConnectorsStep()

    // Wait for the submit pipeline to reach the agent-user association step
    await waitFor(() => {
      expect(vi.mocked(api.updateAgentUsers)).toHaveBeenCalled()
    })

    // CRITICAL: exactly one call, with both userIds in a single request.
    // The old implementation would have called updateAdminUserAgents twice
    // (once per user), plus 2 getAdminUserAgents reads = 4 requests.
    expect(vi.mocked(api.updateAgentUsers)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.updateAgentUsers)).toHaveBeenCalledWith('atomic-test', [
      'user-a',
      'user-b',
    ])
  })

  it('calls updateAgentTeams exactly ONCE when a team is selected', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'team-test' })

    openTeamsAccessTab()
    fireEvent.click(screen.getByLabelText(/engineering/i))
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(vi.mocked(api.updateAgentTeams)).toHaveBeenCalled()
    })

    expect(vi.mocked(api.updateAgentTeams)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.updateAgentTeams)).toHaveBeenCalledWith('team-test', ['team-1'])
  })

  it('calls both updateAgentUsers and updateAgentTeams when both are selected', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'both-test' })

    fireEvent.click(screen.getByLabelText(/alice/i))
    openTeamsAccessTab()
    fireEvent.click(screen.getByLabelText(/engineering/i))
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(vi.mocked(api.updateAgentUsers)).toHaveBeenCalled()
      expect(vi.mocked(api.updateAgentTeams)).toHaveBeenCalled()
    })

    expect(vi.mocked(api.updateAgentUsers)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.updateAgentTeams)).toHaveBeenCalledTimes(1)
  })
})

describe('HostWizard — loadDirectory error surfacing (no more silent catch)', () => {
  it('displays a visible error banner when getAdminUsers fails at mount', async () => {
    vi.mocked(api.getAdminUsers).mockRejectedValueOnce(new Error('network timeout'))

    await renderWizard()

    // Wait for the error to surface
    await waitFor(() => {
      expect(screen.getByText(/Failed to load users\/teams/i)).toBeInTheDocument()
    })
  })

  it('does NOT silently swallow loadDirectory errors (regression guard for the old behavior)', async () => {
    // The old implementation had `catch { /* keep creation flow functional */ }`
    // which caused admins to see an empty Access step with no indication of why.
    // This test asserts the new behavior: errors MUST be visible.
    vi.mocked(api.getAdminTeams).mockRejectedValueOnce(new Error('500 internal'))
    await renderWizard()

    await waitFor(() => {
      // The error banner contains the wrapped message
      expect(screen.getByText(/Failed to load users\/teams/i)).toBeInTheDocument()
    })
  })
})

describe('HostWizard — baseline render', () => {
  it('renders the Create Agent modal title', async () => {
    await renderWizard()
    expect(screen.getByText(/Create Agent/i)).toBeInTheDocument()
  })

  it('starts on Step 0 (Agent name)', async () => {
    await renderWizard()
    expect(screen.getByLabelText(/^Agent name/, { selector: 'input' })).toBeInTheDocument()
  })

  it('shows Default model without Allowed models in Model & Credentials', async () => {
    await renderWizard()

    fireEvent.change(screen.getByLabelText(/^Agent name/, { selector: 'input' }), {
      target: { value: 'default-model-agent' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(
      screen.getByLabelText('Default model', { selector: '#llm-primary-model' })
    ).toBeInTheDocument()
    expect(screen.queryByText(/Allowed models/)).not.toBeInTheDocument()
  })
})

describe('HostWizard — Agent type (stateless lifecycle)', () => {
  it('does not show an agent type selector during creation', async () => {
    await renderWizard()
    expect(screen.queryByText('Agent type')).not.toBeInTheDocument()
  })

  it('sends spec.lifecycle.stateless by default', async () => {
    await renderWizard()
    await walkToAccessStep({ agentName: 'stateless-agent' })
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith('POST', '/api/v1/admin/hosts', expect.any(Object))
    })
    const hostCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/hosts')
    expect(hostCall).toBeDefined()
    const payload = hostCall![2] as { spec: { lifecycle?: { stateless?: boolean } } }
    expect(payload.spec.lifecycle).toEqual({ stateless: true })
  })
})

describe('HostWizard — create-only seam + compensation (R5-C1/R5-B1, V-1, V-7)', () => {
  it('surfaces the friendly collision message and rolls back the created secret when both generated context names collide', async () => {
    // Code-less 409 from a create-only POST = unambiguous AlreadyExists collision.
    const collision = await build409({
      error: 'contexts.mcp.evenfire.io "ctx1" already exists',
    })
    vi.mocked(api.apiSend).mockImplementation(async (method: string, path: string) => {
      if (method === 'POST' && path === '/api/v1/admin/contexts') throw collision
      return {}
    })

    await renderWizard()
    await walkToAccessStepNewSecret({ agentName: 'coll-agent' })
    continueToConnectorsStep()
    submitFromConnectorsStep()

    // Observable (T4): the friendly per-resource collision message is shown —
    // NOT the raw K8s AlreadyExists text.
    await waitFor(() => {
      expect(
        screen.getByText(/couldn.t finish setting up this agent.s connectors/i)
      ).toBeInTheDocument()
    })
    expect(
      vi
        .mocked(api.apiSend)
        .mock.calls.filter(call => call[0] === 'POST' && call[1] === '/api/v1/admin/contexts')
    ).toHaveLength(2)
    // Observable (T4): the already-created secret is compensated with an inverse DELETE.
    expect(api.apiSend).toHaveBeenCalledWith('DELETE', '/api/v1/admin/secrets/coll-agent-llm')
    // The Host was never POSTed (the seam aborted before the boundary).
    expect(
      vi.mocked(api.apiSend).mock.calls.some(c => c[0] === 'POST' && c[1] === '/api/v1/admin/hosts')
    ).toBe(false)
  })

  it('retries a generated context name once after a collision and uses the fresh name on the Host', async () => {
    const collision = await build409({
      error: 'contexts.mcp.evenfire.io "ctx1" already exists',
    })
    let contextAttempts = 0
    vi.mocked(api.apiSend).mockImplementation(async (method: string, path: string) => {
      if (method === 'POST' && path === '/api/v1/admin/contexts') {
        contextAttempts += 1
        if (contextAttempts === 1) throw collision
      }
      return {}
    })

    await renderWizard()
    await walkToAccessStepNewSecret({ agentName: 'retry-context-agent' })
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith('POST', '/api/v1/admin/hosts', expect.any(Object))
    })
    const contextCalls = vi
      .mocked(api.apiSend)
      .mock.calls.filter(call => call[0] === 'POST' && call[1] === '/api/v1/admin/contexts')
    expect(contextCalls).toHaveLength(2)
    const firstContextName = (contextCalls[0][2] as { metadata: { name: string } }).metadata.name
    const secondContextName = (contextCalls[1][2] as { metadata: { name: string } }).metadata.name
    const hostCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/hosts')
    expect((hostCall![2] as { spec: { contextRef: string } }).spec.contextRef).toBe(
      secondContextName
    )
    expect(firstContextName).not.toBe('')
  })

  it('rolls back the created secret AND context in inverse order when the HOST create fails', async () => {
    const hostErr = await build409({
      error: 'hosts.mcp.evenfire.io "hostfail" already exists',
    })
    vi.mocked(api.apiSend).mockImplementation(async (method: string, path: string) => {
      if (method === 'POST' && path === '/api/v1/admin/hosts') throw hostErr
      return {}
    })

    await renderWizard()
    await walkToAccessStepNewSecret({ agentName: 'hostfail' })
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(screen.getByText(/That agent name is already in use/i)).toBeInTheDocument()
    })
    // Inverse order: created = [secret, context] → compensate context THEN secret.
    const contextCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/contexts')
    const generatedContextName = (contextCall![2] as { metadata: { name: string } }).metadata.name
    const deletePaths = vi
      .mocked(api.apiSend)
      .mock.calls.filter(c => c[0] === 'DELETE')
      .map(c => c[1])
    expect(deletePaths).toEqual([
      `/api/v1/admin/contexts/${generatedContextName}`,
      '/api/v1/admin/secrets/hostfail-llm',
    ])
  })

  it('rolls back NOTHING when a GRANT fails after the host is created (V-7)', async () => {
    // The grant runs AFTER hostCreated=true; its failure must not trigger any
    // sibling rollback — the host + siblings stay and grants retry from detail.
    // vi.clearAllMocks() resets call history but NOT implementations, so pin a
    // clean all-resolving apiSend for this test (prior tests set throwing ones).
    vi.mocked(api.apiSend).mockImplementation(async () => ({}))
    vi.mocked(api.updateAgentUsers).mockRejectedValueOnce(new Error('grant boom'))

    await renderWizard()
    await walkToAccessStepNewSecret({ agentName: 'grantfail' })
    // Select a user so updateAgentUsers is invoked.
    fireEvent.click(screen.getByRole('tab', { name: /Members/i }))
    fireEvent.click(screen.getByLabelText(/alice/i))
    continueToConnectorsStep()
    submitFromConnectorsStep()

    // The grant error is surfaced verbatim (no 409 remap at the top level).
    await waitFor(() => {
      expect(screen.getByText(/grant boom/i)).toBeInTheDocument()
    })
    // The host WAS created...
    expect(
      vi.mocked(api.apiSend).mock.calls.some(c => c[0] === 'POST' && c[1] === '/api/v1/admin/hosts')
    ).toBe(true)
    // ...so NO compensation DELETE runs.
    expect(vi.mocked(api.apiSend).mock.calls.some(c => c[0] === 'DELETE')).toBe(false)
  })

  it.each([
    ['support-chat', 'the channel support-chat could not be updated'],
    [null, "the agent's channels could not be read"],
  ])('says who still needs access when a channel refuses the grant (%s)', async (channel, why) => {
    const { formatApiError } =
      await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
    const body = JSON.stringify({ error: 'channel_access_propagation_failed', channel })
    vi.mocked(api.apiSend).mockImplementation(async () => ({}))
    vi.mocked(api.updateAgentUsers).mockRejectedValueOnce(
      formatApiError(new Response(body, { status: 503 }), body)
    )

    await renderWizard()
    await walkToAccessStepNewSecret({ agentName: 'grantrefused' })
    // Access opens on Teams; select Alice from the Members tab.
    fireEvent.click(screen.getByRole('tab', { name: /Members/i }))
    fireEvent.click(screen.getByLabelText(/alice/i))
    continueToConnectorsStep()
    submitFromConnectorsStep()

    expect(
      await screen.findByText(
        `The agent was created, but not everyone you selected has access: ${why}. Give access in the agent's Access tab.`
      )
    ).toBeInTheDocument()
    expect(vi.mocked(api.updateAgentUsers)).toHaveBeenCalledWith('grantrefused', ['user-a'])
  })

  it('re-throws the server message untouched on a CODED 409 (CRD-outdated) — no collision remap', async () => {
    // 409 WITH a body `code` = CRD-outdated, NOT a collision: keep the server's
    // human message, do not remap to the friendly "already exists" text.
    const crdErr = await build409({
      error: 'context CRD is outdated; apply the latest CRDs and retry',
      code: 'context_crd_outdated',
    })
    vi.mocked(api.apiSend).mockImplementation(async (method: string, path: string) => {
      if (method === 'POST' && path === '/api/v1/admin/contexts') throw crdErr
      return {}
    })

    await renderWizard()
    await walkToAccessStepNewSecret({ agentName: 'crd-agent' })
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(screen.getByText(/context CRD is outdated/i)).toBeInTheDocument()
    })
    // The friendly collision text must NOT appear (coded 409 is not a collision).
    expect(
      screen.queryByText(/couldn.t finish setting up this agent.s connectors/i)
    ).not.toBeInTheDocument()
    // Boundary rule still applies: the secret created before the failing context
    // is compensated (host never created), but nothing beyond that.
    expect(api.apiSend).toHaveBeenCalledWith('DELETE', '/api/v1/admin/secrets/crd-agent-llm')
  })
})

async function walkToModelStep(opts?: { agentName?: string }) {
  const name = opts?.agentName ?? 'codex-agent'
  await waitFor(() => {
    expect(api.getAdminUsers).toHaveBeenCalled()
  })
  fireEvent.change(screen.getByLabelText(/^Agent name/, { selector: 'input' }), {
    target: { value: name },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  await waitFor(() => {
    expect(
      screen.getByLabelText('Provider', { selector: '#llm-primary-provider' })
    ).toBeInTheDocument()
  })
}

async function selectCodexSubscription(model = 'gpt-5.1') {
  fireEvent.click(screen.getByRole('button', { name: /Select LLM Secret/i }))
  fireEvent.click(screen.getByRole('option', { name: /Team A/i }))
  await waitFor(() => {
    expect(
      screen.getByLabelText('Default model', { selector: '#llm-primary-model' })
    ).toHaveTextContent(model)
  })
  expect(screen.queryByRole('radio', { name: /^ChatGPT subscription$/i })).not.toBeInTheDocument()
}

function mockGrokGrant() {
  vi.mocked(listGrokSubscriptionConnections).mockResolvedValue([
    {
      connectionKey: 'team-grok',
      displayName: 'Team Grok',
      status: 'connected',
      defaultModel: 'grok-4.6',
      credentialRevision: 2,
      catalogRevision: 5,
      accountFingerprint: 'fp',
      catalogStatus: 'ready',
      catalogSyncedAt: '2026-08-20T00:00:00.000Z',
      lastRefreshAt: '2026-08-20T00:00:00.000Z',
      lastAuthAt: '2026-08-20T00:00:00.000Z',
      refreshLockHeld: false,
    },
  ])
  vi.mocked(listGrokConnectionModels).mockResolvedValue([
    { model: 'grok-4.6', enabled: true, stale: false },
  ])
}

async function selectGrokSubscription(model = 'grok-4.6') {
  fireEvent.click(screen.getByRole('button', { name: /Select LLM Secret/i }))
  fireEvent.click(await screen.findByRole('option', { name: /Team Grok/i }))
  await waitFor(() => {
    expect(
      screen.getByLabelText('Default model', { selector: '#llm-primary-model' })
    ).toHaveTextContent(model)
  })
}

async function addOpenAiFallback() {
  fireEvent.click(screen.getByRole('button', { name: /Fallback providers/i }))
  fireEvent.click(screen.getByRole('button', { name: /Add fallback provider/i }))
  fireEvent.change(screen.getByLabelText('Provider', { selector: '#llm-fallback-0-provider' }), {
    target: { value: 'openai' },
  })
  await waitFor(() => {
    expect(screen.getByRole('button', { name: /Select secret/i })).toBeInTheDocument()
  })
}

describe('HostWizard — broker-backed Codex authoring', () => {
  it('creates a Codex-only Host without secretRef or a Secret POST', async () => {
    await renderWizard()
    await walkToModelStep({ agentName: 'codex-only' })
    await selectCodexSubscription()
    expect(screen.queryByLabelText(/OpenAI API key/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Default model', { selector: '#llm-primary-model' }))
    expect(screen.queryByRole('option', { name: 'old-codex' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    continueToConnectorsStep()
    submitFromConnectorsStep()

    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/hosts',
        expect.objectContaining({
          metadata: { name: 'codex-only' },
          spec: expect.objectContaining({
            model: {
              provider: 'codex-subscription',
              name: 'gpt-5.1',
              connectionRef: 'codex-aaa',
            },
          }),
        })
      )
    })
    const hostCall = vi
      .mocked(api.apiSend)
      .mock.calls.find(call => call[0] === 'POST' && call[1] === '/api/v1/admin/hosts')
    expect(hostCall?.[2]).not.toHaveProperty('spec.secretRef')
    expect((hostCall?.[2] as { spec: Record<string, unknown> }).spec.secretRef).toBeUndefined()
    expect(
      vi
        .mocked(api.apiSend)
        .mock.calls.some(call => call[0] === 'POST' && call[1] === '/api/v1/admin/secrets')
    ).toBe(false)
  }, 15_000)

  it('creates a Grok-only Host with connectionRef', async () => {
    vi.mocked(listGrokSubscriptionConnections).mockResolvedValue([
      {
        connectionKey: 'team-grok',
        displayName: 'Team Grok',
        status: 'connected',
        defaultModel: 'grok-4.6',
        credentialRevision: 2,
        catalogRevision: 5,
        accountFingerprint: 'fp',
        catalogStatus: 'ready',
        catalogSyncedAt: '2026-08-20T00:00:00.000Z',
        lastRefreshAt: '2026-08-20T00:00:00.000Z',
        lastAuthAt: '2026-08-20T00:00:00.000Z',
        refreshLockHeld: false,
      },
    ])
    vi.mocked(listGrokConnectionModels).mockResolvedValue([
      { model: 'grok-4.6', enabled: true, stale: false },
    ])
    await renderWizard()
    await walkToModelStep({ agentName: 'grok-only' })
    await waitFor(() => {
      expect(
        screen.getByLabelText('Provider', { selector: '#llm-primary-provider' })
      ).toBeInTheDocument()
    })
    fireEvent.change(screen.getByLabelText('Provider', { selector: '#llm-primary-provider' }), {
      target: { value: 'grok-subscription' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Select LLM Secret/i }))
    fireEvent.click(await screen.findByRole('option', { name: /Team Grok/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    continueToConnectorsStep()
    submitFromConnectorsStep()
    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/hosts',
        expect.objectContaining({
          metadata: { name: 'grok-only' },
          spec: expect.objectContaining({
            model: {
              provider: 'grok-subscription',
              name: 'grok-4.6',
              connectionRef: 'team-grok',
            },
          }),
        })
      )
    })
  }, 15_000)

  it('blocks Next until a ChatGPT subscription is chosen', async () => {
    await renderWizard()
    await walkToModelStep({ agentName: 'codex-needs-grant' })
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(screen.getByText('Select an existing LLM Secret.')).toBeInTheDocument()
    await selectCodexSubscription()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
    })
    expect(screen.queryByText('Select an existing LLM Secret.')).not.toBeInTheDocument()
  }, 15_000)

  it('seeds the grant default model when a ChatGPT subscription is chosen', async () => {
    await renderWizard()
    await walkToModelStep({ agentName: 'codex-keep-model' })
    await waitFor(() => {
      expect(
        screen.getByLabelText('Default model', { selector: '#llm-primary-model' })
      ).toHaveTextContent(/\S/)
    })
    await selectCodexSubscription()
    expect(
      screen.getByLabelText('Default model', { selector: '#llm-primary-model' })
    ).toHaveTextContent('gpt-5.1')
    expect(screen.getByText(/Use an existing LLM Secret/i)).toBeInTheDocument()
  }, 15_000)

  it('creates a Grok primary + OpenAI fallback Host with an existing Secret and the Grok grant', async () => {
    mockGrokGrant()
    await renderWizard()
    await walkToModelStep({ agentName: 'grok-mixed' })
    await selectGrokSubscription()
    await addOpenAiFallback()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(screen.getByText('Select an existing LLM Secret.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Select secret/i }))
    fireEvent.click(screen.getByRole('option', { name: /secret-a/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    continueToConnectorsStep()
    submitFromConnectorsStep()
    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/hosts',
        expect.objectContaining({
          metadata: { name: 'grok-mixed' },
          spec: expect.objectContaining({
            secretRef: 'secret-a',
            model: {
              provider: 'grok-subscription',
              name: 'grok-4.6',
              connectionRef: 'team-grok',
            },
            llmPolicy: expect.objectContaining({
              fallbacks: [expect.objectContaining({ provider: 'openai' })],
            }),
          }),
        })
      )
    })
    expect(
      vi
        .mocked(api.apiSend)
        .mock.calls.some(call => call[0] === 'POST' && call[1] === '/api/v1/admin/secrets')
    ).toBe(false)
  }, 15_000)

  it('creates a Codex primary + OpenAI fallback Host with an existing Secret and the Codex grant', async () => {
    await renderWizard()
    await walkToModelStep({ agentName: 'codex-mixed-submit' })
    await selectCodexSubscription()
    await addOpenAiFallback()
    fireEvent.click(screen.getByRole('button', { name: /Select secret/i }))
    fireEvent.click(screen.getByRole('option', { name: /secret-a/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    continueToConnectorsStep()
    submitFromConnectorsStep()
    await waitFor(() => {
      expect(api.apiSend).toHaveBeenCalledWith(
        'POST',
        '/api/v1/admin/hosts',
        expect.objectContaining({
          metadata: { name: 'codex-mixed-submit' },
          spec: expect.objectContaining({
            secretRef: 'secret-a',
            model: {
              provider: 'codex-subscription',
              name: 'gpt-5.1',
              connectionRef: 'codex-aaa',
            },
          }),
        })
      )
    })
  }, 15_000)

  it('resets the Codex grant when the primary switches to Grok (never loads Grok models with a Codex key)', async () => {
    mockGrokGrant()
    await renderWizard()
    await walkToModelStep({ agentName: 'codex-to-grok' })
    await selectCodexSubscription()
    vi.mocked(listGrokConnectionModels).mockClear()
    fireEvent.click(screen.getByLabelText('Provider', { selector: '#llm-primary-provider' }))
    fireEvent.click(screen.getByRole('option', { name: 'xAI Grok Subscription' }))
    await waitFor(() => {
      expect(
        screen.getByLabelText('Provider', { selector: '#llm-primary-provider' })
      ).toHaveTextContent('xAI Grok Subscription')
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(listGrokConnectionModels).not.toHaveBeenCalledWith('codex-aaa')
    expect(screen.queryByText('Could not load Grok grant models')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Select LLM Secret/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  }, 15_000)

  it('hides the Grok provider when the Grok capability probe reports disabled', async () => {
    grokCapabilityState.enabled = false
    vi.mocked(listGrokSubscriptionConnections).mockRejectedValue({ status: 404 })
    await renderWizard()
    await walkToModelStep({ agentName: 'grok-flag-off' })
    expect(listGrokSubscriptionConnections).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText('Provider', { selector: '#llm-primary-provider' }))
    expect(screen.getByRole('option', { name: /^OpenAI$/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'xAI Grok Subscription' })).not.toBeInTheDocument()
  }, 15_000)

  it('never offers one subscription connection catalog under another connection that throttles', async () => {
    const connections = vi.mocked(listCodexSubscriptionConnections)
    const models = vi.mocked(listCodexConnectionModels)
    const defaultConnections = connections.getMockImplementation()
    const defaultModels = models.getMockImplementation()
    const row = (await defaultConnections!())[0]!
    connections.mockResolvedValue([
      row,
      { ...row, connectionKey: 'codex-bbb', displayName: 'Team B', defaultModel: 'gpt-5.4' },
    ])
    models.mockImplementation(async connectionRef => {
      if (connectionRef === 'codex-bbb') {
        throw Object.assign(
          new Error('This request limit has been reached. Try again in 9 seconds.'),
          { status: 429, code: 'rate_limited', retryAfterSeconds: 9 }
        )
      }
      return [{ model: 'gpt-5.1', enabled: true, stale: false }]
    })
    try {
      await renderWizard()
      await walkToModelStep({ agentName: 'catalog-binding' })
      await selectCodexSubscription()
      fireEvent.click(screen.getByRole('button', { name: /Team A/i }))
      fireEvent.click(screen.getByRole('option', { name: /Team B/i }))
      // Witness: B's catalog was requested and its throttle is on screen.
      expect(await screen.findByText(/Try again in 9 seconds/)).toBeInTheDocument()
      expect(models).toHaveBeenCalledWith('codex-bbb', expect.anything())
      fireEvent.click(screen.getByLabelText('Default model', { selector: '#llm-primary-model' }))
      const offered = screen
        .queryAllByRole('option')
        .filter(option => /gpt-5\.1/.test(option.textContent ?? ''))
      for (const option of offered) expect(option).toHaveTextContent(/out of allowlist/i)
    } finally {
      connections.mockImplementation(defaultConnections!)
      models.mockImplementation(defaultModels!)
    }
  }, 15_000)

  it('blocks Next when a reloaded catalog offers no models instead of keeping the previous model', async () => {
    const models = vi.mocked(listCodexConnectionModels)
    const defaultModels = models.getMockImplementation()
    models.mockResolvedValue([{ model: 'gpt-5.1', enabled: true, stale: false }])
    try {
      await renderWizard()
      await walkToModelStep({ agentName: 'empty-catalog' })
      await selectCodexSubscription()
      // Witness: the first catalog makes the selected model valid.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled())
      const loadsBefore = models.mock.calls.length

      // Leave the step and come back; the reloaded catalog is now empty.
      models.mockResolvedValue([])
      fireEvent.click(screen.getByRole('button', { name: 'Back' }))
      fireEvent.click(screen.getByRole('button', { name: 'Next' }))
      await waitFor(() => expect(models.mock.calls.length).toBeGreaterThan(loadsBefore))
      expect(screen.getByRole('button', { name: /Team A/i })).toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled())
    } finally {
      models.mockImplementation(defaultModels!)
    }
  }, 15_000)

  it('shows a capability probe failure and its Retry on the model step that runs the probe', async () => {
    grokCapabilityState.error = new Error('Try again in 7 seconds.')
    await renderWizard()
    // Step 0 does not run the probe, so it has nothing to report.
    expect(screen.getByLabelText(/^Agent name/, { selector: 'input' })).toBeInTheDocument()
    expect(screen.queryByText(/Provider availability could not be checked/)).toBeNull()
    await walkToModelStep({ agentName: 'capability-failure' })
    const notice = (await screen.findByText(/Provider availability could not be checked/)).closest(
      '[role="alert"]'
    ) as HTMLElement
    expect(notice).toHaveTextContent('Try again in 7 seconds.')
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }))
    expect(grokCapabilityState.retry).toHaveBeenCalledTimes(1)
  }, 15_000)

  it('loads inventories only at the model step and keeps the provider through a throttle and explicit retry', async () => {
    mockGrokGrant()
    vi.mocked(listGrokSubscriptionConnections).mockRejectedValueOnce(
      Object.assign(new Error('This request limit has been reached. Try again in 12 seconds.'), {
        status: 429,
        code: 'rate_limited',
        retryAfterSeconds: 12,
      })
    )
    await renderWizard()
    expect(listGrokSubscriptionConnections).not.toHaveBeenCalled()
    await walkToModelStep({ agentName: 'quota-draft-agent' })
    const provider = screen.getByLabelText('Provider', { selector: '#llm-primary-provider' })
    const before = provider.textContent
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Try again in 12 seconds.')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText(/Try again in 12 seconds/)).toBeNull())
    expect(provider).toHaveTextContent(before!)
    fireEvent.click(screen.getByRole('button', { name: /Select LLM Secret/i }))
    expect(await screen.findByText('Team Grok')).toBeInTheDocument()
  }, 15_000)

  it('offers the Grok provider once the Grok capability probe succeeds', async () => {
    mockGrokGrant()
    await renderWizard()
    await walkToModelStep({ agentName: 'grok-flag-on' })
    await waitFor(() => {
      fireEvent.click(screen.getByLabelText('Provider', { selector: '#llm-primary-provider' }))
      expect(screen.getByRole('option', { name: 'xAI Grok Subscription' })).toBeInTheDocument()
    })
    expect(screen.getByRole('option', { name: /^OpenAI$/ })).toBeInTheDocument()
  }, 15_000)

  it('requires exact credential slots when a static fallback joins a Codex primary', async () => {
    await renderWizard()
    await walkToModelStep({ agentName: 'codex-mixed' })
    await selectCodexSubscription()
    fireEvent.click(screen.getByRole('button', { name: /Fallback providers/i }))
    fireEvent.click(screen.getByRole('button', { name: /Add fallback provider/i }))
    fireEvent.change(screen.getByLabelText('Provider', { selector: '#llm-fallback-0-provider' }), {
      target: { value: 'openai' },
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Select secret/i })).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Select secret/i }))
    fireEvent.click(screen.getByRole('option', { name: /secret-a/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled()
    })
  }, 15_000)
})
