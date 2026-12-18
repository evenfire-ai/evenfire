import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  getAdminTeams,
  getAdminUsers,
  getGfsGrants,
  getHosts,
  getRecipes,
  putGfsGrant,
} from '@lib/api'
import { GfsGrantPanel } from '../GfsGrantPanel'
import { ToastProvider } from '../Toast'
import fixture from './fixtures/evendrive-active-users.json'

const { directory, grants, anotherActive, teams } = fixture
vi.mock('@lib/api', () => ({
  apiGet: vi.fn().mockResolvedValue({ resourceId: 'fixture-root', path: '/', kind: 'file' }),
  getAdminUsers: vi.fn(),
  getAdminTeams: vi.fn().mockResolvedValue({ items: [] }),
  getHosts: vi.fn().mockResolvedValue({ items: [] }),
  getRecipes: vi.fn().mockResolvedValue({ items: [] }),
  getGfsGrants: vi.fn(),
  getGfsShares: vi.fn().mockResolvedValue({ items: [] }),
  deleteGfsGrant: vi.fn(),
  deleteGfsShare: vi.fn(),
  putGfsGrant: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})
function setup(
  items: typeof directory.historical = directory.historical,
  access = grants,
  mixed = false
) {
  vi.mocked(getAdminUsers).mockResolvedValue({ items })
  vi.mocked(getGfsGrants).mockResolvedValue(access)
  vi.mocked(getAdminTeams).mockResolvedValue(mixed ? teams : { items: [] })
  // Host and recipe fixtures are copied from GfsGrantPanel.bulk.test.tsx.
  vi.mocked(getHosts).mockResolvedValue({
    items: mixed
      ? [
          { metadata: { namespace: 'mcp-host', name: 'chatllm' } },
          {
            metadata: { namespace: 'mcp-host', name: 'chatllm-stateless' },
            spec: { lifecycle: { stateless: true } },
          },
        ]
      : [],
  })
  vi.mocked(getRecipes).mockResolvedValue({
    items: mixed ? [{ metadata: { namespace: 'sandbox-recipes', name: 'sandbox-ui-hello' } }] : [],
  })
  render(
    <ToastProvider>
      <GfsGrantPanel
        resource={{
          resourceId: grants.items[0].resourceId,
          name: 'fixture',
          gfsUri: 'gfs://main/fixture',
          kind: 'file',
        }}
      />
    </ToastProvider>
  )
}
const active = directory.active[0]
const retired = directory.historical.find(user => user.id === directory.retiredId)!
it('shows active candidates and retains the historical access label', async () => {
  setup()
  const existing = await screen.findByRole('region', { name: 'People with access' })
  expect(await within(existing).findByText(retired.name!)).toBeVisible()
  fireEvent.focus(screen.getByRole('combobox', { name: 'Add people, teams, agents, or workflows' }))
  const list = await screen.findByRole('listbox', { name: 'Available grant subjects' })
  expect(await within(list).findByRole('option', { name: active.name! })).toBeEnabled()
  expect(within(list).queryByRole('option', { name: retired.name! })).toBeNull()
})
it('matches active email while a retired-only search has no user option', async () => {
  setup()
  const input = screen.getByRole('combobox', { name: 'Add people, teams, agents, or workflows' })
  fireEvent.focus(input)
  const list = await screen.findByRole('listbox', { name: 'Available grant subjects' })
  expect(await within(list).findByRole('option', { name: active.name! })).toBeEnabled()
  fireEvent.change(input, { target: { value: active.email } })
  expect(within(list).getByRole('option', { name: active.name! })).toBeEnabled()
  fireEvent.change(input, { target: { value: retired.email } })
  expect(within(list).queryByRole('option', { name: retired.name! })).toBeNull()
  expect(within(list).queryByRole('option', { name: active.name! })).toBeNull()
})
it('still grants the selected active user access', async () => {
  vi.mocked(putGfsGrant).mockResolvedValue({
    ok: true,
    resourceId: grants.items[0].resourceId,
    updated: [],
    count: 1,
  })
  setup()
  fireEvent.focus(screen.getByRole('combobox', { name: 'Add people, teams, agents, or workflows' }))
  fireEvent.click(await screen.findByRole('option', { name: active.name! }))
  fireEvent.click(screen.getByRole('button', { name: 'Share' }))
  await waitFor(() => expect(vi.mocked(putGfsGrant)).toHaveBeenCalledTimes(1))
  expect(vi.mocked(putGfsGrant).mock.calls[0][0].subjects).toEqual([
    { type: 'user', id: active.id },
  ])
})

it.each(['missing', 'invalid'] as const)(
  'retains the existing label but excludes a user with %s lifecycle',
  async kind => {
    const unknown = {
      ...active,
      lifecycleState: kind === 'missing' ? undefined : 'invalid-fixture-state',
    }
    const syntheticGrant = {
      ...grants,
      items: grants.items.map(item => ({
        ...item,
        subject: { type: 'user' as const, id: unknown.id },
      })),
    }
    setup([unknown, retired], syntheticGrant)
    const existing = await screen.findByRole('region', { name: 'People with access' })
    expect(await within(existing).findByText(unknown.name!)).toBeVisible()
    fireEvent.focus(
      screen.getByRole('combobox', { name: 'Add people, teams, agents, or workflows' })
    )
    const list = await screen.findByRole('listbox', { name: 'Available grant subjects' })
    expect(await within(list).findByRole('option', { name: 'Operator' })).toBeEnabled()
    expect(vi.mocked(getAdminUsers)).toHaveBeenCalledWith('')
    expect(within(list).queryByRole('option', { name: unknown.name! })).toBeNull()
    expect(within(list).queryByRole('option', { name: retired.name! })).toBeNull()
  }
)
it('preserves the complete active and non-user option set', async () => {
  const another = anotherActive
  expect(another.lifecycleState).toBe('active')
  expect(another.id).not.toBe(active.id)
  // This deliberately combines two real producer rows to check multiple active users.
  setup([...directory.historical, another], grants, true)
  fireEvent.focus(screen.getByRole('combobox', { name: 'Add people, teams, agents, or workflows' }))
  const list = await screen.findByRole('listbox', { name: 'Available grant subjects' })
  expect(await within(list).findByRole('option', { name: active.name! })).toBeEnabled()
  const labels = within(list)
    .getAllByRole('option')
    .map(option => option.getAttribute('aria-label'))
    .sort()
  expect(labels).toEqual(
    [
      active.displayName || active.name || active.email,
      another.displayName || another.name || another.email,
      teams.items[0].name,
      'chatllm (Stateful)',
      'chatllm-stateless (Stateless)',
      'sandbox-ui-hello',
      'Operator',
    ].sort()
  )
})
