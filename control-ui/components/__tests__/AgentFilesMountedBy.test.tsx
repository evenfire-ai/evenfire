import type React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import SharedFileSystemDetailsPage from '../../app/shared-filesystems/[name]/page'
import SharedFileSystemsPage from '../../app/shared-filesystems/page'
import {
  type HostResource,
  type SharedFileSystemResource,
  deleteSharedFileSystem,
  getHosts,
  getSharedFileSystem,
  getSharedFileSystems,
  sfsListFiles,
} from '../../lib/api'
import hostWire from '../../test/fixtures/wire/host-control-ui-edited.wire.json'
import { ToastProvider } from '../Toast'

const router = { push: vi.fn() }
vi.mock('next/navigation', () => ({
  useParams: () => ({ name: 'team-mission' }),
  useRouter: () => router,
}))

vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('../../lib/api', async () => ({
  ...(await vi.importActual<typeof import('../../lib/api')>('../../lib/api')),
  deleteSharedFileSystem: vi.fn(),
  getHosts: vi.fn(),
  getSharedFileSystem: vi.fn(),
  getSharedFileSystems: vi.fn(),
  sfsListFiles: vi.fn(),
}))

// control-api returns the Kubernetes objects as they are: the Host is a recorded one, and
// mountedByContexts carries the {namespace, name} pairs that the SharedFileSystem status declares.
function agent(name: string, contextRef: string): HostResource {
  return {
    ...hostWire,
    metadata: { ...hostWire.metadata, name },
    spec: { ...hostWire.spec, contextRef },
  } as HostResource
}

function files(name: string, ...contexts: string[]): SharedFileSystemResource {
  return {
    metadata: { name, namespace: 'mcp-host' },
    spec: { size: '5Gi', accessModes: ['ReadWriteOnce'], retainOnDelete: true },
    status: {
      phase: 'Ready',
      capacity: '5Gi',
      mountedByContexts: contexts.map(context => ({ namespace: 'mcp-server', name: context })),
    },
  }
}

const agents = [
  agent('zeta', 'ctx-shared-00001'),
  agent('alpha', 'ctx-shared-00001'),
  agent('mid', 'ctx-mid-00002'),
]

function expectNoContextName() {
  expect(document.body.innerHTML).not.toMatch(/ctx-/)
}

describe('Agent Files — who mounts them', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getHosts).mockResolvedValue({ items: agents })
  })

  describe('list', () => {
    // By Context name the order would be a-mid, b-unused, c-shared, z-unmounted.
    const items = [
      files('a-mid', 'ctx-mid-00002'),
      files('b-unused', 'ctx-aaa-unused-00003'),
      files('c-shared', 'ctx-shared-00001'),
      files('z-unmounted'),
    ]

    beforeEach(() => {
      vi.mocked(getSharedFileSystems).mockResolvedValue({ items })
    })

    async function renderList() {
      render(
        <ToastProvider>
          <SharedFileSystemsPage />
        </ToastProvider>
      )
      await screen.findByRole('link', { name: 'Open Agent Files a-mid' })
    }

    const row = (name: string) => screen.getByRole('link', { name: `Open Agent Files ${name}` })
    const rowNames = () =>
      screen
        .queryAllByRole('link', { name: /^Open Agent Files / })
        .map(link => link.getAttribute('aria-label')?.replace('Open Agent Files ', ''))

    it('shows the agents, or that there are none', async () => {
      await renderList()

      expect(within(row('a-mid')).getByText('mid')).toBeInTheDocument()
      expect(within(row('c-shared')).getByText('alpha, zeta')).toBeInTheDocument()
      expect(within(row('b-unused')).getByText('No agents')).toBeInTheDocument()
      expect(within(row('z-unmounted')).getByText('No agents')).toBeInTheDocument()
      expectNoContextName()
    })

    it('stays usable when the agent list fails', async () => {
      vi.mocked(getHosts).mockRejectedValue(new Error('503 Service Unavailable'))
      await renderList()

      expect(within(row('a-mid')).getByText('Agents unavailable')).toBeInTheDocument()
      expect(within(row('z-unmounted')).getByText('No agents')).toBeInTheDocument()
      expect(rowNames()).toHaveLength(items.length)
      expect(screen.queryByText(/503/)).toBeNull()
      expectNoContextName()
    })

    it('shows the files while the agent list is still pending', async () => {
      vi.mocked(getHosts).mockReturnValue(new Promise(() => undefined))
      await renderList()

      expect(within(row('a-mid')).getByText('Loading agents…')).toBeInTheDocument()
      expect(within(row('z-unmounted')).getByText('No agents')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Refresh agent files' })).toBeEnabled()
      expectNoContextName()
    })

    it('keeps the agents already shown when a reload of them fails', async () => {
      await renderList()
      await within(row('a-mid')).findByText('mid')

      vi.mocked(getHosts).mockRejectedValue(new Error('503 Service Unavailable'))
      fireEvent.click(screen.getByRole('button', { name: 'Refresh agent files' }))
      await screen.findByRole('button', { name: 'Refresh agent files' })

      expect(getHosts).toHaveBeenCalledTimes(2)
      expect(within(row('a-mid')).getByText('mid')).toBeInTheDocument()
      expect(screen.queryByText('Agents unavailable')).toBeNull()
    })

    it('does not ask for the agents again after a deletion', async () => {
      vi.mocked(deleteSharedFileSystem).mockResolvedValue(undefined)
      await renderList()
      await within(row('a-mid')).findByText('mid')

      vi.mocked(getSharedFileSystems).mockResolvedValue({ items: items.slice(1) })
      fireEvent.click(screen.getByRole('button', { name: 'Actions for Agent Files a-mid' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
      const dialog = screen.getByRole('dialog', { name: 'Delete Agent Files' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

      await waitFor(() => expect(rowNames()).not.toContain('a-mid'))
      expect(getSharedFileSystems).toHaveBeenCalledTimes(2)
      expect(getHosts).toHaveBeenCalledTimes(1)
      expect(within(row('c-shared')).getByText('alpha, zeta')).toBeInTheDocument()
    })

    it('sorts by agent names', async () => {
      await renderList()
      fireEvent.click(screen.getByRole('button', { name: /Mounted by/ }))

      expect(rowNames()).toEqual(['b-unused', 'z-unmounted', 'c-shared', 'a-mid'])
    })

    it('searches agent names and not Context names', async () => {
      await renderList()
      const search = screen.getByRole('searchbox', { name: 'Search agent files' })

      fireEvent.change(search, { target: { value: 'zeta' } })
      expect(rowNames()).toEqual(['c-shared'])
      fireEvent.change(search, { target: { value: 'ctx-' } })
      expect(rowNames()).toEqual([])
      expect(screen.getByText('No Agent Files match this search.')).toBeInTheDocument()
    })

    it.each([
      ['failed', () => Promise.reject(new Error('503 Service Unavailable')), 'Agents unavailable.'],
      ['is pending', () => new Promise<never>(() => undefined), 'Loading agents…'],
    ])('says what it searched when the agent list %s', async (_case, hostsReply, state) => {
      vi.mocked(getHosts).mockImplementation(hostsReply)
      await renderList()
      const search = screen.getByRole('searchbox', { name: 'Search agent files' })

      fireEvent.change(search, { target: { value: 'zeta' } })
      expect(
        screen.getByText(`No match in name, phase or storage class. ${state}`)
      ).toBeInTheDocument()
      expect(screen.queryByText('No Agent Files match this search.')).toBeNull()
      fireEvent.change(search, { target: { value: 'c-shared' } })
      expect(rowNames()).toEqual(['c-shared'])
    })
  })

  describe('detail', () => {
    beforeEach(() => {
      vi.mocked(sfsListFiles).mockResolvedValue({
        ok: true,
        data: { path: '', entries: [], truncated: false },
      })
    })

    async function chips(): Promise<string[]> {
      render(
        <ToastProvider>
          <SharedFileSystemDetailsPage />
        </ToastProvider>
      )
      const metadata = await screen.findByLabelText('Agent Files metadata')
      await screen.findByText(/This folder is empty\./)
      return Array.from(metadata.children, chip => chip.textContent ?? '')
    }

    it.each([
      ['its agents', ['ctx-shared-00001', 'ctx-mid-00002'], 'Mounted by: alpha, mid, zeta'],
      ['that no agent uses it', ['ctx-unused-00003'], 'Not mounted by any agent'],
      ['that nothing mounts it', [], 'Not mounted by any agent'],
    ])('shows %s', async (_case, contexts, expected) => {
      vi.mocked(getSharedFileSystem).mockResolvedValue(files('team-mission', ...contexts))

      expect((await chips()).at(-1)).toBe(expected)
      expectNoContextName()
    })

    it('keeps the files and the other metadata when the agent list fails', async () => {
      vi.mocked(getSharedFileSystem).mockResolvedValue(files('team-mission', 'ctx-shared-00001'))
      vi.mocked(getHosts).mockRejectedValue(new Error('503 Service Unavailable'))

      expect(await chips()).toEqual(['Ready', '5Gi', 'RWO', 'Mounted by: Agents unavailable'])
      expect(screen.queryByText(/503/)).toBeNull()
      expectNoContextName()
    })

    it('shows the metadata while the agent list is still pending', async () => {
      vi.mocked(getSharedFileSystem).mockResolvedValue(files('team-mission', 'ctx-shared-00001'))
      vi.mocked(getHosts).mockReturnValue(new Promise(() => undefined))

      expect(await chips()).toEqual(['Ready', '5Gi', 'RWO', 'Mounted by: Loading agents…'])
      expectNoContextName()
    })

    it('makes no claim about the agents when the metadata fails', async () => {
      vi.mocked(getSharedFileSystem).mockRejectedValue(new Error('sfs unavailable'))

      expect(await chips()).toEqual([])
      await waitFor(() => expect(screen.getByText('sfs unavailable')).toBeInTheDocument())
    })
  })
})
