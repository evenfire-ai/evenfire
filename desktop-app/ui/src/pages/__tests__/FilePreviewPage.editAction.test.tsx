// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { resolveResource, resolvedFile } from '@/gfs/__fixtures__/gfsProducerFixtures'
import { delegationAffordances } from '../../../../src/gfs/delegation'
import { FilePreviewPage } from '../FilePreviewPage'

const hookMock = vi.hoisted(() => ({ useGfsBrowserController: vi.fn() }))
vi.mock('@hooks/domain/useGfsBrowserController', () => hookMock)
const resourceId = '0123456789abcdef0123456789abcdef'
const resourceUri = `gfs://main/${resourceId}`
const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.forEach(client => client.clear())
  clients.length = 0
  vi.restoreAllMocks()
})

type Props = ComponentProps<typeof FilePreviewPage>
type ProposedProps = Props

function setup({
  name = 'notes.md',
  bits = ['read', 'write'],
  onEdit,
  unavailable = false,
  resolveOverride,
}: {
  name?: string
  bits?: string[]
  onEdit?: Props['onEdit']
  unavailable?: boolean
  resolveOverride?: (uri: string) => Promise<Awaited<ReturnType<typeof resolveResource>>>
} = {}) {
  hookMock.useGfsBrowserController.mockReturnValue({
    accessState: 'active',
    sessionScope: 'preview-edit-user:main',
    sessionGeneration: 1,
    authorityPending: false,
    handleAuthorityFailure: vi.fn(() => false),
  })
  const resolve = vi.fn(
    resolveOverride ??
      (() => resolveResource(resolvedFile(resourceId, name, { version: 7, bytes: 4 })))
  )
  const affordances = vi.fn(async () => delegationAffordances(new Set(bits), false))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      gfs: {
        resolve,
        affordances,
        downloadPreview: vi.fn(async () => ({ bytes: new TextEncoder().encode('test').buffer })),
      },
    },
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  clients.push(client)
  const props: ProposedProps = {
    gfsUri: resourceUri,
    fileName: name,
    fileKind: 'markdown',
    mimeType: 'text/markdown',
    byteLength: 4,
    unavailable,
    onEdit,
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const view = render(<FilePreviewPage {...props} />, { wrapper })
  return { resolve, affordances, props, view, client }
}

async function ready(name = 'notes.md') {
  fireEvent.click(await screen.findByRole('button', { name: `Options for ${name}` }))
  const menu = screen.getByRole('menu', { name: `Actions for ${name}` })
  await waitFor(() => expect(within(menu).getByRole('menuitem', { name: 'Download' })).toBeTruthy())
  return menu
}

describe('FilePreviewPage header Edit', () => {
  it('offers Edit with write authority and invokes the handler for the current resolved file', async () => {
    const onEdit = vi.fn()
    const { affordances } = setup({ onEdit })
    await ready()
    await waitFor(() => expect(affordances).toHaveBeenCalledWith(resourceId, 'main'))
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(screen.queryByRole('menu', { name: 'Actions for notes.md' })).toBeNull()
    expect(onEdit).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId, gfsUri: resourceUri, name: 'notes.md', version: 7 })
    )
  })

  it.each([
    ['missing handler', { onEdit: undefined }],
    ['write denied', { bits: ['read'], onEdit: vi.fn() }],
    ['unsupported resolved filename', { name: 'notes.bin', onEdit: vi.fn() }],
  ])('omits Edit for %s', async (_label, options) => {
    const { affordances } = setup(options)
    await ready('name' in options ? options.name : undefined)
    await waitFor(() => expect(affordances).toHaveBeenCalledWith(resourceId, 'main'))
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
  })

  it('withdraws Edit when current write authority changes', async () => {
    const onEdit = vi.fn()
    const { affordances, client } = setup({ onEdit })
    await ready()
    await waitFor(() => expect(affordances).toHaveBeenCalledWith(resourceId, 'main'))
    const edit = await screen.findByRole('menuitem', { name: 'Edit' })
    act(() =>
      client.setQueryData(
        desktopQueryKeys.gfsAffordances('preview-edit-user:main', resourceId, 'main', 1),
        delegationAffordances(new Set(['read']), false)
      )
    )
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull())
    fireEvent.click(edit)
    expect(onEdit).not.toHaveBeenCalled()
  })

  it('activates Edit by keyboard', async () => {
    const onEdit = vi.fn()
    const user = userEvent.setup()
    setup({ onEdit })
    await ready()
    const edit = await screen.findByRole('menuitem', { name: 'Edit' })
    edit.focus()
    await user.keyboard('{Enter}')
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ resourceId }))
  })

  it('omits Edit for a resolved file larger than the size limit', async () => {
    const onEdit = vi.fn()
    const { affordances } = setup({
      onEdit,
      resolveOverride: () =>
        resolveResource(resolvedFile(resourceId, 'notes.md', { bytes: 2 * 1024 * 1024 + 1 })),
    })
    await ready()
    await waitFor(() => expect(affordances).toHaveBeenCalledWith(resourceId, 'main'))
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
  })

  it('omits Edit when the resource resolve is denied', async () => {
    const onEdit = vi.fn()
    const { resolve } = setup({
      onEdit,
      resolveOverride: async () => {
        throw new Error('403 Forbidden')
      },
    })
    await screen.findByRole('button', { name: 'Options for notes.md' })
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(resourceUri))
    fireEvent.click(screen.getByRole('button', { name: 'Options for notes.md' }))
    expect(screen.getByRole('menu', { name: 'Actions for notes.md' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
    expect(onEdit).not.toHaveBeenCalled()
  })

  it('omits Edit when the resolved size is unknown', async () => {
    const { affordances } = setup({
      onEdit: vi.fn(),
      resolveOverride: () =>
        resolveResource(resolvedFile(resourceId, 'notes.md', { bytes: undefined })),
    })
    await ready()
    await waitFor(() => expect(affordances).toHaveBeenCalledWith(resourceId, 'main'))
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
  })

  it('omits Edit when the current preview is unavailable', async () => {
    const onEdit = vi.fn()
    setup({ onEdit, unavailable: true })
    expect(await screen.findByRole('button', { name: 'Options for unavailable file' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Options for unavailable file' }))
    expect(screen.getByRole('menu', { name: 'Actions for unavailable file' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
    expect(onEdit).not.toHaveBeenCalled()
  })

  it('omits Edit while authority is unknown and the real affordance request is pending', async () => {
    const onEdit = vi.fn()
    const { affordances } = setup({ onEdit })
    affordances.mockImplementation(() => new Promise(() => {}))
    await screen.findByRole('button', { name: 'Options for notes.md' })
    await waitFor(() => expect(affordances).toHaveBeenCalledWith(resourceId, 'main'))
    fireEvent.click(screen.getByRole('button', { name: 'Options for notes.md' }))
    expect(screen.getByRole('menu', { name: 'Actions for notes.md' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
  })

  it('does not project an old resolved file while the new resource resolve is pending', async () => {
    const nextId = 'fedcba9876543210fedcba9876543210'
    const nextUri = `gfs://main/${nextId}`
    let finishNext!: (resource: Awaited<ReturnType<typeof resolveResource>>) => void
    const pending = new Promise<Awaited<ReturnType<typeof resolveResource>>>(resolve => {
      finishNext = resolve
    })
    const onEdit = vi.fn()
    const { affordances, resolve, props, view } = setup({
      onEdit,
      resolveOverride: uri =>
        uri === resourceUri
          ? resolveResource(resolvedFile(resourceId, 'notes.md', { version: 7 }))
          : pending,
    })
    await ready()
    await waitFor(() => expect(affordances).toHaveBeenCalledWith(resourceId, 'main'))
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeTruthy()
    view.rerender(<FilePreviewPage {...props} gfsUri={nextUri} fileName="next.md" />)
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(nextUri))
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
    expect(onEdit).not.toHaveBeenCalled()
    await act(async () => finishNext(await resolveResource(resolvedFile(nextId, 'next.md'))))
  })
})
