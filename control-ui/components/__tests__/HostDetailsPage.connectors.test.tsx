import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import HostDetailsPage from '../../app/hosts/[name]/page'
import * as api from '../../lib/api'
import {
  TOO_MANY_MCP_SERVERS_BODY,
  contextRejectionError,
  unknownMcpServerBody,
} from '../../test/fixtures/contextMcpServerRejection'
import {
  buildContextResource,
  buildSharedContextScenario,
  materializeContextResource,
} from '../../test/fixtures/contextResource'
import { ToastProvider } from '../Toast'

const replaceMock = vi.fn()
const pushMock = vi.fn()
let activeHostName = 'foo'
let activeHostTab = 'connectors'

vi.mock('next/navigation', () => ({
  useParams: () => ({ name: activeHostName, tab: activeHostTab }),
  usePathname: () => `/agents/${activeHostName}/${activeHostTab}`,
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
  HostIdentityTab: () => <div data-testid="identity-tab" />,
}))

vi.mock('../HostAccessTab', () => ({
  HostAccessTab: () => <div data-testid="access-tab" />,
}))

vi.mock('../../lib/api', () => ({
  apiSend: vi.fn(),
  getHost: vi.fn(),
  getHostDetailBundle: vi.fn(),
  getLlmModels: vi.fn().mockResolvedValue({ rows: [] }),
  getMcpServers: vi.fn(),
  isSilentApiError: vi.fn().mockReturnValue(false),
  updateContext: vi.fn(),
}))

// The real error, reworded: the page must recognise it by its code.
vi.mock('../../lib/contextMutation', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/contextMutation')>()
  return {
    ...actual,
    buildContextUpdatePayload: (
      ...args: Parameters<typeof actual.buildContextUpdatePayload>
    ): ReturnType<typeof actual.buildContextUpdatePayload> => {
      try {
        return actual.buildContextUpdatePayload(...args)
      } catch (error) {
        throw Object.assign(error as Error, { message: 'Reworded' })
      }
    },
  }
})

const contextName = 'foo-12345'
const baseContext = buildContextResource({
  metadata: { name: contextName, resourceVersion: 'rv-context-1' },
  spec: {
    contextId: contextName,
    description: 'Connector context for agent foo',
    mcpServers: ['mcp-existing'],
  },
})

function setupApiMocks() {
  ;(api.getHostDetailBundle as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    host: {
      metadata: { name: activeHostName, resourceVersion: 'rv-host-1' },
      spec: {
        contextRef: contextName,
        host: 'Foo',
        model: { name: 'gpt-5.4-mini', provider: 'openai' },
      },
    },
    contexts: [baseContext],
    secrets: [],
    users: [],
    teams: [],
    agentUsers: [],
    agentTeams: [],
  })
  ;(api.getHost as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    metadata: { name: activeHostName },
    spec: {},
  })
  ;(api.getMcpServers as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    items: [
      { metadata: { name: 'mcp-existing' } },
      { metadata: { name: 'mcp-new' } },
      { metadata: { name: 'mcp-another' } },
    ],
  })
  ;(api.updateContext as unknown as ReturnType<typeof vi.fn>).mockImplementation(
    async (_name: string, payload: { spec: Record<string, unknown> }) => ({
      metadata: { name: contextName, resourceVersion: 'rv-context-2' },
      spec: payload.spec,
    })
  )
  ;(api.apiSend as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({})
}

function renderPage() {
  return rtlRender(
    <ToastProvider>
      <HostDetailsPage />
    </ToastProvider>
  )
}

afterEach(() => {
  cleanup()
  activeHostName = 'foo'
  activeHostTab = 'connectors'
})

describe('HostDetailsPage connectors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setupApiMocks()
  })

  it('adds connectors through the agent private context without showing its name', async () => {
    renderPage()

    expect(await screen.findByText('mcp-existing')).toBeInTheDocument()
    expect(screen.queryByText(contextName)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add connector' }))
    await waitFor(() => expect(api.getMcpServers).toHaveBeenCalledTimes(1))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'mcp-new' }))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Add connector' })
    )

    await waitFor(() => expect(api.updateContext).toHaveBeenCalledTimes(1))
    expect(api.updateContext).toHaveBeenCalledWith(
      contextName,
      expect.objectContaining({
        metadata: { resourceVersion: 'rv-context-1' },
        spec: expect.objectContaining({
          description: 'Connector context for agent foo',
          mcpServers: ['mcp-existing', 'mcp-new'],
        }),
      })
    )
    expect(await screen.findByText('mcp-new')).toBeInTheDocument()
  })

  it('does not show Unknown authentication when the connector catalog fails to load', async () => {
    vi.mocked(api.getMcpServers).mockRejectedValueOnce(new Error('Catalog unavailable'))

    renderPage()

    expect(await screen.findByText('mcp-existing')).toBeInTheDocument()
    await waitFor(() => expect(api.getMcpServers).toHaveBeenCalledTimes(1))

    const connectorRow = screen.getByText('mcp-existing').closest('tr')
    const authenticationCell = connectorRow?.querySelector('td:nth-child(2)')
    await waitFor(() => expect(authenticationCell?.textContent?.trim()).toBe(''))
    expect(authenticationCell?.childElementCount).toBe(0)
  })

  it('retries the connector catalog when returning to the tab after a failed load', async () => {
    vi.mocked(api.getMcpServers)
      .mockRejectedValueOnce(new Error('Catalog unavailable'))
      .mockResolvedValueOnce({
        items: [
          { metadata: { name: 'mcp-existing' }, spec: { auth: { type: 'oauth' } } },
          { metadata: { name: 'mcp-new' }, spec: { auth: { type: 'bearer' } } },
        ],
      })

    const { rerender } = renderPage()
    await waitFor(() => expect(api.getMcpServers).toHaveBeenCalledTimes(1))

    activeHostTab = 'overview'
    rerender(
      <ToastProvider>
        <HostDetailsPage />
      </ToastProvider>
    )
    activeHostTab = 'connectors'
    rerender(
      <ToastProvider>
        <HostDetailsPage />
      </ToastProvider>
    )

    await waitFor(() => expect(api.getMcpServers).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('OAuth')).toBeInTheDocument()
  })

  // Re-homed from app/contexts/__tests__/ContextDetail.spec-preserve.test.tsx
  // (deleted with the Contexts section): every context PUT from the surviving
  // agent-side writer must preserve un-modeled spec fields (e.g. spec.gfs
  // written by other controllers) and carry the loaded resourceVersion.
  it('preserves unknown spec fields on connector updates through the agent writer', async () => {
    const contextWithGfs = {
      ...baseContext,
      spec: {
        ...baseContext.spec,
        gfs: [{ name: 'team-docs', readOnly: true }],
      },
    } as unknown as typeof baseContext
    ;(api.getHostDetailBundle as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      host: {
        metadata: { name: activeHostName, resourceVersion: 'rv-host-1' },
        spec: {
          contextRef: contextName,
          host: 'Foo',
          model: { name: 'gpt-5.4-mini', provider: 'openai' },
        },
      },
      contexts: [contextWithGfs],
      secrets: [],
      users: [],
      teams: [],
      agentUsers: [],
      agentTeams: [],
    })

    renderPage()

    const actionsButton = await screen.findByRole('button', {
      name: 'Actions for connector mcp-existing',
    })
    fireEvent.click(actionsButton)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove connector' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove connector' }))

    await waitFor(() => expect(api.updateContext).toHaveBeenCalledTimes(1))
    expect(api.updateContext).toHaveBeenCalledWith(
      contextName,
      expect.objectContaining({
        metadata: { resourceVersion: 'rv-context-1' },
        spec: expect.objectContaining({
          gfs: [{ name: 'team-docs', readOnly: true }],
          mcpServers: [],
        }),
      })
    )
  })

  it('confirms connector removal and updates the private context membership', async () => {
    renderPage()

    const actionsButton = await screen.findByRole('button', {
      name: 'Actions for connector mcp-existing',
    })
    fireEvent.click(actionsButton)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove connector' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove connector' }))

    await waitFor(() => expect(api.updateContext).toHaveBeenCalledTimes(1))
    expect(api.updateContext).toHaveBeenCalledWith(
      contextName,
      expect.objectContaining({
        metadata: { resourceVersion: 'rv-context-1' },
        spec: expect.objectContaining({ mcpServers: [] }),
      })
    )
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Actions for connector mcp-existing' })
      ).toBeNull()
    )
  })

  it('keeps connector membership shared for two Hosts backed by one producer Context (R1-H1)', async () => {
    const scenario = buildSharedContextScenario({
      contextName: 'shared-connectors',
      description: 'Shared connector context for two agents',
      mcpServers: ['mcp-existing'],
      hostNames: ['foo', 'bar'],
    })
    let persistedContext = scenario.context

    // Previous-head reproduction (8c9e129a7ad4e7252bf8dae5a3820c08cb32ed5b):
    // the reviewed coverage mounted one Host with a partial hand-built Context.
    // That setup could pass without proving that two producer Hosts consume the
    // same persisted Context. Each response below is a fresh producer-shaped
    // Host + Context read, so a Host-local connector list cannot satisfy the
    // observable assertions.
    ;(api.getHostDetailBundle as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (name: string) => {
        const host = scenario.hosts[name as 'foo' | 'bar']
        // Model the producer's detail response: Contexts are resolved from the
        // Host's persisted reference, rather than injected into every Host
        // response regardless of its binding.
        const contexts =
          persistedContext.metadata.name === host.spec.contextRef ? [persistedContext] : []
        return {
          host,
          contexts,
          secrets: [],
          users: [],
          teams: [],
          agentUsers: [],
          agentTeams: [],
        }
      }
    )
    ;(api.getHost as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (name: string) => ({ ...scenario.hosts[name as 'foo' | 'bar'] })
    )
    ;(api.updateContext as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (
        _name: string,
        payload: { metadata: { resourceVersion: string }; spec: Record<string, unknown> }
      ) => {
        persistedContext = materializeContextResource(
          {
            metadata: { name: 'shared-connectors' },
            spec: {
              contextId: String(payload.spec.contextId || 'shared-connectors'),
              description: String(payload.spec.description || ''),
              mcpServers: Array.isArray(payload.spec.mcpServers)
                ? payload.spec.mcpServers.map(String)
                : [],
            },
          },
          {
            metadata: {
              ...persistedContext.metadata,
              resourceVersion: 'rv-context-shared-2',
            },
            spec: payload.spec,
          }
        )
        return persistedContext
      }
    )

    // Both Hosts render the same producer Context before any mutation. This
    // is deliberately checked through the UI, not by inspecting contextRef.
    activeHostName = 'foo'
    renderPage()
    expect(await screen.findByText('mcp-existing')).toBeInTheDocument()

    cleanup()
    activeHostName = 'bar'
    renderPage()
    expect(await screen.findByText('mcp-existing')).toBeInTheDocument()

    cleanup()
    activeHostName = 'foo'
    vi.mocked(api.getMcpServers).mockClear()
    renderPage()
    expect(await screen.findByText('mcp-existing')).toBeInTheDocument()
    await waitFor(() => expect(api.getMcpServers).toHaveBeenCalledTimes(1))
    const connectorRow = screen.getByText('mcp-existing').closest('tr')
    const authenticationCell = connectorRow?.querySelector('td:nth-child(2)')
    expect(authenticationCell).not.toBeNull()
    await waitFor(() => expect(authenticationCell?.textContent?.trim()).toBe(''))
    expect(authenticationCell?.childElementCount).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: 'Add connector' }))
    await waitFor(() => expect(api.getMcpServers).toHaveBeenCalledTimes(1))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'mcp-new' }))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Add connector' })
    )
    await waitFor(() =>
      expect(api.updateContext).toHaveBeenCalledWith(
        'shared-connectors',
        expect.objectContaining({
          metadata: { resourceVersion: 'rv-context-shared-1' },
          spec: expect.objectContaining({
            contextId: 'shared-connectors',
            mcpServers: ['mcp-existing', 'mcp-new'],
          }),
        })
      )
    )

    cleanup()
    activeHostName = 'bar'
    renderPage()

    // Regression assertion: a second Host referencing the same Context sees
    // the membership written through the first Host, without exposing the
    // implementation Context name in the Connectors UI.
    expect(await screen.findByText('mcp-new')).toBeInTheDocument()
    expect(screen.queryByText('shared-connectors')).not.toBeInTheDocument()
    expect(api.getHostDetailBundle).toHaveBeenLastCalledWith('bar')
  })

  describe('Context resolution by name', () => {
    function mockHostWithContexts(contexts: unknown[]) {
      ;(api.getHostDetailBundle as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        host: {
          metadata: { name: activeHostName, resourceVersion: 'rv-host-1' },
          spec: {
            contextRef: contextName,
            host: 'Foo',
            model: { name: 'gpt-5.4-mini', provider: 'openai' },
          },
        },
        contexts,
        secrets: [],
        users: [],
        teams: [],
        agentUsers: [],
        agentTeams: [],
      })
    }

    // The Context carrying the Host's contextRef only as its alias is listed first, so an
    // alias-tolerant lookup would pick it before the Context that actually has that name.
    const aliasedOther = buildContextResource({
      metadata: { name: 'other-context', resourceVersion: 'rv-other' },
      spec: { contextId: contextName, mcpServers: ['mcp-other'] },
    })

    it('explains a Context without a version instead of sending the update', async () => {
      mockHostWithContexts([
        buildContextResource({
          metadata: { name: contextName, resourceVersion: '' },
          spec: { contextId: contextName, mcpServers: ['mcp-existing'] },
        }),
      ])
      renderPage()

      expect(await screen.findByText('mcp-existing')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Add connector' }))
      fireEvent.click(await screen.findByRole('checkbox', { name: 'mcp-new' }))
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Add connector' })
      )

      expect(
        await screen.findAllByText(
          'This agent’s connector settings are missing a server version. Reload the agent and try again.'
        )
      ).not.toHaveLength(0)
      expect(api.updateContext).not.toHaveBeenCalled()
    })

    it('adds connectors to the Context named by the Host, not to one aliased to it', async () => {
      mockHostWithContexts([aliasedOther, baseContext])
      renderPage()

      expect(await screen.findByText('mcp-existing')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Add connector' }))
      fireEvent.click(await screen.findByRole('checkbox', { name: 'mcp-new' }))
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Add connector' })
      )

      await waitFor(() => expect(api.updateContext).toHaveBeenCalledTimes(1))
      expect(api.updateContext).toHaveBeenCalledWith(
        contextName,
        expect.objectContaining({
          metadata: { resourceVersion: 'rv-context-1' },
          spec: expect.objectContaining({ mcpServers: ['mcp-existing', 'mcp-new'] }),
        })
      )
    })

    it('removes connectors from the Context named by the Host, not from one aliased to it', async () => {
      mockHostWithContexts([aliasedOther, baseContext])
      renderPage()

      fireEvent.click(
        await screen.findByRole('button', { name: 'Actions for connector mcp-existing' })
      )
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove connector' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Remove connector' }))

      await waitFor(() => expect(api.updateContext).toHaveBeenCalledTimes(1))
      expect(api.updateContext).toHaveBeenCalledWith(
        contextName,
        expect.objectContaining({
          metadata: { resourceVersion: 'rv-context-1' },
          spec: expect.objectContaining({ mcpServers: [] }),
        })
      )
    })

    it('forwards an externally written alias exactly as stored', async () => {
      const externalAlias = buildContextResource({
        metadata: { name: contextName, resourceVersion: 'rv-context-1' },
        spec: { contextId: ' x', mcpServers: ['mcp-existing'] },
      })
      mockHostWithContexts([externalAlias])
      renderPage()

      fireEvent.click(
        await screen.findByRole('button', { name: 'Actions for connector mcp-existing' })
      )
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove connector' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Remove connector' }))

      await waitFor(() => expect(api.updateContext).toHaveBeenCalledTimes(1))
      expect(api.updateContext).toHaveBeenCalledWith(
        contextName,
        expect.objectContaining({
          spec: expect.objectContaining({ contextId: ' x', mcpServers: [] }),
        })
      )
    })
  })
})

describe('HostDetailsPage connectors — refused additions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setupApiMocks()
  })

  it('says a vanished connector no longer exists and stops offering it', async () => {
    const actualApi = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
    const refusal = await contextRejectionError(actualApi, unknownMcpServerBody(['mcp-new']))
    ;(api.updateContext as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(refusal)
    renderPage()

    expect(await screen.findByText('mcp-existing')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add connector' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'mcp-new' }))
    ;(api.getMcpServers as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      items: [{ metadata: { name: 'mcp-existing' } }, { metadata: { name: 'mcp-another' } }],
    })
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Add connector' })
    )

    const dialog = screen.getByRole('dialog')
    expect(
      await within(dialog).findByText(
        'The connector mcp-new no longer exists; reload the page and try again.'
      )
    ).toBeInTheDocument()
    await waitFor(() => expect(api.getMcpServers).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(within(dialog).queryByRole('checkbox', { name: 'mcp-new' })).toBeNull()
    )
    expect(within(dialog).getByRole('checkbox', { name: 'mcp-another' })).toBeInTheDocument()
  })

  it('gives the per-write cap its own message', async () => {
    const actualApi = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
    const refusal = await contextRejectionError(actualApi, TOO_MANY_MCP_SERVERS_BODY)
    ;(api.updateContext as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(refusal)
    renderPage()

    expect(await screen.findByText('mcp-existing')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add connector' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'mcp-new' }))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Add connector' })
    )

    expect(
      await within(screen.getByRole('dialog')).findByText(
        'A single change can add at most 256 connectors; add fewer at once and try again.'
      )
    ).toBeInTheDocument()
  })
})
