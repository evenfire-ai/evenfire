// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import type { GfsBrowserChild, GfsCrumb } from '@hooks/domain/useGfsBrowserController'
import { accessibleResource, listAccessiblePage } from '../__fixtures__/gfsProducerFixtures'
import { GfsMoveDialog } from '../moveDialog'
import type { GfsNumberedNameConsent } from '../moveDialog.types'

/**
 * R4 spec §3 — Move destination navigation is paginated: destinations beyond
 * page one must be reachable through an observable Load-more control, and a
 * page-two destination commits like any other. Cycle prevention (never offer
 * the moved resource itself; never commit through its own subtree) must hold
 * across pages.
 */

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const target = { resourceId: 'file-1', name: 'notes.txt', kind: 'file' as const }
const SESSION_GENERATION = 7

function folder(id: string, name: string): GfsBrowserChild {
  return {
    resourceId: id,
    rid: id,
    gfsUri: `gfs://main/${id}`,
    drive: 'main',
    parentResourceId: null,
    name,
    kind: 'directory',
    path: `/${name}`,
    version: 1,
    bytes: 0,
  }
}

const parentCrumb: GfsCrumb = {
  resourceId: 'folder-1',
  gfsUri: 'gfs://main/folder-1',
  name: 'Product',
  kind: 'directory',
  version: 1,
  bytes: 0,
}

function treeRow(name: string | RegExp, root: HTMLElement = document.body) {
  return within(root).getByRole('treeitem', { name })
}

function renderDialog(
  producers: {
    listAccessible?: () => Promise<unknown>
    listChildren?: (resourceId: string) => Promise<unknown>
  },
  props: Partial<Parameters<typeof GfsMoveDialog>[0]> = {}
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      gfs: {
        listAccessible:
          producers.listAccessible ??
          (vi.fn(async () => ({ items: [], nextCursor: null })) as () => Promise<unknown>),
        listChildren:
          producers.listChildren ??
          (vi.fn(async () => ({ items: [], nextCursor: null })) as () => Promise<unknown>),
      },
    },
  })
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <GfsMoveDialog
        target={target}
        sessionScope="anonymous"
        sessionGeneration={SESSION_GENERATION}
        initialCrumbs={[]}
        onMove={vi.fn(async () => undefined)}
        onRetryPermissionCheck={vi.fn(async () => undefined)}
        onClose={vi.fn()}
        {...props}
      />
    </QueryClientProvider>
  )
  return { ...rendered, queryClient }
}

describe('GfsMoveDialog unknown session generation', () => {
  it('does not read destinations or enable Move without a published generation', async () => {
    const listAccessible = vi.fn(async () => ({
      items: [folder('dest', 'Destination')],
      nextCursor: null,
    }))
    renderDialog({ listAccessible }, { sessionGeneration: null })

    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    expect(listAccessible).not.toHaveBeenCalled()
    expect(within(dialog).queryByRole('button', { name: 'Destination' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Move' }).hasAttribute('disabled')).toBe(true)
  })
})

describe('GfsMoveDialog pagination', () => {
  it('hides previous-scope folders and selection before the new scope responds', async () => {
    let childCalls = 0
    let releaseNewChildren!: () => void
    const listAccessible = vi.fn(async () => ({
      items: [folder(parentCrumb.resourceId, parentCrumb.name)],
      nextCursor: null,
    }))
    const listChildren = vi.fn((resourceId: string) => {
      if (resourceId !== parentCrumb.resourceId)
        return Promise.resolve({ items: [], nextCursor: null })
      childCalls += 1
      if (childCalls === 1) {
        return Promise.resolve({
          items: [folder('old-destination', 'Old destination')],
          nextCursor: null,
        })
      }
      return new Promise<unknown>(resolve => {
        releaseNewChildren = () =>
          resolve({
            items: [folder('new-destination', 'New destination')],
            nextCursor: null,
          })
      })
    })
    const onMove = vi.fn(async () => undefined)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const makeDialog = (scope: string) => (
      <QueryClientProvider client={queryClient}>
        <GfsMoveDialog
          target={target}
          initialCrumbs={[parentCrumb]}
          sessionScope={scope}
          sessionGeneration={SESSION_GENERATION}
          onMove={onMove}
          onRetryPermissionCheck={vi.fn(async () => undefined)}
          onClose={vi.fn()}
        />
      </QueryClientProvider>
    )
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: { gfs: { listAccessible, listChildren } },
    })
    const view = render(makeDialog('old-environment'))
    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })

    await fireEvent.click(await within(dialog).findByRole('treeitem', { name: 'Old destination' }))
    expect(
      within(dialog)
        .getByRole('button', { name: 'Move here (Old destination)' })
        .hasAttribute('disabled')
    ).toBe(false)

    view.rerender(makeDialog('new-environment'))

    await waitFor(() => expect(childCalls).toBe(2))
    const dialogAfterScopeChange = screen.getByRole('dialog', { name: 'Move file notes.txt' })
    await waitFor(() =>
      expect(
        within(dialogAfterScopeChange).queryByRole('treeitem', { name: 'Old destination' })
      ).toBeNull()
    )
    expect(
      within(dialogAfterScopeChange).queryByRole('button', { name: 'Move here (Old destination)' })
    ).toBeNull()
    expect(
      (within(dialogAfterScopeChange).getByRole('button', { name: 'Move' }) as HTMLButtonElement)
        .disabled
    ).toBe(true)

    await act(async () => {
      releaseNewChildren()
    })
    expect(await within(dialog).findByRole('treeitem', { name: 'New destination' })).toBeTruthy()
  })

  it('purges cached destination rows after an expanded folder is denied', async () => {
    let childReads = 0
    const listAccessible = vi.fn(async () => ({
      items: [folder('folder-1', 'Product')],
      nextCursor: null,
    }))
    const listChildren = vi.fn(async () => {
      childReads += 1
      if (childReads === 1) return { items: [folder('folder-2', 'Assets')], nextCursor: null }
      throw new Error('403 Forbidden: httpStatus=403')
    })
    const { queryClient } = renderDialog({ listAccessible, listChildren })

    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    const tree = await within(dialog).findByRole('tree', {
      name: 'EvenDrive destination folders',
    })
    expect(await within(tree).findByRole('treeitem', { name: 'Product' })).toBeTruthy()
    await fireEvent.click(treeRow('Product', tree).querySelector('.ant-tree-switcher')!)
    expect(await within(tree).findByRole('treeitem', { name: 'Assets' })).toBeTruthy()
    expect(
      queryClient.getQueryCache().find({
        queryKey: desktopQueryKeys.gfsAccessible('anonymous', 'main', SESSION_GENERATION),
        exact: true,
      })
    ).toBeDefined()
    expect(
      queryClient.getQueryCache().find({
        queryKey: desktopQueryKeys.gfsChildren('anonymous', 'folder-1', 'main', SESSION_GENERATION),
        exact: true,
      })
    ).toBeDefined()

    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: desktopQueryKeys.gfsChildren('anonymous', 'folder-1', 'main', SESSION_GENERATION),
      })
    })

    expect(listChildren).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(within(tree).queryByRole('treeitem', { name: 'Assets' })).toBeNull())
    expect(within(tree).getByRole('treeitem', { name: 'Product' })).toBeTruthy()
  })

  it('loads page two of the root destinations and commits a move to a page-two folder', async () => {
    const onMove = vi.fn(async () => undefined)
    let call = 0
    const listAccessible = vi.fn(async () => {
      call += 1
      return call === 1
        ? { items: [folder('arch-1', 'Archive')], nextCursor: 'page-2' }
        : { items: [folder('deep-9', 'Deep Storage')], nextCursor: null }
    })

    renderDialog({ listAccessible }, { onMove })

    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    expect(within(dialog).getByText('Move “notes.txt”')).toBeTruthy()
    expect(within(dialog).queryByText('Suggested')).toBeNull()
    expect(within(dialog).queryByText('Starred')).toBeNull()
    expect(within(dialog).queryByText('All locations')).toBeNull()
    expect(await within(dialog).findByRole('treeitem', { name: 'Archive' })).toBeTruthy()
    // Page two is not silently fetched, but reachable through Load more.
    expect(within(dialog).queryByRole('treeitem', { name: 'Deep Storage' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Load more' })).toBeTruthy()

    await fireEvent.click(within(dialog).getByRole('button', { name: 'Load more' }))

    expect(await within(dialog).findByRole('treeitem', { name: 'Deep Storage' })).toBeTruthy()
    // Page-one rows stay rendered while additional pages load.
    expect(within(dialog).getByRole('treeitem', { name: 'Archive' })).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Load more' })).toBeNull()

    // A page-two destination selects and commits like a page-one row.
    await fireEvent.click(within(dialog).getByRole('treeitem', { name: 'Deep Storage' }))
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Move here (Deep Storage)' }))

    expect(onMove).toHaveBeenCalledWith('deep-9', 'Deep Storage')
  })

  it('keeps the hierarchy visible while expanding and selecting a nested destination', async () => {
    const onMove = vi.fn(async () => undefined)
    const listAccessible = vi.fn(async () => ({
      items: [folder('folder-1', 'Product')],
      nextCursor: null,
    }))
    const listChildren = vi.fn(async (resourceId: string) => {
      if (resourceId === 'folder-1') {
        return { items: [folder('folder-2', 'Assets')], nextCursor: null }
      }
      return { items: [folder('folder-3', 'Reports')], nextCursor: null }
    })

    renderDialog({ listAccessible, listChildren }, { onMove })

    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    const tree = await within(dialog).findByRole('tree', {
      name: 'EvenDrive destination folders',
    })
    expect(await within(tree).findByRole('treeitem', { name: 'Product' })).toBeTruthy()

    await fireEvent.click(treeRow('Product', tree).querySelector('.ant-tree-switcher')!)
    expect(await within(tree).findByRole('treeitem', { name: 'Assets' })).toBeTruthy()
    expect(within(tree).getByRole('treeitem', { name: 'Product' })).toBeTruthy()

    // Selecting a folder also opens it, so the next level is available without
    // leaving the current tree view.
    await fireEvent.click(
      within(tree).getByRole('treeitem', { name: 'Assets' }).querySelector('[data-resource-id]')!
    )
    expect(await within(tree).findByRole('treeitem', { name: /Reports/ })).toBeTruthy()

    await fireEvent.click(
      within(tree)
        .getByRole('treeitem', { name: /Reports/ })
        .querySelector('[data-resource-id]')!
    )
    expect(
      within(tree)
        .getByRole('treeitem', { name: /Reports/ })
        .getAttribute('aria-selected')
    ).toBe('true')
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Move here (Reports)' }))

    expect(onMove).toHaveBeenCalledWith('folder-3', 'Reports')
  })

  it('loads page two inside a child folder listing and keeps cycle prevention', async () => {
    const directoryTarget = { resourceId: 'moved-folder', name: 'Docs', kind: 'directory' as const }
    const onMove = vi.fn(async () => undefined)
    let call = 0
    const listChildren = vi.fn(async () => {
      call += 1
      return call === 1
        ? {
            items: [folder('moved-folder', 'Docs'), folder('arch-1', 'Archive')],
            nextCursor: 'p2',
          }
        : { items: [folder('nested-7', 'Nested Vault')], nextCursor: null }
    })

    renderDialog(
      {
        listAccessible: vi.fn(async () => ({
          items: [folder(parentCrumb.resourceId, parentCrumb.name)],
          nextCursor: null,
        })),
        listChildren,
      },
      { target: directoryTarget, initialCrumbs: [parentCrumb], onMove }
    )

    const dialog = await screen.findByRole('dialog', { name: 'Move folder Docs' })
    expect(await within(dialog).findByRole('treeitem', { name: 'Archive' })).toBeTruthy()
    // The moved resource itself is never offered as a destination — on any page.
    expect(within(dialog).queryByRole('treeitem', { name: 'Docs' })).toBeNull()

    await fireEvent.click(within(dialog).getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(listChildren).toHaveBeenCalledTimes(2))
    expect(listChildren).toHaveBeenNthCalledWith(2, 'folder-1', 'main', 'p2')
    expect(await within(dialog).findByRole('treeitem', { name: 'Nested Vault' })).toBeTruthy()

    await fireEvent.click(within(dialog).getByRole('treeitem', { name: 'Nested Vault' }))
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Move here (Nested Vault)' }))

    expect(onMove).toHaveBeenCalledWith('nested-7', 'Nested Vault')
  })

  it('keeps the empty notice when the listing has no next page', async () => {
    renderDialog({})

    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    expect(await within(dialog).findByText('No folders here.')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('presents a refused destination listing instead of reporting no folders', async () => {
    // Two separate claims the dialog used to make about a 429: the banner read
    // "Error invoking remote method 'gfs:listAccessible'" — our own process
    // boundary — and the tree said there were no folders, which the refused
    // request never established.
    const listAccessible = vi.fn(async () => {
      throw new Error(
        "Error invoking remote method 'gfs:listAccessible': Error: 429 Too Many Requests: " +
          'Too Many Requests httpStatus=429 retryAfterSeconds=7'
      )
    })

    renderDialog({ listAccessible })

    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    // Liveness witness: the listing really ran and really rejected, so the
    // absence of "No folders here." is a presented refusal and not a dialog
    // that never asked.
    expect(listAccessible).toHaveBeenCalled()
    expect(
      await within(dialog).findByText('Too many file requests — try again in 7s.')
    ).toBeTruthy()
    expect(within(dialog).queryByText(/Error invoking remote method/)).toBeNull()
    expect(within(dialog).queryByText('No folders here.')).toBeNull()
    expect(within(dialog).getByText('Destinations could not be listed.')).toBeTruthy()
  })
})

describe('GfsMoveDialog no-op destination guard', () => {
  it('does not preselect the current parent and reports the real current location', async () => {
    const listAccessible = vi.fn(async () => ({
      items: [folder('folder-1', 'Product'), folder('arch-1', 'Archive')],
      nextCursor: null,
    }))

    renderDialog({ listAccessible }, { initialCrumbs: [parentCrumb] })

    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    // The location pill names the folder that CONTAINS the target (the last
    // crumb), never the selection — and the old trap preselected exactly it.
    expect(within(dialog).getByText('Product', { selector: 'strong' })).toBeTruthy()
    expect(within(dialog).getByText('Select a destination folder')).toBeTruthy()
    const moveButton = within(dialog).getByRole('button', { name: 'Move' }) as HTMLButtonElement
    expect(moveButton.disabled).toBe(true)
  })

  it('refuses a no-op move into the folder that already contains the target', async () => {
    const onMove = vi.fn(async () => undefined)
    const listAccessible = vi.fn(async () => ({
      items: [folder('folder-1', 'Product'), folder('arch-1', 'Archive')],
      nextCursor: null,
    }))

    // Row-style target carrying its real parent id (e.g. a root-listed file
    // that actually lives in a shared folder).
    renderDialog(
      { listAccessible },
      {
        onMove,
        target: { ...target, parentResourceId: 'folder-1' },
        initialCrumbs: [],
      }
    )

    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    // No breadcrumb context: the pill is honest about the unknown name.
    expect(within(dialog).getByText('another shared folder')).toBeTruthy()

    const productRow = await within(dialog).findByRole('treeitem', { name: 'Product' })
    await fireEvent.click(productRow)
    const noOpButton = within(dialog).getByRole('button', {
      name: 'Move here (Product)',
    }) as HTMLButtonElement
    expect(noOpButton.disabled).toBe(true)
    expect(within(dialog).getByText(/is already in/)).toBeTruthy()

    // A different destination still commits normally.
    await fireEvent.click(within(dialog).getByRole('treeitem', { name: 'Archive' }))
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Move here (Archive)' }))
    expect(onMove).toHaveBeenCalledWith('arch-1', 'Archive')
    expect(onMove).toHaveBeenCalledTimes(1)
  })
})

describe('GfsMoveDialog close lock', () => {
  const destinations = () =>
    listAccessiblePage([accessibleResource('archive', 'Archive', 'directory')])

  it('keeps closing during busy by default: the owner only drops the presentation', async () => {
    const onClose = vi.fn()
    renderDialog({ listAccessible: destinations }, { busy: true, onClose })
    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })

    const close = within(dialog).getByRole<HTMLButtonElement>('button', {
      name: 'Close move dialog',
    })
    const cancel = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Cancel' })
    expect(close.disabled).toBe(false)
    expect(cancel.disabled).toBe(false)
    fireEvent.click(close)
    fireEvent.click(cancel)
    fireEvent.mouseDown(dialog.parentElement!)
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it('closes on Escape pressed outside the dialog, like its close buttons', async () => {
    const onClose = vi.fn()
    renderDialog({ listAccessible: destinations }, { onClose })
    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    // The dialog takes no initial focus: Escape arrives from the page behind it.
    expect(dialog.contains(document.activeElement)).toBe(false)

    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('disables every close path when locked and keeps the numbered-name choice operable', async () => {
    const onClose = vi.fn()
    let consent!: Promise<boolean>
    const onMoveWithOwnership = vi.fn(
      async (
        _destinationId: string,
        _destinationName: string,
        _isCurrent: () => boolean,
        requestConsent: GfsNumberedNameConsent
      ) => {
        consent = requestConsent('notes (1).txt')
        await consent
      }
    )
    const view = renderDialog(
      { listAccessible: destinations },
      { onClose, onMove: undefined, onMoveWithOwnership }
    )
    const dialog = await screen.findByRole('dialog', { name: 'Move file notes.txt' })
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Archive' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move here (Archive)' }))
    await within(dialog).findByRole('button', { name: 'Move as notes (1).txt' })
    view.rerender(
      <QueryClientProvider client={view.queryClient}>
        <GfsMoveDialog
          target={target}
          sessionScope="anonymous"
          sessionGeneration={SESSION_GENERATION}
          initialCrumbs={[]}
          onMoveWithOwnership={onMoveWithOwnership}
          onRetryPermissionCheck={vi.fn(async () => undefined)}
          onClose={onClose}
          busy
          closeLocked
        />
      </QueryClientProvider>
    )

    const close = within(dialog).getByRole<HTMLButtonElement>('button', {
      name: 'Close move dialog',
    })
    const cancel = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Cancel' })
    expect(close.disabled).toBe(true)
    expect(cancel.disabled).toBe(true)
    fireEvent.click(close)
    fireEvent.click(cancel)
    fireEvent.mouseDown(dialog.parentElement!)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Move file notes.txt' })).toBe(dialog)
    // Escape while locked must not settle the pending numbered-name choice either.
    expect(within(dialog).getByRole('button', { name: 'Move as notes (1).txt' })).toBeTruthy()

    const keep = within(dialog).getByRole<HTMLButtonElement>('button', {
      name: 'Keep current name',
    })
    expect(keep.disabled).toBe(false)
    fireEvent.click(keep)
    await act(async () => {
      expect(await consent).toBe(false)
    })
    expect(within(dialog).queryByRole('button', { name: 'Move as notes (1).txt' })).toBeNull()
  })
})
