import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import UserTabPage from '../../app/profile-admin/users/[userId]/[tab]/page'
import UserDetailsPage from '../../app/profile-admin/users/[userId]/page'
import * as api from '../../lib/api'
import * as approvalMediums from '../../lib/workflowApprovalMediums'
import nextConfig from '../../next.config'

const mocks = vi.hoisted(() => ({
  getApprovalMediums: vi.fn(),
  resolveRoute: vi.fn(),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  showToast: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found')
  },
  useParams: () => ({ userId: 'user-1', tab: 'linked-accounts' }),
  useRouter: () => ({ push: mocks.routerPush, replace: mocks.routerReplace }),
}))

vi.mock('@components/ConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: mocks.resolveRoute, confirmDialog: null }),
}))

vi.mock('@components/DetailPageShell', () => ({
  DetailPageShell: ({
    actions,
    activeTab,
    children,
    onTabChange,
    tabs,
  }: {
    actions: React.ReactNode
    activeTab: string
    children: React.ReactNode
    onTabChange: (tab: string) => void
    tabs: Array<{ label: string; value: string }>
  }) => (
    <main>
      {actions}
      <nav aria-label="Member sections">
        {tabs.map(tab => (
          <button
            aria-current={activeTab === tab.value ? 'page' : undefined}
            key={tab.value}
            onClick={() => onTabChange(tab.value)}
            type="button"
          >
            {tab.label}
          </button>
        ))}
      </nav>
      {children}
    </main>
  ),
}))

vi.mock('@components/Toast', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}))

vi.mock('@lib/hooks/useIdentityCapabilities', () => ({
  useIdentityCapabilities: () => ({
    capabilities: { identityMode: 'legacy', setup: 'done' },
    failed: false,
    loading: false,
    reload: () => {},
  }),
}))

vi.mock('../../lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return {
    ...actual,
    getAdminUserContext: vi.fn().mockResolvedValue({
      channels: { emails: [], slackUserNames: [], telegramIds: [] },
      email: 'ada@example.invalid',
      name: 'Ada Lovelace',
    }),
    getContexts: vi.fn().mockResolvedValue({ items: [] }),
    getAdminUserContexts: vi.fn().mockResolvedValue({ contextIds: [], deletedContextIds: [] }),
    getAdminTeams: vi.fn().mockResolvedValue({ items: [] }),
    getAdminUserTeams: vi.fn().mockResolvedValue({ items: [] }),
    getHosts: vi.fn().mockResolvedValue({ items: [] }),
    getAdminUserAgents: vi.fn().mockResolvedValue({ agentNames: [], deletedAgentNames: [] }),
    apiGet: vi.fn().mockResolvedValue({ items: [] }),
  }
})

vi.mock('../../lib/workflowApprovalMediums', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/workflowApprovalMediums')>()
  return { ...actual, getAdminUserWorkflowApprovalMediums: mocks.getApprovalMediums }
})

afterEach(cleanup)

describe('linked accounts tab URL', () => {
  const openTab = (tab: string) => UserTabPage({ params: Promise.resolve({ tab }) })

  it('sends the old tab URL to the tab that the member page serves', async () => {
    const redirects = await nextConfig.redirects()
    const old = redirects.filter(
      (entry: { source: string }) => entry.source === '/users-and-teams/users/:id/approval-dms'
    )

    expect(old).toEqual([
      {
        source: '/users-and-teams/users/:id/approval-dms',
        destination: '/users-and-teams/users/:id/linked-accounts',
        permanent: true,
      },
    ])
    await expect(openTab('linked-accounts')).resolves.toBeTruthy()
    await expect(openTab('approval-dms')).rejects.toThrow('not found')
  })
})

describe('UserDetailsPage linked accounts refresh action', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('wires the header refresh button to the active panel and its loading state', async () => {
    let finishFirstLoad!: (value: {
      items: never[]
      identities: never[]
      endedIdentities: never[]
    }) => void
    let finishRefresh!: (value: {
      items: never[]
      identities: never[]
      endedIdentities: never[]
    }) => void
    mocks.getApprovalMediums
      .mockImplementationOnce(() => new Promise(resolve => (finishFirstLoad = resolve)))
      .mockImplementationOnce(() => new Promise(resolve => (finishRefresh = resolve)))

    render(<UserDetailsPage />)

    const refresh = screen.getByRole('button', { name: 'Reload linked accounts' })
    expect(refresh).toBeDisabled()
    finishFirstLoad({ items: [], identities: [], endedIdentities: [] })
    await waitFor(() => expect(refresh).toBeEnabled())

    fireEvent.click(refresh)
    expect(mocks.getApprovalMediums).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(refresh).toBeDisabled())
    finishRefresh({ items: [], identities: [], endedIdentities: [] })
    await waitFor(() => expect(refresh).toBeEnabled())

    expect(api.getAdminUserContext).toHaveBeenCalledWith('user-1')
    expect(approvalMediums.getAdminUserWorkflowApprovalMediums).toHaveBeenCalledWith('user-1')
  })

  it('clears and re-registers the header refresh action when switching tabs', async () => {
    mocks.getApprovalMediums.mockResolvedValue({ items: [], identities: [], endedIdentities: [] })
    render(<UserDetailsPage />)

    const refresh = screen.getByRole('button', { name: 'Reload linked accounts' })
    await waitFor(() => expect(refresh).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: 'Contact' }))
    expect(screen.queryByRole('button', { name: 'Reload linked accounts' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Linked accounts' }))
    const reloadedRefresh = screen.getByRole('button', { name: 'Reload linked accounts' })
    await waitFor(() => expect(reloadedRefresh).toBeEnabled())
    fireEvent.click(reloadedRefresh)

    await waitFor(() => expect(mocks.getApprovalMediums).toHaveBeenCalledTimes(3))
  })

  it("names an account without a name of its own by the member's name", async () => {
    mocks.getApprovalMediums.mockResolvedValue({
      items: [
        {
          id: '00000000-0000-4000-8000-000000000031',
          userId: 'user-1',
          medium: 'slack',
          providerUserId: 'UFIXTURE01',
          providerWorkspaceId: 'TFIXTURE01',
          providerChannelId: 'DFIXTURE01',
          displayName: null,
          isPreferred: false,
        },
      ],
      identities: [],
      endedIdentities: [],
    })
    render(<UserDetailsPage />)

    const providerAccount = await screen.findByText(/user UFIXTURE01/)
    const row = providerAccount.closest('tr')
    await waitFor(() => expect(row?.children[1]).toHaveTextContent(/^Ada Lovelace$/))
    expect(screen.getByRole('columnheader', { name: 'Account' })).toBe(
      screen.getAllByRole('columnheader')[1]
    )
  })
})
