import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, Button, Modal, Tree } from 'antd'
import { IconCheck, IconChevronRight, IconClose, IconContexts } from '@components/SidebarNav/icons'
import { GFS_DRIVE_MAIN } from '@constants/gfsBrowser'
import {
  desktopQueryKeys,
  isGfsSessionAuthorityCurrent,
  isGfsSessionGeneration,
} from '@hooks/domain/queryKeys'
import type { GfsBrowserChild } from '@hooks/domain/useGfsBrowserController'
import { describeGfsReadError } from '@lib/gfsGrantErrors'
import { isGfsChildrenDenied, purgeDeniedGfsChildren } from './deniedChildren'
import type { GfsMoveDialogProps, GfsNumberedNameConsent } from './moveDialog.types'

type SelectedDestination = Pick<GfsBrowserChild, 'resourceId' | 'name'>
type GfsMoveFolderSnapshot = {
  children: GfsBrowserChild[]
  error: string | null
  hasLoaded: boolean
  hasMore: boolean
  isFetching: boolean
  isFetchingNextPage: boolean
  fetchNextPage: () => Promise<unknown>
}
type GfsMoveTreeDataNode = {
  key: string
  resourceId: string
  title: ReactNode
  isLeaf: boolean
  selectable: boolean
  children?: GfsMoveTreeDataNode[]
}
/**
 * Both banners in this dialog show server verdicts that crossed Electron IPC,
 * so the raw message opens with `Error invoking remote method 'gfs:…'` — our
 * own process boundary — and renders a 429 as a bare status line. The shared
 * read-plane presenter strips the wrapper and gives a rate limit the same
 * words every other GFS surface uses; everything else passes through, so the
 * server's verdict is never swallowed.
 */
function errorMessage(error: unknown): string | null {
  if (!error) return null
  return describeGfsReadError(error).message
}

function folderItems(items: GfsBrowserChild[], excludedIds: ReadonlySet<string>) {
  return items
    .filter(item => item.kind === 'directory' && !excludedIds.has(item.resourceId))
    .sort((left, right) => left.name.localeCompare(right.name))
}

type GfsMoveFolderQueryLoaderProps = {
  folder: GfsBrowserChild
  ancestors: ReadonlySet<string>
  targetResourceId: string
  scope: string
  sessionGeneration: number | null
  expandedFolderIds: ReadonlySet<string>
  onSnapshotChange: (key: string, snapshot: GfsMoveFolderSnapshot) => void
  onAuthorityFailure?: (message: string, scope: string, sessionGeneration: number) => boolean
}

function GfsMoveFolderQueryLoader({
  folder,
  ancestors,
  targetResourceId,
  scope,
  sessionGeneration,
  expandedFolderIds,
  onSnapshotChange,
  onAuthorityFailure,
}: GfsMoveFolderQueryLoaderProps) {
  const queryClient = useQueryClient()
  const isExpanded = expandedFolderIds.has(folder.resourceId)
  const childQueryKey = desktopQueryKeys.gfsChildren(
    scope,
    folder.resourceId,
    GFS_DRIVE_MAIN,
    sessionGeneration
  )
  const childQuery = useInfiniteQuery({
    queryKey: childQueryKey,
    queryFn: ({ pageParam }) =>
      window.clerum.gfs.listChildren(folder.resourceId, GFS_DRIVE_MAIN, pageParam),
    enabled: Boolean(scope) && isExpanded && isGfsSessionGeneration(sessionGeneration),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: lastPage => lastPage.nextCursor ?? undefined,
  })
  const childDenied = isGfsChildrenDenied(childQuery.error, childQuery.data)
  const childError = childDenied
    ? 'This folder is no longer available.'
    : errorMessage(childQuery.error)
  const childFolders = useMemo(
    () =>
      childDenied
        ? []
        : folderItems(
            (childQuery.data?.pages ?? []).flatMap(page => page.items),
            new Set([targetResourceId, ...ancestors])
          ),
    [ancestors, childDenied, childQuery.data, targetResourceId]
  )
  const fetchNextPage = useCallback(() => childQuery.fetchNextPage(), [childQuery.fetchNextPage])
  const registryKey = `${scope}:${sessionGeneration ?? 'none'}:${targetResourceId}:${folder.resourceId}`
  const snapshot: GfsMoveFolderSnapshot = {
    children: childFolders,
    error: childError,
    hasLoaded: Boolean(childQuery.data),
    hasMore: Boolean(childQuery.hasNextPage),
    isFetching: childQuery.isFetching,
    isFetchingNextPage: childQuery.isFetchingNextPage,
    fetchNextPage,
  }
  useEffect(() => {
    onSnapshotChange(registryKey, snapshot)
  }, [
    onSnapshotChange,
    registryKey,
    snapshot.children,
    snapshot.error,
    snapshot.hasLoaded,
    snapshot.hasMore,
    snapshot.isFetching,
    snapshot.isFetchingNextPage,
    fetchNextPage,
  ])
  const authorityRef = useRef({ scope, generation: sessionGeneration })
  authorityRef.current = { scope, generation: sessionGeneration }
  const isAuthorityCurrent = () =>
    isGfsSessionGeneration(sessionGeneration) &&
    isGfsSessionAuthorityCurrent(
      scope,
      sessionGeneration,
      authorityRef.current.scope,
      authorityRef.current.generation
    )

  useEffect(() => {
    if (!isAuthorityCurrent()) return
    if (childQuery.error) purgeDeniedGfsChildren(queryClient, childQueryKey, childQuery.error)
    if (childError && isGfsSessionGeneration(sessionGeneration)) {
      onAuthorityFailure?.(childError, scope, sessionGeneration)
    }
  }, [
    childError,
    childQuery.error,
    childQueryKey,
    onAuthorityFailure,
    queryClient,
    scope,
    sessionGeneration,
  ])

  return (
    <div aria-hidden="true" hidden>
      {childFolders.map(child => (
        <GfsMoveFolderQueryLoader
          ancestors={new Set([...ancestors, folder.resourceId])}
          expandedFolderIds={expandedFolderIds}
          folder={child}
          key={child.resourceId}
          onAuthorityFailure={onAuthorityFailure}
          onSnapshotChange={onSnapshotChange}
          scope={scope}
          sessionGeneration={sessionGeneration}
          targetResourceId={targetResourceId}
        />
      ))}
    </div>
  )
}

/**
 * Folder-picker dialog for moving a gfs resource (PATCH newParentId). The
 * picker keeps accessible roots in view and expands child folders inline,
 * reusing the Files page's TanStack keys so already-loaded folders render
 * instantly and stay coherent with the page.
 *
 * Cycle safety: "Move here" is disabled while the dialog path passes through
 * the target itself (a folder cannot move into its own subtree — the server
 * would reject it with path_invalid). Move AUTHORITY is parent-relative and
 * enforced server-side; a 403/412 from the commit surfaces as an in-dialog
 * banner so the user can pick a different folder without reopening.
 */
export function GfsMoveDialog({
  target,
  sessionScope,
  sessionGeneration,
  initialCrumbs,
  onMove,
  onMoveWithOwnership,
  onRetryPermissionCheck,
  onClose,
  busy = false,
  closeLocked = false,
  permissionStatus = null,
  onAuthorityFailure,
}: GfsMoveDialogProps) {
  const initialDestination = initialCrumbs[initialCrumbs.length - 1]
  // The folder that already contains the target. Row moves carry the real
  // parent id; for the current resource the sliced crumbs end at its parent.
  // Selecting it as the destination is a no-op the server accepts (it bumps
  // the version and changes nothing), so the dialog must refuse it instead
  // of confirming a "successful" move that visibly changed nothing.
  const currentParentId =
    typeof target.parentResourceId === 'string'
      ? target.parentResourceId
      : initialDestination && initialDestination.resourceId !== target.resourceId
        ? initialDestination.resourceId
        : null
  const currentParentName =
    initialDestination && initialDestination.resourceId === currentParentId
      ? initialDestination.name
      : null
  const scope = sessionScope ?? ''
  const authorityRef = useRef({ scope, generation: sessionGeneration })
  authorityRef.current = { scope, generation: sessionGeneration }
  const isAuthorityCurrent = () =>
    Boolean(sessionScope) &&
    isGfsSessionAuthorityCurrent(
      sessionScope ?? null,
      sessionGeneration,
      authorityRef.current.scope,
      authorityRef.current.generation
    )
  const [expandedFolderIds, setExpandedFolderIds] = useState<Set<string>>(
    () => new Set(initialCrumbs.map(crumb => crumb.resourceId))
  )
  const [folderSnapshots, setFolderSnapshots] = useState<Record<string, GfsMoveFolderSnapshot>>({})
  const onSnapshotChange = useCallback((key: string, snapshot: GfsMoveFolderSnapshot) => {
    setFolderSnapshots(previous => {
      const current = previous[key]
      if (
        current &&
        current.children.length === snapshot.children.length &&
        current.children.every((child, index) => child === snapshot.children[index]) &&
        current.error === snapshot.error &&
        current.hasLoaded === snapshot.hasLoaded &&
        current.hasMore === snapshot.hasMore &&
        current.isFetching === snapshot.isFetching &&
        current.isFetchingNextPage === snapshot.isFetchingNextPage &&
        current.fetchNextPage === snapshot.fetchNextPage
      ) {
        return previous
      }
      return { ...previous, [key]: snapshot }
    })
  }, [])
  const [selectedDestination, setSelectedDestination] = useState<SelectedDestination | null>(
    // Never preselect the target's own folder — in every entry path the last
    // crumb IS the current parent, so the old preselect only ever armed the
    // no-op move described above.
    () =>
      initialDestination &&
      initialDestination.resourceId !== target.resourceId &&
      initialDestination.resourceId !== currentParentId
        ? { resourceId: initialDestination.resourceId, name: initialDestination.name }
        : null
  )
  const [error, setError] = useState<string | null>(null)
  const [permissionCheckSucceeded, setPermissionCheckSucceeded] = useState(false)
  const [numberedNameProposal, setNumberedNameProposal] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const numberedNameConsentRef = useRef<((accepted: boolean) => void) | null>(null)
  const selectedDestinationRef = useRef(selectedDestination)
  selectedDestinationRef.current = selectedDestination
  const dialogIdentity = {
    scope,
    sessionGeneration,
    resourceId: target.resourceId,
    name: target.name,
    kind: target.kind,
  }
  const dialogIdentityRef = useRef(dialogIdentity)
  const previousDialogIdentityRef = useRef(dialogIdentity)
  dialogIdentityRef.current = dialogIdentity
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      numberedNameConsentRef.current?.(false)
      numberedNameConsentRef.current = null
    }
  }, [])
  const settleNumberedNameConsent = useCallback((accepted: boolean) => {
    const resolve = numberedNameConsentRef.current
    numberedNameConsentRef.current = null
    setNumberedNameProposal(null)
    resolve?.(accepted)
  }, [])
  const closeDialog = () => {
    if (closeLocked) return
    settleNumberedNameConsent(false)
    onClose()
  }
  // On window, like the other GFS dialogs: the dialog takes no initial focus,
  // so a listener on its panel would miss an Escape pressed from the page.
  useEffect(() => {
    const previousIdentity = previousDialogIdentityRef.current
    const currentIdentity = dialogIdentityRef.current
    if (
      previousIdentity.scope !== currentIdentity.scope ||
      previousIdentity.sessionGeneration !== currentIdentity.sessionGeneration ||
      previousIdentity.resourceId !== currentIdentity.resourceId ||
      previousIdentity.name !== currentIdentity.name ||
      previousIdentity.kind !== currentIdentity.kind
    ) {
      settleNumberedNameConsent(false)
    }
    previousDialogIdentityRef.current = currentIdentity
  }, [
    scope,
    sessionGeneration,
    target.kind,
    target.name,
    target.resourceId,
    settleNumberedNameConsent,
  ])
  const accessibleQuery = useInfiniteQuery({
    queryKey: desktopQueryKeys.gfsAccessible(scope, GFS_DRIVE_MAIN, sessionGeneration),
    queryFn: ({ pageParam }) => {
      const listAccessible = window.clerum?.gfs?.listAccessible
      return typeof listAccessible === 'function'
        ? listAccessible(GFS_DRIVE_MAIN, pageParam)
        : Promise.resolve({ items: [], nextCursor: null })
    },
    enabled: Boolean(sessionScope) && isGfsSessionGeneration(sessionGeneration),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: lastPage => lastPage.nextCursor ?? undefined,
  })
  const rootFolders = useMemo(() => {
    const accessibleFolders = (accessibleQuery.data?.pages ?? [])
      .flatMap(page => page.items)
      .map(item => ({
        ...item,
        drive: item.drive ?? GFS_DRIVE_MAIN,
        parentResourceId: item.parentResourceId ?? null,
      }))
      .filter(item => item.kind === 'directory')
    const currentPathRoot = initialCrumbs[0]
    if (
      currentPathRoot?.kind === 'directory' &&
      !accessibleFolders.some(folder => folder.resourceId === currentPathRoot.resourceId)
    ) {
      accessibleFolders.unshift({
        ...currentPathRoot,
        rid: currentPathRoot.resourceId,
        drive: GFS_DRIVE_MAIN,
        parentResourceId: null,
        path: null,
      })
    }
    const accessibleFolderIds = new Set(accessibleFolders.map(folder => folder.resourceId))
    const roots = accessibleFolders.filter(
      folder => !folder.parentResourceId || !accessibleFolderIds.has(folder.parentResourceId)
    )
    return folderItems(roots, new Set([target.resourceId]))
  }, [accessibleQuery.data, initialCrumbs, target.resourceId])

  const listError = errorMessage(accessibleQuery.error)
  const loadingRoots = accessibleQuery.isFetching && rootFolders.length === 0
  const pathPassesThroughTarget =
    initialCrumbs.some(crumb => crumb.resourceId === target.resourceId) ||
    selectedDestination?.resourceId === target.resourceId
  const isNoOpDestination = Boolean(
    selectedDestination && selectedDestination.resourceId === currentParentId
  )

  // Destination listings are session-scoped GFS reads: an authority failure
  // here must reach the same fail-closed boundary as the page's queries (the
  // page then closes this dialog via its revocation effect). Policy errors
  // return false and render as the dialog's in-place banner below.
  useEffect(() => {
    if (
      listError &&
      isAuthorityCurrent() &&
      isGfsSessionGeneration(sessionGeneration) &&
      sessionScope
    ) {
      onAuthorityFailure?.(listError, sessionScope, sessionGeneration)
    }
  }, [listError, onAuthorityFailure, sessionGeneration, sessionScope])

  const toggleFolder = (resourceId: string) => {
    setError(null)
    setExpandedFolderIds(previous => {
      const next = new Set(previous)
      if (next.has(resourceId)) next.delete(resourceId)
      else next.add(resourceId)
      return next
    })
  }

  const selectFolder = (folder: GfsBrowserChild) => {
    settleNumberedNameConsent(false)
    setError(null)
    setPermissionCheckSucceeded(false)
    setSelectedDestination({ resourceId: folder.resourceId, name: folder.name })
    setExpandedFolderIds(previous => {
      if (previous.has(folder.resourceId)) return previous
      return new Set(previous).add(folder.resourceId)
    })
  }

  const isCurrentDestination = (destination: SelectedDestination) => {
    const expectedIdentity = dialogIdentityRef.current
    return () => {
      const currentIdentity = dialogIdentityRef.current
      return (
        mountedRef.current &&
        Boolean(sessionScope) &&
        isGfsSessionGeneration(sessionGeneration) &&
        isAuthorityCurrent() &&
        selectedDestinationRef.current?.resourceId === destination.resourceId &&
        selectedDestinationRef.current.name === destination.name &&
        currentIdentity.scope === expectedIdentity.scope &&
        currentIdentity.sessionGeneration === expectedIdentity.sessionGeneration &&
        currentIdentity.resourceId === expectedIdentity.resourceId &&
        currentIdentity.name === expectedIdentity.name &&
        currentIdentity.kind === expectedIdentity.kind
      )
    }
  }

  const commit = async () => {
    const destination = selectedDestination
    if (!destination) return
    const isCurrent = isCurrentDestination(destination)
    const requestNumberedNameConsent: GfsNumberedNameConsent = proposedName =>
      new Promise(resolve => {
        if (!isCurrent()) {
          resolve(false)
          return
        }
        numberedNameConsentRef.current?.(false)
        numberedNameConsentRef.current = resolve
        setError(null)
        setNumberedNameProposal(proposedName)
      })
    if (!isCurrent()) return
    setError(null)
    setPermissionCheckSucceeded(false)
    try {
      if (onMoveWithOwnership) {
        await onMoveWithOwnership(
          destination.resourceId,
          destination.name,
          isCurrent,
          requestNumberedNameConsent
        )
      } else if (onMove) {
        await onMove(destination.resourceId, destination.name)
      } else {
        throw new Error('Move dialog requires a commit handler')
      }
    } catch (moveError) {
      if (isCurrent()) setError(errorMessage(moveError))
    }
  }

  const retryPermissionCheck = async () => {
    const destination = selectedDestination
    if (!destination) return
    const isCurrent = isCurrentDestination(destination)
    if (!isCurrent()) return
    setError(null)
    setPermissionCheckSucceeded(false)
    try {
      await onRetryPermissionCheck(destination.resourceId, destination.name, isCurrent)
      if (isCurrent()) setPermissionCheckSucceeded(true)
    } catch (retryError) {
      if (isCurrent()) setError(errorMessage(retryError))
    }
  }

  const snapshotKey = (resourceId: string) =>
    `${scope}:${sessionGeneration ?? 'none'}:${target.resourceId}:${resourceId}`
  const folderById = new Map<string, GfsBrowserChild>()
  const makeTreeData = (
    folders: GfsBrowserChild[],
    ancestors: ReadonlySet<string>,
    path: readonly string[]
  ): GfsMoveTreeDataNode[] =>
    folders.map(folder => {
      folderById.set(folder.resourceId, folder)
      const snapshot = folderSnapshots[snapshotKey(folder.resourceId)]
      const children = snapshot?.children ?? []
      const nextAncestors = new Set(ancestors)
      nextAncestors.add(folder.resourceId)
      const nodeKey = JSON.stringify([...path, folder.resourceId])
      const childNodes = makeTreeData(children, nextAncestors, [...path, folder.resourceId])
      if (snapshot?.error) {
        childNodes.push({
          key: `error:${nodeKey}`,
          resourceId: `error:${folder.resourceId}`,
          title: <Alert title={snapshot.error} showIcon type="error" />,
          isLeaf: true,
          selectable: false,
        })
      }
      if (snapshot?.isFetching && !snapshot.hasLoaded) {
        childNodes.push({
          key: `loading:${nodeKey}`,
          resourceId: `loading:${folder.resourceId}`,
          title: (
            <span className="muted" role="status">
              Loading subfolders…
            </span>
          ),
          isLeaf: true,
          selectable: false,
        })
      }
      if (snapshot?.hasMore) {
        childNodes.push({
          key: `more:${nodeKey}`,
          resourceId: `more:${folder.resourceId}`,
          title: (
            <Button
              loading={snapshot.isFetchingNextPage}
              onClick={event => {
                event.stopPropagation()
                void snapshot.fetchNextPage()
              }}
              size="small"
              type="default"
            >
              Load more
            </Button>
          ),
          isLeaf: true,
          selectable: false,
        })
      }
      if (snapshot?.hasLoaded && !snapshot.error && children.length === 0 && !snapshot.hasMore) {
        childNodes.push({
          key: `empty:${nodeKey}`,
          resourceId: `empty:${folder.resourceId}`,
          title: <span className="muted">No subfolders.</span>,
          isLeaf: true,
          selectable: false,
        })
      }
      const isLeaf = Boolean(
        snapshot?.hasLoaded && !snapshot.error && !snapshot.hasMore && childNodes.length === 0
      )
      return {
        key: nodeKey,
        resourceId: folder.resourceId,
        isLeaf,
        selectable: true,
        title: (
          <div className="da-gfs-move-dialog__tree-item-title">
            <div className="da-gfs-move-dialog__tree-row">
              {!isLeaf ? (
                <Button
                  aria-expanded={expandedFolderIds.has(folder.resourceId)}
                  className={`da-gfs-move-dialog__tree-toggle${expandedFolderIds.has(folder.resourceId) ? ' is-expanded' : ''}`}
                  aria-label={`${expandedFolderIds.has(folder.resourceId) ? 'Collapse' : 'Expand'} ${folder.name}`}
                  htmlType="button"
                  icon={<IconChevronRight />}
                  onClick={event => {
                    event.stopPropagation()
                    toggleFolder(folder.resourceId)
                  }}
                  size="small"
                  type="text"
                />
              ) : (
                <span className="da-gfs-move-dialog__tree-toggle-placeholder" aria-hidden="true" />
              )}
              <Button
                aria-selected={selectedDestination?.resourceId === folder.resourceId}
                block
                className="da-gfs-move-dialog__tree-select"
                htmlType="button"
                onClick={event => {
                  event.stopPropagation()
                  selectFolder(folder)
                }}
                size="small"
                type="text"
              >
                <span className="da-gfs-move-dialog__tree-folder-icon" aria-hidden="true">
                  <IconContexts />
                </span>
                <span className="da-gfs-move-dialog__tree-folder-name">{folder.name}</span>
                <span className="da-gfs-move-dialog__tree-selected-icon" aria-hidden="true">
                  {selectedDestination?.resourceId === folder.resourceId ? <IconCheck /> : null}
                </span>
              </Button>
            </div>
          </div>
        ),
        ...(childNodes.length ? { children: childNodes } : {}),
      }
    })
  const treeData = makeTreeData(rootFolders, new Set(), [])
  const treeKeys = new Map<string, string>()
  const collectTreeKeys = (nodes: GfsMoveTreeDataNode[]) => {
    for (const node of nodes) {
      if (
        !node.key.startsWith('more:') &&
        !node.key.startsWith('error:') &&
        !node.key.startsWith('loading:') &&
        !node.key.startsWith('empty:')
      )
        treeKeys.set(node.key, node.resourceId)
      if (node.children) collectTreeKeys(node.children)
    }
  }
  collectTreeKeys(treeData)

  return (
    <Modal
      open
      aria-label={`Move ${target.kind === 'directory' ? 'folder' : 'file'} ${target.name}`}
      centered
      classNames={{ root: 'da-gfs-manage-modal' }}
      closable={false}
      footer={null}
      keyboard={!closeLocked}
      mask={{ closable: !closeLocked }}
      onCancel={closeDialog}
      styles={{
        container: { padding: 0, background: 'transparent', boxShadow: 'none' },
        body: { padding: 0 },
      }}
      title={
        <span className="visually-hidden">
          Move {target.kind === 'directory' ? 'folder' : 'file'} {target.name}
        </span>
      }
      width={680}
    >
      <section className="da-gfs-manage-dialog da-gfs-move-dialog">
        <header className="da-gfs-manage-dialog__header">
          <span className="da-gfs-manage-dialog__icon" aria-hidden="true">
            <IconContexts />
          </span>
          <span className="da-gfs-manage-dialog__heading">
            <h3>Move “{target.name}”</h3>
          </span>
          <span className="da-gfs-manage-dialog__top-actions">
            <Button
              disabled={closeLocked}
              aria-label="Close move dialog"
              htmlType="button"
              icon={<IconClose />}
              onClick={closeDialog}
              size="small"
              type="text"
            />
          </span>
        </header>
        <div className="da-gfs-manage-dialog__body">
          {permissionStatus === 'checking' ? (
            <p className="muted" role="status">
              Checking permissions…
            </p>
          ) : null}
          {error ? <Alert title={error} showIcon type="error" /> : null}
          {permissionCheckSucceeded ? (
            <p className="muted" role="status">
              Permissions verified. Select Move to confirm.
            </p>
          ) : null}
          {permissionStatus === 'failed' ? (
            <Button
              disabled={busy || !selectedDestination || !isAuthorityCurrent()}
              onClick={() => void retryPermissionCheck()}
              size="small"
              type="default"
            >
              Retry permission check
            </Button>
          ) : null}
          {numberedNameProposal ? (
            <div
              aria-label="Confirm numbered name for Move"
              className="da-gfs-move-dialog__numbered-name-consent"
              role="group"
            >
              <p role="status">
                This name already exists in {selectedDestination?.name}. Move it as{' '}
                <strong>{numberedNameProposal}</strong>?
              </p>
              <div className="da-gfs-move-dialog__action-buttons">
                <Button htmlType="button" onClick={() => settleNumberedNameConsent(true)}>
                  Move as {numberedNameProposal}
                </Button>
                <Button
                  htmlType="button"
                  onClick={() => settleNumberedNameConsent(false)}
                  type="default"
                >
                  Keep current name
                </Button>
              </div>
            </div>
          ) : null}
          {listError ? <Alert title={listError} showIcon type="error" /> : null}
          <div className="da-gfs-move-dialog__current-location">
            <span>Current location:</span>
            <span className="da-gfs-move-dialog__location-pill">
              <IconContexts />
              <strong>
                {currentParentName ??
                  (currentParentId ? 'another shared folder' : 'Shared with me')}
              </strong>
            </span>
          </div>
          <div className="da-gfs-move-dialog__tree-heading">
            <span className="da-gfs-move-dialog__tree-heading-copy">
              <strong>Shared with me</strong>
            </span>
          </div>
          <div className="da-gfs-move-dialog__tree-shell">
            {loadingRoots ? (
              <p className="muted" role="status">
                Loading folders…
              </p>
            ) : null}
            {!loadingRoots && rootFolders.length === 0 && !accessibleQuery.hasNextPage ? (
              // A refused listing is not an absence of folders. The banner
              // above already states the failure, so this only has to stop
              // contradicting it — asserting "no folders" next to an error the
              // user is reading is how a 429 ends up looking like an empty
              // library.
              <p className="muted">
                {listError ? 'Destinations could not be listed.' : 'No folders here.'}
              </p>
            ) : null}
            <Tree
              aria-label="EvenDrive destination folders"
              blockNode
              className="da-gfs-move-dialog__tree"
              expandedKeys={[...treeKeys.entries()]
                .filter(([, resourceId]) => expandedFolderIds.has(resourceId))
                .map(([key]) => key)}
              selectable
              selectedKeys={
                selectedDestination
                  ? [...treeKeys.entries()]
                      .filter(([, resourceId]) => resourceId === selectedDestination.resourceId)
                      .map(([key]) => key)
                  : []
              }
              showIcon={false}
              treeData={treeData}
              onExpand={keys =>
                setExpandedFolderIds(
                  new Set(
                    keys
                      .map(key => treeKeys.get(String(key)))
                      .filter((resourceId): resourceId is string => Boolean(resourceId))
                  )
                )
              }
              onSelect={(_keys, info) => {
                const resourceId = treeKeys.get(String(info.node.key))
                const folder = resourceId ? folderById.get(resourceId) : undefined
                if (folder) selectFolder(folder)
              }}
              switcherIcon={<IconChevronRight />}
            />
            <div aria-hidden="true" hidden>
              {rootFolders.map(folder => (
                <GfsMoveFolderQueryLoader
                  ancestors={new Set()}
                  expandedFolderIds={expandedFolderIds}
                  folder={folder}
                  key={folder.resourceId}
                  onAuthorityFailure={onAuthorityFailure}
                  onSnapshotChange={onSnapshotChange}
                  scope={scope}
                  sessionGeneration={sessionGeneration}
                  targetResourceId={target.resourceId}
                />
              ))}
            </div>
            {accessibleQuery.hasNextPage ? (
              <div className="da-gfs-move-dialog__tree-more">
                <Button
                  loading={accessibleQuery.isFetchingNextPage}
                  onClick={() => void accessibleQuery.fetchNextPage()}
                  size="small"
                  type="default"
                >
                  Load more
                </Button>
              </div>
            ) : null}
          </div>
          <div className="da-gfs-move-dialog__actions">
            <span className="da-gfs-move-dialog__selection" aria-live="polite">
              {selectedDestination ? (
                <>
                  Move to <strong>{selectedDestination.name}</strong>
                </>
              ) : (
                'Select a destination folder'
              )}
            </span>
            <span className="da-gfs-move-dialog__action-buttons">
              <Button disabled={closeLocked} htmlType="button" onClick={closeDialog} type="text">
                Cancel
              </Button>
              <Button
                aria-label={
                  selectedDestination ? `Move here (${selectedDestination.name})` : 'Move'
                }
                disabled={
                  busy ||
                  !isAuthorityCurrent() ||
                  numberedNameProposal !== null ||
                  !selectedDestination ||
                  pathPassesThroughTarget ||
                  isNoOpDestination
                }
                loading={busy}
                onClick={() => void commit()}
                htmlType="button"
                type="primary"
              >
                Move
              </Button>
            </span>
          </div>
          {pathPassesThroughTarget ? (
            <p className="muted">A folder can’t be moved into its own subtree.</p>
          ) : null}
          {isNoOpDestination ? (
            <p className="muted">
              {target.name} is already in {currentParentName ?? 'the folder you selected'} — pick a
              different destination.
            </p>
          ) : null}
        </div>
      </section>
    </Modal>
  )
}
