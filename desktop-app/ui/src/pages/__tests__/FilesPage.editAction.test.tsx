// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthContext, type AuthContextValue } from '@contexts/AuthContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { desktopQueryDefaults } from '@lib/queryClient'
import {
  accessibleResource,
  childView,
  listAccessiblePage,
  listChildrenPage,
  resolveResource,
  resolvedDirectory,
} from '@/gfs/__fixtures__/gfsProducerFixtures'
import { delegationAffordances } from '../../../../src/gfs/delegation'
import { FilesPage } from '../FilesPage'
import type { GfsDriveResource } from '../FilesPage.types'

const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.forEach(client => client.clear())
  clients.length = 0
  vi.restoreAllMocks()
})

describe('FilesPage Edit action', () => {
  it.each(['notes.md', 'notes.txt'])(
    'offers Edit for a writable %s and invokes its handler',
    async name => {
      const onEdit = vi.fn()
      await renderFiles(name, ['read', 'write'], onEdit)
      fireEvent.click(await screen.findByRole('button', { name: `Options for ${name}` }))
      const menu = screen.getByRole('menu', { name: `Actions for ${name}` })
      expect(within(menu).getByRole('menuitem', { name: 'Download' })).toBeTruthy()
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }))
      expect(onEdit).toHaveBeenCalledTimes(1)
      expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'file-a', name }))
    }
  )

  it.each([
    ['archive.bin', ['read', 'write']],
    ['unknown.md', undefined],
    ['readonly.md', ['read']],
  ])(
    'omits Edit for %s without an eligible format and known write permission',
    async (name, permissions) => {
      await renderFiles(name, permissions, vi.fn())
      fireEvent.click(await screen.findByRole('button', { name: `Options for ${name}` }))
      const menu = screen.getByRole('menu', { name: `Actions for ${name}` })
      expect(within(menu).getByRole('menuitem', { name: 'Download' })).toBeTruthy()
      expect(within(menu).queryByRole('menuitem', { name: 'Edit' })).toBeNull()
    }
  )

  it.each([
    ['limit.MARKDOWN', 2 * 1024 * 1024, true],
    ['large.md', 2 * 1024 * 1024 + 1, false],
    ['unknown.txt', null, false],
    ['invalid.md', -1, false],
  ])('applies the known size boundary to %s', async (name, bytes, eligible) => {
    await renderFiles(name, ['read', 'write'], vi.fn(), bytes)
    fireEvent.click(await screen.findByRole('button', { name: `Options for ${name}` }))
    const menu = screen.getByRole('menu', { name: `Actions for ${name}` })
    expect(within(menu).getByRole('menuitem', { name: 'Download' })).toBeTruthy()
    expect(Boolean(within(menu).queryByRole('menuitem', { name: 'Edit' }))).toBe(eligible)
  })

  it('offers Edit on a write-authorized child marked unreadable', async () => {
    const onEdit = vi.fn()
    await renderFiles('notes.md', ['write'], onEdit, 4, true)
    fireEvent.click(await screen.findByRole('button', { name: 'Folder' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Options for notes.md' }))
    const menu = screen.getByRole('menu', { name: 'Actions for notes.md' })
    expect(within(menu).getByRole('menuitem', { name: 'Download' })).toBeTruthy()
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: 'Edit' })).toBeTruthy())
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }))
    expect(onEdit).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: 'file-a', readable: false })
    )
  })

  it('withdraws Edit from an open menu when the row loses write permission', async () => {
    const onEdit = vi.fn()
    const client = await renderFiles('notes.md', ['read', 'write'], onEdit)
    fireEvent.click(await screen.findByRole('button', { name: 'Options for notes.md' }))
    const menu = screen.getByRole('menu', { name: 'Actions for notes.md' })
    const previousEdit = within(menu).getByRole('menuitem', { name: 'Edit' })
    const next = await listAccessiblePage([
      accessibleResource('file-a', 'notes.md', 'file', {
        permissions: ['read'],
        sources: ['grant'],
        bytes: 4,
      }),
    ])
    act(() => {
      client.setQueriesData(
        { predicate: query => query.queryKey.includes('accessible') },
        { pages: [next], pageParams: [undefined] }
      )
    })
    await waitFor(() => expect(within(menu).queryByRole('menuitem', { name: 'Edit' })).toBeNull())
    expect(within(menu).getByRole('menuitem', { name: 'Download' })).toBeTruthy()
    fireEvent.click(previousEdit)
    expect(onEdit).not.toHaveBeenCalled()
  })

  it('activates the Edit menu action with the keyboard', async () => {
    const onEdit = vi.fn()
    const user = userEvent.setup()
    await renderFiles('notes.md', ['read', 'write'], onEdit)
    const trigger = await screen.findByRole('button', { name: 'Options for notes.md' })
    trigger.focus()
    await user.keyboard('{Enter}')
    const edit = screen.getByRole('menuitem', { name: 'Edit' })
    edit.focus()
    await user.keyboard('{Enter}')
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'file-a' }))
  })

  it('keeps keyboard menu focus behavior when Edit is present', async () => {
    await renderFiles('notes.md', ['read', 'write'], vi.fn())
    const trigger = await screen.findByRole('button', { name: 'Options for notes.md' })
    trigger.focus()
    fireEvent.click(trigger)
    const edit = screen.getByRole('menuitem', { name: 'Edit' })
    edit.focus()
    expect(document.activeElement).toBe(edit)
    fireEvent.keyDown(edit, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: 'Actions for notes.md' })).toBeNull()
    )
    expect(document.activeElement).toBe(trigger)
  })

  it('omits Edit when no handler is installed', async () => {
    await renderFiles('notes.md', ['read', 'write'], undefined)
    fireEvent.click(await screen.findByRole('button', { name: 'Options for notes.md' }))
    const menu = screen.getByRole('menu', { name: 'Actions for notes.md' })
    expect(within(menu).getByRole('menuitem', { name: 'Download' })).toBeTruthy()
    expect(within(menu).queryByRole('menuitem', { name: 'Edit' })).toBeNull()
  })

  it('uses the existing write affordance even if the listing does not include a read bit', async () => {
    await renderFiles('write-only.md', ['write'], vi.fn())
    fireEvent.click(await screen.findByRole('button', { name: 'Options for write-only.md' }))
    expect(
      within(screen.getByRole('menu', { name: 'Actions for write-only.md' })).getByRole(
        'menuitem',
        { name: 'Edit' }
      )
    ).toBeTruthy()
  })
})

async function renderFiles(
  name: string,
  permissions: string[] | undefined,
  onEdit: ((resource: GfsDriveResource) => void) | undefined,
  bytes: number | null = 4,
  unreadableChild = false
) {
  const page = await listAccessiblePage([
    accessibleResource('file-a', name, 'file', {
      permissions,
      sources: ['grant'],
      bytes: bytes ?? undefined,
    }),
  ])
  const folder = accessibleResource('folder-a', 'Folder', 'directory', {
    permissions: ['read', 'write'],
    sources: ['grant'],
  })
  const roots = unreadableChild ? await listAccessiblePage([folder]) : page
  const children = await listChildrenPage([
    childView('file-a', name, 'file', {
      parentResourceId: 'folder-a',
      bytes: bytes ?? undefined,
      readable: false,
    }),
  ])
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      gfs: {
        listAccessible: vi.fn(async () => roots),
        listChildren: vi.fn(async () => children),
        resolve: vi.fn(async () => resolveResource(resolvedDirectory('folder-a', 'Folder'))),
        affordances: vi.fn(async () => delegationAffordances(new Set(['write']), false)),
      },
      auth: { getSessionGeneration: vi.fn(async () => 1) },
      agents: { listMine: vi.fn(async () => []) },
      team: { directory: vi.fn(async () => ({ currentTeamId: 'team-a', items: [] })) },
    },
  })
  const auth = {
    isAuthenticated: true,
    sessionGeneration: 1,
    me: {
      id: 'user-a',
      email: 'a@example.test',
      name: 'User A',
      picture: null,
      teamId: 'team-a',
      teamName: 'Team A',
      role: 'member',
    },
    runtimeConfigState: null,
  } as unknown as AuthContextValue
  const client = new QueryClient({ defaultOptions: desktopQueryDefaults })
  clients.push(client)
  render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={auth}>
        <FilesPage onEdit={onEdit} />
      </AuthContext.Provider>
    </QueryClientProvider>
  )
  return client
}
