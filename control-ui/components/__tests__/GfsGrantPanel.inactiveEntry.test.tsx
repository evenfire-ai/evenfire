import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  type GfsGrantListItem,
  type GfsShareListItem,
  type GfsSubjectInput,
  deleteGfsGrant,
  deleteGfsShare,
  getAdminTeams,
  getAdminUsers,
  getGfsGrants,
  getGfsResourceByPath,
  getGfsShares,
  getHosts,
  getRecipes,
  putGfsGrant,
} from '@lib/api'
import hostWire from '../../test/fixtures/wire/host-control-ui-edited.wire.json'
import { GfsGrantPanel } from '../GfsGrantPanel'
import { ToastProvider } from '../Toast'
import { gfsAccessWording } from '../gfsAccessWording'

vi.mock('@lib/api', () => ({
  apiGet: vi.fn(),
  getAdminTeams: vi.fn(),
  getAdminUsers: vi.fn(),
  getHosts: vi.fn(),
  getRecipes: vi.fn(),
  getGfsGrants: vi.fn(),
  getGfsShares: vi.fn(),
  getGfsResourceByPath: vi.fn(),
  deleteGfsGrant: vi.fn(),
  deleteGfsShare: vi.fn(),
  putGfsGrant: vi.fn(),
}))

const FILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const FOLDER_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const ROOT_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
const CONTEXT_GRANT = '10000000-0000-0000-0000-000000000001'
const AGENT_GRANT = '10000000-0000-0000-0000-000000000002'
const FOLDER_GRANT = '10000000-0000-0000-0000-000000000003'
const SHARE = '10000000-0000-0000-0000-000000000004'

const resource = {
  resourceId: FILE_ID,
  name: 'report.md',
  gfsUri: 'gfs://main/report',
  kind: 'file',
  path: '/team-docs/report.md',
}

// control-api stores this id as the caller sent it: free text, with no namespace.
const inactive = { type: 'context', id: 'chatllm-04821' } as const
const agent = { type: 'host', id: '1st:mcp-host/chatllm' } as const
const LABEL = 'Inactive access entry · chatllm-04821'
const MENTION = 'inactive access entry · chatllm-04821'
const READ = ['read', 'share']
const EDITOR = ['read', 'write', 'delete', 'manage_acl', 'share']

function grant(
  id: string,
  resourceId: string,
  subject: GfsSubjectInput,
  permissions = READ,
  inherit = false
): GfsGrantListItem {
  return { id, drive: 'main', resourceId, subject, permissions, inherit }
}

function share(resourceId: string, permissions: string[]): GfsShareListItem {
  return {
    id: SHARE,
    drive: 'main',
    resourceId,
    subject: inactive,
    permissions,
    includeDescendants: true,
  }
}

function serve(grants: GfsGrantListItem[], shares: GfsShareListItem[] = []) {
  vi.mocked(getGfsGrants).mockImplementation(async id => ({
    items: grants.filter(item => item.resourceId === id),
  }))
  vi.mocked(getGfsShares).mockImplementation(async id => ({
    items: shares.filter(item => item.resourceId === id),
  }))
}

async function openRow(subject: GfsSubjectInput) {
  render(
    <ToastProvider>
      <GfsGrantPanel resource={resource} />
    </ToastProvider>
  )
  return rowOf(subject)
}

function rowOf(subject: GfsSubjectInput) {
  return screen.findByTestId(`gfs-access-row-${subject.type}:${'id' in subject ? subject.id : ''}`)
}

async function chooseRole(row: HTMLElement, role: 'Read' | 'Editor') {
  fireEvent.click(within(row).getByRole('button', { name: /^Access role for / }))
  fireEvent.click(await screen.findByRole('option', { name: role }))
}

async function remove(row: HTMLElement, item: string) {
  fireEvent.click(within(row).getByRole('button', { name: /^Actions for / }))
  fireEvent.click(await screen.findByRole('menuitem', { name: item }))
  return screen.findByRole('alertdialog')
}

/** Everything the page says or announces, minus the phrases that deny access or name the entry. */
function expectNoAccessClaim() {
  const said = [
    document.body.textContent ?? '',
    ...Array.from(document.querySelectorAll('[aria-label], [title]'), element =>
      [element.getAttribute('aria-label'), element.getAttribute('title')].join(' ')
    ),
  ].join('\n')
  const rest = said
    .replace(/(It gives|Gives) no access to any agent/g, '')
    .replace(/People with access|Resource access|Access role for|access entry/gi, '')
  expect(rest).not.toMatch(/access|is now an?|members?\b/i)
  expect(said).not.toMatch(/context/i)
}

describe('GfsGrantPanel — entry that gives no access', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getAdminUsers).mockResolvedValue({ items: [] })
    vi.mocked(getAdminTeams).mockResolvedValue({ items: [] })
    vi.mocked(getRecipes).mockResolvedValue({ items: [] })
    // The recorded Host uses exactly the name that the entry carries.
    vi.mocked(getHosts).mockResolvedValue({
      items: [
        {
          ...hostWire,
          metadata: { ...hostWire.metadata, namespace: 'mcp-host', name: 'chatllm' },
          spec: { ...hostWire.spec, contextRef: inactive.id },
        },
      ],
    })
    vi.mocked(getGfsResourceByPath).mockImplementation(async (_drive, path) => ({
      resourceId: path === '/' ? ROOT_ID : FOLDER_ID,
      rid: 'rid',
      gfsUri: `gfs://main${path}`,
      drive: 'main',
      name: path === '/' ? '' : 'team-docs',
      kind: 'directory',
      path,
      version: 1,
      updatedAt: '2026-01-01T00:00:00Z',
    }))
    vi.mocked(putGfsGrant).mockResolvedValue({
      ok: true,
      resourceId: FILE_ID,
      updated: [inactive],
      count: 1,
    })
    vi.mocked(deleteGfsGrant).mockResolvedValue(undefined)
    vi.mocked(deleteGfsShare).mockResolvedValue(undefined)
    serve([grant(CONTEXT_GRANT, FILE_ID, inactive)])
  })

  it('says that it gives no access and never resolves it to an agent', async () => {
    const row = await openRow(inactive)

    expect(within(row).getByText(LABEL)).toHaveAttribute('title', LABEL)
    expect(within(row).getByText('Gives no access to any agent')).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: `Access role for ${MENTION}` })).toBeEnabled()
    expect(within(row).getByRole('button', { name: `Actions for ${MENTION}` })).toBeEnabled()
    expect(row.querySelector('[data-subject-kind="agent"]')).toBeNull()
    expect(screen.queryByText(/Stateful/)).toBeNull()
    expectNoAccessClaim()
  })

  it.each([
    ['the entry', inactive, 'Remove entry', 'Remove entry', CONTEXT_GRANT],
    ['the agent', agent, 'Remove access', 'Remove access', AGENT_GRANT],
  ] as const)(
    'tells the entry and the agent apart, and removing %s deletes its own grant',
    async (_case, subject, item, confirmLabel, grantId) => {
      serve([grant(CONTEXT_GRANT, FILE_ID, inactive), grant(AGENT_GRANT, FILE_ID, agent, ['read'])])
      const row = await openRow(subject)
      const agentRow = await rowOf(agent)
      expect(await within(agentRow).findByText('chatllm (Stateful)')).toBeInTheDocument()
      expect(within(agentRow).queryByText('Gives no access to any agent')).toBeNull()
      expect(within(await rowOf(inactive)).getByText(LABEL)).toBeInTheDocument()

      const dialog = await remove(row, item)
      fireEvent.click(within(dialog).getByRole('button', { name: confirmLabel }))

      await waitFor(() => expect(deleteGfsGrant).toHaveBeenCalledTimes(1))
      expect(deleteGfsGrant).toHaveBeenCalledWith(grantId)
    }
  )

  it('tells two entries apart by their id and orders them by label', async () => {
    const other = { type: 'context', id: 'reports-11111' } as const
    serve([grant(AGENT_GRANT, FILE_ID, other), grant(CONTEXT_GRANT, FILE_ID, inactive)])
    const row = await openRow(other)

    expect(
      screen.getAllByText(/^Inactive access entry · /).map(element => element.textContent)
    ).toEqual([LABEL, 'Inactive access entry · reports-11111'])
    const dialog = await remove(row, 'Remove entry')
    expect(dialog).toHaveTextContent('Remove inactive access entry · reports-11111 from')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove entry' }))
    await waitFor(() => expect(deleteGfsGrant).toHaveBeenCalledWith(AGENT_GRANT))
  })

  it('confirms and reports a removal without saying that someone loses access', async () => {
    const dialog = await remove(await openRow(inactive), 'Remove entry')
    expect(dialog).toHaveTextContent(
      `Remove ${MENTION} from "report.md"? It gives no access to any agent.`
    )
    expectNoAccessClaim()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove entry' }))

    expect(await screen.findByText('Access entry removed.')).toBeInTheDocument()
    expectNoAccessClaim()
  })

  it('reports an entry that was already gone', async () => {
    vi.mocked(deleteGfsGrant).mockRejectedValue(
      Object.assign(new Error('404'), { status: 404, code: 'grant_not_found' })
    )
    const dialog = await remove(await openRow(inactive), 'Remove entry')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove entry' }))

    expect(await screen.findByText('Access entry was already removed.')).toBeInTheDocument()
    expectNoAccessClaim()
  })

  it('still changes its role, and reports only the role', async () => {
    await chooseRole(await openRow(inactive), 'Editor')

    expect(
      await screen.findByText(`Changed the role of ${MENTION} to Editor on report.md.`)
    ).toBeInTheDocument()
    expect(putGfsGrant).toHaveBeenCalledWith(
      expect.objectContaining({ subject: inactive, permissions: EDITOR })
    )
    expectNoAccessClaim()
  })

  it('reports a sharing entry that could not be revoked by its role', async () => {
    serve([grant(CONTEXT_GRANT, FILE_ID, inactive, EDITOR)], [share(FILE_ID, EDITOR)])
    vi.mocked(deleteGfsShare).mockRejectedValue(new Error('500 failed'))
    await chooseRole(await openRow(inactive), 'Read')

    expect(
      await screen.findByText(/could not be revoked, so its Editor role may remain\./)
    ).toBeInTheDocument()
    expectNoAccessClaim()
  })

  describe('inherited from a folder', () => {
    beforeEach(() => {
      serve([grant(FOLDER_GRANT, FOLDER_ID, inactive, EDITOR, true)])
    })

    it('confirms and reports a removal', async () => {
      const dialog = await remove(await openRow(inactive), 'Remove entry')
      expect(dialog).toHaveTextContent(
        `Removing ${MENTION} from this item will also remove it from a parent folder. It gives no access to any agent.`
      )
      expect(within(dialog).queryByRole('button', { name: 'Learn more' })).toBeNull()
      expectNoAccessClaim()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))

      expect(await screen.findByText(`Removed ${MENTION} from team-docs.`)).toBeInTheDocument()
      expect(deleteGfsGrant).toHaveBeenCalledWith(FOLDER_GRANT)
      expectNoAccessClaim()
    })

    it('confirms and reports a role change, with the sharing entries that keep theirs', async () => {
      serve([grant(FOLDER_GRANT, FOLDER_ID, inactive, EDITOR, true)], [share(ROOT_ID, EDITOR)])
      await chooseRole(await openRow(inactive), 'Read')
      const dialog = await screen.findByRole('alertdialog')
      expect(dialog).toHaveTextContent(
        `Changing the role of ${MENTION} on this item will also change it on a parent folder.`
      )
      expect(dialog).toHaveTextContent(
        /Sharing entries on .+ still have the Editor role\. This change does not remove them\./
      )
      expectNoAccessClaim()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Update role' }))

      expect(
        await screen.findByText(
          /^Changed the role of inactive access entry · chatllm-04821 to Read-only on team-docs\. Sharing entries on .+ still have the Editor role\.$/
        )
      ).toBeInTheDocument()
      expectNoAccessClaim()
    })

    it('reports a role change with nothing left over', async () => {
      await chooseRole(await openRow(inactive), 'Read')
      fireEvent.click(await screen.findByRole('button', { name: 'Update role' }))

      expect(
        await screen.findByText(`Changed the role of ${MENTION} to Read-only on team-docs.`)
      ).toBeInTheDocument()
      expectNoAccessClaim()
    })

    it.each([
      ['Remove', /^Removed from 0 of 1 folders — team-docs still has the entry\.$/],
      ['Update role', /^Updated 0 of 1 folders — team-docs still has the entry\.$/],
    ])('reports how far a failed "%s" got', async (action, message) => {
      vi.mocked(deleteGfsGrant).mockRejectedValue(new Error('500 failed'))
      vi.mocked(putGfsGrant).mockRejectedValue(new Error('500 failed'))
      const row = await openRow(inactive)
      if (action === 'Remove') await remove(row, 'Remove entry')
      else await chooseRole(row, 'Read')
      fireEvent.click(await screen.findByRole('button', { name: action }))

      expect(await screen.findByText(message)).toBeInTheDocument()
      expectNoAccessClaim()
    })

    it('reports a folder sharing entry that could not be revoked by its role', async () => {
      serve([grant(FOLDER_GRANT, FOLDER_ID, inactive, EDITOR, true)], [share(FOLDER_ID, EDITOR)])
      vi.mocked(deleteGfsShare).mockRejectedValue(new Error('500 failed'))
      await chooseRole(await openRow(inactive), 'Read')
      fireEvent.click(await screen.findByRole('button', { name: 'Update role' }))

      expect(
        await screen.findByText(
          'Updated 1 of 1 folders — a sharing entry on team-docs could not be revoked, so its Editor role may remain.'
        )
      ).toBeInTheDocument()
      expectNoAccessClaim()
    })

    describe('and set on the item too', () => {
      beforeEach(() => {
        serve([
          grant(FOLDER_GRANT, FOLDER_ID, inactive, EDITOR, true),
          grant(CONTEXT_GRANT, FILE_ID, inactive, EDITOR),
        ])
      })

      it('reports that the entry of the item could not be removed', async () => {
        vi.mocked(deleteGfsGrant).mockImplementation(async id => {
          if (id === CONTEXT_GRANT) throw new Error('500 failed')
        })
        const dialog = await remove(await openRow(inactive), 'Remove entry')
        fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))

        expect(
          await screen.findByText(
            'Removed from 1 of 1 folders — the entry on report.md could not be removed.'
          )
        ).toBeInTheDocument()
        expectNoAccessClaim()
      })

      it('reports that the entry of the item keeps its old role', async () => {
        vi.mocked(putGfsGrant).mockImplementation(async ({ resourceId }) => {
          if (resourceId === FILE_ID) throw new Error('500 failed')
          return { ok: true, resourceId: FOLDER_ID, updated: [inactive], count: 1 }
        })
        await chooseRole(await openRow(inactive), 'Read')
        fireEvent.click(await screen.findByRole('button', { name: 'Update role' }))

        expect(
          await screen.findByText(
            'Updated 1 of 1 folders — the entry on report.md still shows the old role.'
          )
        ).toBeInTheDocument()
        expectNoAccessClaim()
      })
    })

    it('explains why a role that comes only from sharing entries does not change', async () => {
      serve([], [share(FOLDER_ID, EDITOR)])
      await chooseRole(await openRow(inactive), 'Read')

      expect(
        await screen.findByText(`${LABEL} comes from sharing entries that can't be edited here.`)
      ).toBeInTheDocument()
      expect(putGfsGrant).not.toHaveBeenCalled()
      expectNoAccessClaim()
    })
  })

  // The panel says this when it does not know the scope of a folder grant, which the responses of
  // control-api always carry, so only the words can be tested.
  it('says that an entry was kept, not that its access was', () => {
    expect(gfsAccessWording(inactive, LABEL).existingKept).toBe('the existing entry was kept')
  })
})
