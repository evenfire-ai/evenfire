import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, Button as AntButton, Tag, Tree } from 'antd'
import { useGfsActionHost } from '@components/GfsActionHost/context'
import type { GfsHostActionId, GfsHostActionTarget } from '@components/GfsActionHost/types'
import { GfsFileIcon } from '@components/GfsFileIcon'
import { GfsResourceMenu } from '@components/GfsResourceMenu'
import { IconCheck } from '@components/SidebarNav/icons'
import {
  FOLDER_HOVER_EXPAND_DELAY_MS,
  GFS_DRIVE_MAIN,
  GFS_RESOURCE_DRAG_TYPE,
} from '@constants/gfsBrowser'
import {
  desktopQueryKeys,
  isGfsSessionAuthorityCurrent,
  isGfsSessionGeneration,
} from '@hooks/domain/queryKeys'
import {
  type GfsBrowserChild,
  type GfsCrumb,
  useGfsBrowserController,
} from '@hooks/domain/useGfsBrowserController'
import { readCachedGfsChildNames } from '@lib/gfsCachedChildNames'
import { saveGfsFileToDisk } from '@lib/gfsDownload'
import { fetchGfsAuthority } from '@lib/gfsFreshPermissions'
import { resolveGfsPreview } from '@lib/gfsPreview'
import { sidebarRowActionOptions } from '@lib/gfsResourceActionSurfaces'
import { buildGfsResourceActions, getGfsMenuActions } from '@lib/gfsResourceActions'
import { gfsRowActionAvailability } from '@lib/gfsRowActionAvailability'
import { sanitizeAppTabTitle } from '@lib/sanitizeAppTabTitle'
import { isGfsChildrenDenied, purgeDeniedGfsChildren } from '@/gfs/deniedChildren'
import { useGfsDragAdjudication } from '@/gfs/dragAdjudication'
import { ownsGfsDrop } from '@/gfs/dragOwnership'
import type { GfsDragSource, GfsDropVerdict } from '@/gfs/dragSession'
import { useGfsDragSession } from '@/gfs/dragSession'
import {
  GFS_DROP_SESSION_LOST_MESSAGE,
  gfsDropVerdictLiveAnnouncement,
  gfsDropVerdictReason,
  mayPaintGfsSessionLostBanner,
  presentGfsDropRefusal,
  sameGfsDropVerdict,
} from '@/gfs/dropVerdict'
import { commitGfsExplicitMove } from '@/gfs/explicitMoveDialog'
import type { GfsExplicitMoveCommitOptions } from '@/gfs/explicitMoveDialog.types'
import { GfsMoveConfirmDialog } from '@/gfs/moveConfirmDialog'
import { IconChevronRight, IconContexts } from '../icons'
import type {
  FileExplorerMenuAnchor,
  FileExplorerNodeProps,
  FileExplorerRowMenu,
  FileExplorerTreeProps,
  VisibleExpandedFolder,
} from './types'

// A folder's single-click (toggle) must not act before we know a double-click
// (open its files tab) is not coming, so it is deferred by this window to let a
// double-click cancel it first. Files have no such ambiguity — a single-click
// activates them immediately — so this delay applies to folders only.
const DOUBLE_CLICK_DELAY_MS = 250

type FileExplorerTreeDataNode = {
  key: string
  resourceId: string
  title: React.ReactNode
  isLeaf: boolean
  selectable: boolean
  children?: FileExplorerTreeDataNode[]
}
const FileExplorerTreeViewContext = createContext<{
  expandedIds: ReadonlySet<string>
  selectedId: string | null
} | null>(null)

function errorMessage(error: unknown): string | null {
  if (!error) return null
  return error instanceof Error ? error.message : String(error)
}

// A GFS name is externally controlled (anyone who can write to a shared drive the
// viewer sees), so it must not reach the sidebar chrome raw: bidi overrides can
// disguise an extension, zero-width code points spoof a trusted file, control
// chars corrupt the tree. Clean it with the same sanitizer the workspace-tab
// titles use, before it lands in a visible label, an accessible name, or a toast.
// The raw name is still used for the real on-disk download and for the icon's
// extension parsing — neither is a display surface.
function displayName(name: string): string {
  return sanitizeAppTabTitle(name) || 'Unnamed'
}

function rowAnchor(row: HTMLElement): FileExplorerMenuAnchor {
  const rect = row.getBoundingClientRect()
  return { x: rect.left, y: rect.bottom }
}

/** Pre-order comparison of two sibling-index paths: the order rows appear on screen. */
function compareVisibleOrder(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!
  }
  return left.length - right.length
}

/** Folders first, then files, each alphabetical — the VSCode tree ordering. */
function sortTreeItems(items: GfsBrowserChild[]): GfsBrowserChild[] {
  return [...items].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1
    return left.name.localeCompare(right.name)
  })
}

/**
 * One node of the sidebar file explorer. Extracted from `GfsMoveTreeFolder`
 * (recursion, expand `Set`, lazy per-node `gfsChildren` fetch, "Load more",
 * ARIA tree roles) but, unlike the move picker, it lists BOTH folders and files.
 * Gestures differ by kind: a file activates on single-click (open its preview,
 * or download when it is not previewable); a folder toggles expand/collapse on
 * single-click and opens its files tab on double-click. Enter activates either.
 * Files AND folders are draggable (rev-2 D1); directory rows are move targets,
 * and a hover-dwelling collapsed folder expands through its existing loader.
 */
function FileExplorerNode({
  node,
  visibleOrder,
  onExpandedFolderVisibility,
  scope,
  sessionGeneration,
  accessActive,
  expandedIds,
  selectedId,
  movingResourceId,
  hostMovingResourceId,
  ancestorIds,
  ancestorCrumbs,
  dropState,
  dropStatesByResourceId,
  onChildrenChange,
  dragSourceName,
  onToggle,
  onActivateFolder,
  onActivateFile,
  onAuthorityFailure,
  onNodeDragStart,
  onNodeDragEnd,
  onNodeDragOver,
  onNodeDragLeave,
  onNodeDrop,
  onRequestMenu,
}: FileExplorerNodeProps) {
  const queryClient = useQueryClient()
  const treeView = useContext(FileExplorerTreeViewContext)
  const currentExpandedIds = treeView?.expandedIds ?? expandedIds
  const currentSelectedId = treeView?.selectedId ?? selectedId
  const isDirectory = node.kind === 'directory'
  const isExpanded = isDirectory && currentExpandedIds.has(node.resourceId)
  const isSelected = currentSelectedId === node.resourceId
  const visibleOrderKey = visibleOrder.join('.')
  useEffect(() => {
    if (!isExpanded) return
    // Keyed per rendered copy: nested grants render one folder both as a root
    // and as a child, and one copy unmounting must not drop the other's entry.
    const instanceKey = `${visibleOrderKey}|${node.resourceId}`
    onExpandedFolderVisibility(instanceKey, { gfsUri: node.gfsUri, order: visibleOrder })
    return () => onExpandedFolderVisibility(instanceKey, null)
    // visibleOrder is a fresh array each render; its content is visibleOrderKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isExpanded, node.gfsUri, node.resourceId, onExpandedFolderVisibility, visibleOrderKey])
  const label = displayName(node.name)
  // Server-computed: the row is visible but the session cannot read it (a
  // folder grant without inheritance; a file whose parent does not inherit).
  // Mark it so it does not look actionable, and let the activate handlers
  // refuse it with a toast instead of a later download/preview 403. Absent
  // (older servers) is treated as unknown, not unreadable.
  const isUnreadable = node.readable === false

  const childQueryKey = desktopQueryKeys.gfsChildren(
    scope,
    node.resourceId,
    GFS_DRIVE_MAIN,
    sessionGeneration
  )
  const childQuery = useInfiniteQuery({
    queryKey: childQueryKey,
    queryFn: ({ pageParam }) =>
      window.clerum.gfs.listChildren(node.resourceId, GFS_DRIVE_MAIN, pageParam),
    // Gate on live access as the controller's own children query does: a revoked
    // session fetches nothing (the subtree also unmounts as accessibleResources
    // empties, but this keeps the guard robust to future refactors).
    enabled: isExpanded && accessActive && isGfsSessionGeneration(sessionGeneration),
    // Folder contents change out-of-band: agents with host grants, other
    // sessions, and operator writes never pass through this client. The sidebar
    // is a persistent surface, so under the app's Infinity staleTime an expanded
    // folder would otherwise serve its first page forever — removed files linger
    // and new files never appear until a hard reload. Revalidate on revisit and
    // window focus, matching the controller's own children query.
    // The observer stays mounted while collapsed. Re-enabling it must also
    // refresh cached children, which Infinity staleTime would consider fresh.
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    initialPageParam: undefined as string | undefined,
    getNextPageParam: lastPage => lastPage.nextCursor ?? undefined,
  })
  const childDenied = isGfsChildrenDenied(childQuery.error, childQuery.data)
  const childError = childDenied
    ? 'This folder is no longer available.'
    : errorMessage(childQuery.error)
  const childItems = useMemo(
    () =>
      childDenied ? [] : sortTreeItems((childQuery.data?.pages ?? []).flatMap(page => page.items)),
    [childDenied, childQuery.data]
  )
  useEffect(() => {
    onChildrenChange(node.resourceId, childItems)
  }, [childItems, node.resourceId, onChildrenChange])

  useEffect(() => {
    if (!childQuery.error || !isGfsSessionGeneration(sessionGeneration)) return
    purgeDeniedGfsChildren(queryClient, childQueryKey, childQuery.error)
    if (childError) onAuthorityFailure(childError, scope, sessionGeneration)
  }, [
    childError,
    childQuery.error,
    childQueryKey,
    onAuthorityFailure,
    queryClient,
    scope,
    sessionGeneration,
  ])

  // Deferred folder toggle: cancelled by a double-click within the window.
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearClickTimer = useCallback(() => {
    if (clickTimerRef.current !== null) {
      clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }
  }, [])
  useEffect(() => clearClickTimer, [clearClickTimer])

  const runActivate = useCallback(() => {
    if (isDirectory) onActivateFolder(node)
    else onActivateFile(node)
  }, [isDirectory, node, onActivateFile, onActivateFolder])

  const handleRowClick = useCallback(() => {
    clearClickTimer()
    // A file has no single/double-click ambiguity: single-click activates it
    // (open preview, or download when not previewable) immediately — no delay.
    // A double-click on a file just re-activates it idempotently. onActivateFile
    // also selects the node, so selection still follows a file's single-click.
    if (!isDirectory) {
      runActivate()
      return
    }
    // A folder's single-click toggles expand/collapse, but that is deferred so a
    // double-click (open its files tab) can cancel the toggle first.
    clickTimerRef.current = setTimeout(() => {
      clickTimerRef.current = null
      onToggle(node.resourceId)
    }, DOUBLE_CLICK_DELAY_MS)
  }, [clearClickTimer, isDirectory, node.resourceId, onToggle, runActivate])

  const handleRowDoubleClick = useCallback(() => {
    clearClickTimer()
    runActivate()
  }, [clearClickTimer, runActivate])

  // Chromium on Windows raises a contextmenu on the ContextMenu key's keyup,
  // even when its keydown was handled, at whatever holds focus by then.
  // Normally that is the opened menu's first item, so the event never reaches
  // the row. It does when the menu has nothing to focus (every item absent or
  // inert) and focus stays on the row: without this mark that contextmenu
  // would replace the menu the key just opened. Kept as hardening because the
  // keyup behaviour is not verified on Windows. The mark covers only that
  // event, so it ends a macrotask after the keyup (or after a short fallback
  // if the keyup never comes), and every later contextmenu (right-click,
  // VO+Shift+M, long press) opens. Shift+F10 never arms it: preventing its
  // keydown suppresses the follow-up.
  const keyboardOpenedMenuRef = useRef(false)
  const disarmKeyboardOpenRef = useRef<(() => void) | null>(null)
  const disarmKeyboardOpen = useCallback(() => {
    disarmKeyboardOpenRef.current?.()
    disarmKeyboardOpenRef.current = null
    keyboardOpenedMenuRef.current = false
  }, [])
  const armKeyboardOpen = useCallback(() => {
    disarmKeyboardOpen()
    keyboardOpenedMenuRef.current = true
    let afterKeyUp: number | null = null
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== 'ContextMenu') return
      afterKeyUp = window.setTimeout(disarmKeyboardOpen, 0)
    }
    const fallback = window.setTimeout(disarmKeyboardOpen, 1_000)
    document.addEventListener('keyup', onKeyUp, true)
    disarmKeyboardOpenRef.current = () => {
      document.removeEventListener('keyup', onKeyUp, true)
      window.clearTimeout(fallback)
      if (afterKeyUp !== null) window.clearTimeout(afterKeyUp)
    }
  }, [disarmKeyboardOpen])
  useEffect(() => disarmKeyboardOpen, [disarmKeyboardOpen])
  const handleRowKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      disarmKeyboardOpen()
      if (event.key === 'Enter') {
        // Stop the native button click Enter would otherwise fire (which would run
        // the row's single-click handler — a folder's deferred toggle); Enter
        // activates instead, matching the folder double-click / file single-click.
        event.preventDefault()
        clearClickTimer()
        runActivate()
        return
      }
      // The keyboard's context-menu gestures open the row's menu below the
      // row. Preventing the keydown also keeps the browser from following it
      // with a contextmenu event of its own.
      if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
        event.preventDefault()
        clearClickTimer()
        if (event.key === 'ContextMenu') armKeyboardOpen()
        onRequestMenu(node, ancestorIds, ancestorCrumbs, rowAnchor(event.currentTarget))
      }
    },
    [
      ancestorCrumbs,
      ancestorIds,
      armKeyboardOpen,
      clearClickTimer,
      disarmKeyboardOpen,
      node,
      onRequestMenu,
      runActivate,
    ]
  )

  const handleRowContextMenu = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
      if (keyboardOpenedMenuRef.current) {
        disarmKeyboardOpen()
        return
      }
      clearClickTimer()
      // A keyboard-raised contextmenu carries no pointer position.
      const fromPointer = event.clientX !== 0 || event.clientY !== 0
      onRequestMenu(
        node,
        ancestorIds,
        ancestorCrumbs,
        fromPointer ? { x: event.clientX, y: event.clientY } : rowAnchor(event.currentTarget)
      )
    },
    [ancestorCrumbs, ancestorIds, clearClickTimer, disarmKeyboardOpen, node, onRequestMenu]
  )

  const handleDragStart = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      // A drag must not fire the deferred folder toggle after release.
      clearClickTimer()
      onNodeDragStart(node, event, ancestorIds)
    },
    [ancestorIds, clearClickTimer, node, onNodeDragStart]
  )

  const isDirectoryRow = isDirectory
  const canDrag =
    isUnreadable !== true && movingResourceId == null && hostMovingResourceId !== node.resourceId

  // Hover a collapsed directory for FOLDER_HOVER_EXPAND_DELAY_MS to expand it
  // through its existing loader (rev-2 §4.1). The timer is owned here so a
  // leave/drop/drag-end in this row cancels exactly its own expansion.
  const hoverExpandTimerRef = useRef<number | null>(null)
  const clearHoverExpand = useCallback(() => {
    if (hoverExpandTimerRef.current !== null) {
      clearTimeout(hoverExpandTimerRef.current)
      hoverExpandTimerRef.current = null
    }
  }, [])
  useEffect(() => clearHoverExpand, [clearHoverExpand])

  const handleRowDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      // Nested rows live in the sibling `.da-file-explorer__group`, so a child
      // drop cannot bubble through an ancestor ROW — verify the closest marked
      // row still matches before adjudicating (rev-2 §4.1).
      if (event.target instanceof Element) {
        const closestRow = event.target.closest('.da-file-explorer__row')
        if (closestRow !== null && closestRow !== event.currentTarget) return
      }
      onNodeDragOver(node, event, ancestorIds)
    },
    [ancestorIds, node, onNodeDragOver]
  )

  const handleRowDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (event.target instanceof Element) {
        const closestRow = event.target.closest('.da-file-explorer__row')
        if (closestRow !== null && closestRow !== event.currentTarget) return
      }
      // The drop ends the gesture; the browser does not necessarily fire a
      // dragleave afterwards, so this row's OWN hover-expand timer would still
      // fire and expand a folder the user never asked to open (RP-024).
      clearHoverExpand()
      onNodeDrop(node, event, ancestorIds)
    },
    [ancestorIds, clearHoverExpand, node, onNodeDrop]
  )

  const handleRowDragEnterOrOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      handleRowDragOver(event)
      const hoverState = dropState?.state
      if (
        isDirectoryRow &&
        !isExpanded &&
        (hoverState === undefined || hoverState === 'allowed' || hoverState === 'checking')
      ) {
        if (hoverExpandTimerRef.current === null) {
          hoverExpandTimerRef.current = window.setTimeout(() => {
            hoverExpandTimerRef.current = null
            onToggle(node.resourceId)
          }, FOLDER_HOVER_EXPAND_DELAY_MS)
        }
      }
    },
    [dropState, handleRowDragOver, isDirectoryRow, isExpanded, node.resourceId, onToggle]
  )

  const handleRowDragLeave = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
      clearHoverExpand()
      onNodeDragLeave(node, event)
    },
    [clearHoverExpand, node, onNodeDragLeave]
  )

  const loadingChildren = Boolean(isExpanded && childQuery.isFetching && !childQuery.data)
  const hasMoreChildren = Boolean(childQuery.hasNextPage)
  const dropStateName = isDirectory ? dropState?.state : undefined
  const dropReason = isDirectory ? gfsDropVerdictReason(dropState) : undefined
  // The deny/no-op/unknown tint carries no reason of its own; the tooltip
  // speaks the full sentence for it (one wording per reason, every surface).
  const dropReasonTooltip =
    dropState && dropReason !== undefined
      ? gfsDropVerdictLiveAnnouncement(dropState, node.name, dragSourceName ?? undefined)
      : undefined

  return (
    <div className="da-file-explorer__item-title">
      <div
        className={`da-file-explorer__row${dropStateName ? ` is-drop-${dropStateName}` : ''}`}
        data-drop-state={dropStateName}
        data-drop-reason={dropReason}
        aria-selected={isSelected}
        title={dropReasonTooltip}
        onDragEnter={isDirectory ? handleRowDragEnterOrOver : undefined}
        onDragOver={isDirectory ? handleRowDragEnterOrOver : undefined}
        onDragLeave={isDirectory ? handleRowDragLeave : undefined}
        onDrop={isDirectory ? handleRowDrop : undefined}
      >
        {isDirectory ? (
          <AntButton
            aria-expanded={isExpanded}
            className={`da-file-explorer__toggle${isExpanded ? ' is-expanded' : ''}`}
            aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${label}`}
            htmlType="button"
            icon={<IconChevronRight />}
            onClick={event => {
              event.stopPropagation()
              onToggle(node.resourceId)
            }}
            onContextMenu={handleRowContextMenu}
            onMouseDown={disarmKeyboardOpen}
            size="small"
            type="text"
          />
        ) : (
          <span className="da-file-explorer__toggle-placeholder" aria-hidden="true" />
        )}
        <AntButton
          block
          className={`da-file-explorer__label${isUnreadable ? ' da-file-explorer__label--no-access' : ''}`}
          draggable={canDrag}
          htmlType="button"
          onClick={handleRowClick}
          onContextMenu={handleRowContextMenu}
          onDoubleClick={handleRowDoubleClick}
          onMouseDown={disarmKeyboardOpen}
          onDragStart={canDrag ? handleDragStart : undefined}
          onDragEnd={canDrag ? onNodeDragEnd : undefined}
          onKeyDown={handleRowKeyDown}
          title={canDrag ? `Drag ${label} into a folder to move it` : undefined}
          type="text"
        >
          <span className="da-file-explorer__icon" aria-hidden="true">
            {isDirectory ? <IconContexts /> : <GfsFileIcon name={node.name} />}
          </span>
          <span className="da-file-explorer__name">{label}</span>
          {/* Rendered inside the label so "No access" joins the row's accessible
              name, matching the Files page's row affordance. */}
          {isUnreadable ? <Tag className="da-file-explorer__no-access-badge">No access</Tag> : null}
          <span className="da-file-explorer__selected-icon" aria-hidden="true">
            {isSelected ? <IconCheck /> : null}
          </span>
        </AntButton>
      </div>
      {isExpanded ? (
        <div className="da-file-explorer__status">
          {loadingChildren ? (
            <p className="da-file-explorer__message muted" role="status">
              Loading…
            </p>
          ) : null}
          {childError ? <Alert title={childError} showIcon type="error" /> : null}
          {hasMoreChildren ? (
            <div className="da-file-explorer__more">
              <AntButton
                loading={childQuery.isFetchingNextPage}
                onClick={() => void childQuery.fetchNextPage()}
                size="small"
                htmlType="button"
                type="text"
              >
                Load more
              </AntButton>
            </div>
          ) : null}
          {!loadingChildren && !childError && childItems.length === 0 && !hasMoreChildren ? (
            <p className="da-file-explorer__message muted">Empty folder.</p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Sidebar file explorer (spec 18 §3.A). The forest root (level 0) is the
 * "Shared with me" collection — `accessibleResources`, the same source as the
 * Files page's root view — not a single filesystem root (§3.A.2); every
 * container is collapsible at any level. Its own `useGfsBrowserController`
 * instance shares the Files page's TanStack cache by query key, so folders the
 * page already warmed render instantly and the discovery authority/fail-closed
 * boundary is reused.
 *
 * Drag-and-drop (rev-2 D1): files AND folders drag from the tree; directory
 * rows are move targets adjudicated by the shared drag session + policy
 * (cross-surface drags from/to the Files page share one active source); a
 * folder drop stops at ONE confirmation; commits run through the same shared
 * move dispatch as the Files page.
 */
export function FileExplorerTree({
  onOpenFolder,
  onOpenPreview,
  pushToast,
  onVisibleExpandedFoldersChange,
  onGfsMenuOpenChange,
}: FileExplorerTreeProps) {
  const ctrl = useGfsBrowserController()
  const queryClient = useQueryClient()
  const host = useGfsActionHost()
  const hostMovingResourceId = host?.hostMovingResourceId ?? null
  const hostMovingResourceIdRef = useRef(hostMovingResourceId)
  hostMovingResourceIdRef.current = hostMovingResourceId
  const dragSession = useGfsDragSession()
  const adjudication = useGfsDragAdjudication({
    scope: ctrl.sessionScope,
    sessionGeneration: ctrl.sessionGeneration,
    drive: GFS_DRIVE_MAIN,
    resolve: (uri: string) => window.clerum.gfs.resolve(uri),
    // A drag probe that answers 401 is a session failure, not a per-item
    // refusal: the drop is refused AND the session revoked.
    handleAuthorityFailure: (message, scope, sessionGeneration) =>
      ctrl.handleAuthorityFailure(message, 'operation', scope, sessionGeneration),
  })
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const [childrenByResourceId, setChildrenByResourceId] = useState<
    Record<string, GfsBrowserChild[]>
  >({})
  const onChildrenChange = useCallback(
    (resourceId: string, children: GfsBrowserChild[]) => {
      const key = `${ctrl.sessionScope ?? 'anonymous'}:${ctrl.sessionGeneration ?? 'none'}:${resourceId}`
      setChildrenByResourceId(previous => {
        const current = previous[key]
        if (
          current?.length === children.length &&
          current.every((child, index) => child === children[index])
        ) {
          return previous
        }
        return { ...previous, [key]: children }
      })
    },
    [ctrl.sessionGeneration, ctrl.sessionScope]
  )
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [visibleExpandedFolders, setVisibleExpandedFolders] = useState<
    ReadonlyMap<string, VisibleExpandedFolder>
  >(() => new Map())
  const handleExpandedFolderVisibility = useCallback(
    (instanceKey: string, folder: VisibleExpandedFolder | null) => {
      setVisibleExpandedFolders(current => {
        if (!folder && !current.has(instanceKey)) return current
        const next = new Map(current)
        if (folder) next.set(instanceKey, folder)
        else next.delete(instanceKey)
        return next
      })
    },
    []
  )
  const visibleExpandedFolderUris = useMemo(() => {
    // Copies of one folder share its gfsUri; the first on screen sets its priority.
    const onScreen = [...visibleExpandedFolders.values()].sort((left, right) =>
      compareVisibleOrder(left.order, right.order)
    )
    return [...new Set(onScreen.map(folder => folder.gfsUri))]
  }, [visibleExpandedFolders])
  const visibleExpandedFolderSignature = visibleExpandedFolderUris.join('\n')
  const onVisibleExpandedFoldersChangeRef = useRef(onVisibleExpandedFoldersChange)
  onVisibleExpandedFoldersChangeRef.current = onVisibleExpandedFoldersChange
  useEffect(() => {
    onVisibleExpandedFoldersChangeRef.current?.(visibleExpandedFolderUris)
    // The signature carries the list's content; the array identity is irrelevant.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleExpandedFolderSignature])
  useEffect(() => () => onVisibleExpandedFoldersChangeRef.current?.([]), [])
  const [dropStatesByResourceId, setDropStatesByResourceId] = useState<
    Record<string, GfsDropVerdict>
  >({})
  // The drop verdict is painted on the target row, which assistive technology
  // never announces. The spoken form lives here so the verdict reaches a
  // screen reader as well (RP-026).
  const [dropVerdictAnnouncement, setDropVerdictAnnouncement] = useState('')
  // A drop refused by a dead session must stay visible AFTER the revocation
  // has already invalidated the gesture's ownership (UX matrix A11). The
  // revoked surface below carries the sentence unconditionally; this
  // callback-local banner is gated by the captured scope/session identity so
  // a superseded call cannot paint it over a new, healthy session.
  const [dropSessionLost, setDropSessionLost] = useState(false)
  // Display name of the live gesture's source, for reason copy that names it.
  const [dragSourceName, setDragSourceName] = useState<string | null>(null)
  const [movingResourceId, setMovingResourceId] = useState<string | null>(null)
  const movingResourceIdRef = useRef<string | null>(null)
  const draggingSourceRef = useRef<GfsDragSource | null>(null)
  const hoverOwnerRef = useRef<GfsDragSource | null>(null)
  const dragSessionEpochRef = useRef(0)
  const [pendingFolderMove, setPendingFolderMove] = useState<{
    source: GfsDragSource
    gestureGeneration: number
    sessionGeneration: number | null
    authoritativeSessionGeneration: number
    destination: { resourceId: string; name: string }
  } | null>(null)
  const [rowMenu, setRowMenu] = useState<FileExplorerRowMenu | null>(null)
  const rowMenuTokenRef = useRef(0)
  const closeRowMenu = useCallback(() => {
    rowMenuTokenRef.current += 1
    setRowMenu(null)
  }, [])
  const mountedRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      dragSessionEpochRef.current += 1
      hoverOwnerRef.current = null
      adjudication.endDragSession()
    }
  }, [adjudication.endDragSession])

  const liveDragScope = ctrl.accessState === 'revoked' ? null : (ctrl.sessionScope ?? 'anonymous')
  const liveDragScopeRef = useRef(liveDragScope)
  liveDragScopeRef.current = liveDragScope
  const liveAuthorityRef = useRef({ scope: ctrl.sessionScope, generation: ctrl.sessionGeneration })
  liveAuthorityRef.current = { scope: ctrl.sessionScope, generation: ctrl.sessionGeneration }
  const previousDragAuthorityRef = useRef({
    scope: liveDragScope,
    generation: ctrl.sessionGeneration,
  })
  useEffect(() => {
    if (
      previousDragAuthorityRef.current.scope === liveDragScope &&
      previousDragAuthorityRef.current.generation === ctrl.sessionGeneration
    ) {
      return
    }
    previousDragAuthorityRef.current = {
      scope: liveDragScope,
      generation: ctrl.sessionGeneration,
    }
    dragSessionEpochRef.current += 1
    draggingSourceRef.current = null
    hoverOwnerRef.current = null
    adjudication.endDragSession()
    setPendingFolderMove(null)
    setDropStatesByResourceId({})
    setDragSourceName(null)
    closeRowMenu()
    // A NEW live session makes any session-ended refusal stale. A transition
    // TO revoked (scope null) must NOT clear it: that is exactly when the
    // message has to survive (A11), and the revoked surface below carries it.
    if (liveDragScope !== null) setDropSessionLost(false)
  }, [adjudication.endDragSession, closeRowMenu, ctrl.sessionGeneration, liveDragScope])

  const ownsDrop = useCallback(
    (source: GfsDragSource, epoch: number, sharedGeneration: number | null) =>
      ownsGfsDrop(
        source,
        { epoch, sessionGeneration: sharedGeneration },
        {
          epoch: dragSessionEpochRef.current,
          scope: liveDragScopeRef.current,
          sessionGeneration: dragSession?.currentGeneration() ?? null,
        }
      ),
    [dragSession]
  )

  const roots = useMemo(() => sortTreeItems(ctrl.accessibleResources), [ctrl.accessibleResources])

  /** Cached destination names for the numbered-name ladder and suggestion —
   * the same shared children cache the Files page seeds its commit from. */
  const cachedDestinationNames = useCallback(
    (destinationId: string): Set<string> =>
      readCachedGfsChildNames(
        queryClient,
        ctrl.sessionScope,
        ctrl.sessionGeneration,
        destinationId
      ),
    [ctrl.sessionScope, ctrl.sessionGeneration, queryClient]
  )

  const handleToggle = useCallback((resourceId: string) => {
    setExpandedIds(previous => {
      const next = new Set(previous)
      if (next.has(resourceId)) next.delete(resourceId)
      else next.add(resourceId)
      return next
    })
  }, [])

  const clearDragState = useCallback(() => {
    // NOTE: deliberately does NOT bump dragSessionEpochRef. The epoch marks
    // GESTURES (dragstart); the drop handler compares its captured epoch after
    // the async drop adjudication. dragend fires ~immediately after drop —
    // bumping here invalidated the drop's OWN commit once adjudication
    // resolved (cache-cold drops lost that race and died silently, so the
    // folder confirmation never appeared). A new dragstart still invalidates
    // in-flight decisions.
    draggingSourceRef.current = null
    hoverOwnerRef.current = null
    dragSession?.endDrag()
    adjudication.endDragSession()
    setDropStatesByResourceId({})
    setDropVerdictAnnouncement('')
    setDragSourceName(null)
  }, [adjudication, dragSession])

  /** Release only the source and hover work owned by the admitted gesture. */
  const finishNodeDropCleanup = useCallback(
    (source: GfsDragSource, epoch: number, sessionGeneration: number | null) => {
      if (epoch !== dragSessionEpochRef.current) return
      draggingSourceRef.current = null
      if (hoverOwnerRef.current === null || hoverOwnerRef.current === source) {
        hoverOwnerRef.current = null
        setDropStatesByResourceId({})
        adjudication.endDragSession()
      }
      if (dragSession && dragSession.currentGeneration() === sessionGeneration) {
        dragSession.endDrag()
      }
    },
    [adjudication, dragSession]
  )

  const treeDragSourceFrom = useCallback(
    (
      node: GfsBrowserChild,
      ancestorIds: readonly (string | null)[]
    ): Omit<GfsDragSource, 'generation'> => {
      // Nested rows observe their loaded parent (nearest ancestor); forest
      // roots only know the parent the accessible payload carried — unknown is
      // never an invented root fact.
      const parentKnown = ancestorIds.length > 0 || node.parentResourceId != null
      const parentResourceId =
        ancestorIds.length > 0 ? (ancestorIds[0] ?? null) : (node.parentResourceId ?? null)
      return {
        resourceId: node.resourceId,
        gfsUri: node.gfsUri,
        drive: node.drive || GFS_DRIVE_MAIN,
        kind: node.kind === 'directory' ? 'directory' : 'file',
        name: node.name,
        ...(Number.isSafeInteger(node.version) ? { version: node.version } : {}),
        parentKnown,
        parentResourceId,
        knownAncestorIds: ancestorIds.filter((id): id is string => id !== null),
        origin: 'sidebar',
        scope: ctrl.sessionScope ?? 'anonymous',
      }
    },
    [ctrl.sessionScope]
  )

  const handleNodeDragStart = useCallback(
    (
      node: GfsBrowserChild,
      event: React.DragEvent<HTMLElement>,
      ancestorIds: readonly (string | null)[]
    ) => {
      // The host commits its Move outside the tree: a drag of that resource
      // would race it on the same version.
      if (
        node.readable === false ||
        movingResourceIdRef.current ||
        hostMovingResourceIdRef.current === node.resourceId
      ) {
        event.preventDefault()
        return
      }
      dragSessionEpochRef.current += 1
      const source: GfsDragSource = {
        ...treeDragSourceFrom(node, ancestorIds),
        generation: dragSessionEpochRef.current,
      }
      const { generation: _generation, ...sourceForStore } = source
      if (dragSession && !dragSession.beginDrag(sourceForStore)) {
        // The session refused the gesture (foreign scope or revoked access):
        // never publish a local payload the shared session did not accept.
        event.preventDefault()
        return
      }
      adjudication.beginDragSession()
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData(GFS_RESOURCE_DRAG_TYPE, node.resourceId)
      event.dataTransfer.setData('text/plain', node.name)
      draggingSourceRef.current = source
      setDragSourceName(node.name)
      // A new gesture clears the previous gesture's persistent surfaces.
      setDropSessionLost(false)
    },
    [adjudication, dragSession, treeDragSourceFrom]
  )

  const resolveActiveSource = useCallback((): GfsDragSource | null => {
    if (!dragSession) return draggingSourceRef.current
    const source = dragSession.activeSource()
    return source &&
      dragSession.matchesScope(ctrl.sessionScope ?? 'anonymous') &&
      source.drive === GFS_DRIVE_MAIN
      ? source
      : null
  }, [ctrl.sessionScope, dragSession])

  const handleNodeDragOver = useCallback(
    (
      node: GfsBrowserChild,
      event: React.DragEvent<HTMLElement>,
      ancestorIds: readonly (string | null)[]
    ) => {
      if (!Array.from(event.dataTransfer.types || []).includes(GFS_RESOURCE_DRAG_TYPE)) return
      const source = resolveActiveSource()
      // Self-hover is NO longer skipped: dropping an item onto itself paints
      // the denied verdict with its `self` reason, so the release can explain
      // itself instead of looking dead (UX matrix §5.3). Admission still
      // refuses the mutation.
      if (!source || node.kind !== 'directory') return
      event.preventDefault()
      event.stopPropagation()
      hoverOwnerRef.current = source
      // The gesture may have started on ANOTHER surface (Files ↔ tree): the
      // resolved shared source — not a local dragstart — owns the name the
      // reason copy interpolates.
      setDragSourceName(previous => (previous === source.name ? previous : source.name))
      const verdict = adjudication.hoverVerdict(source, {
        resourceId: node.resourceId,
        name: node.name,
        kind: node.kind,
        ancestorIds,
      })
      setDropStatesByResourceId(previous =>
        sameGfsDropVerdict(previous[node.resourceId], verdict)
          ? previous
          : { ...previous, [node.resourceId]: verdict }
      )
      setDropVerdictAnnouncement(gfsDropVerdictLiveAnnouncement(verdict, node.name, source.name))
      // An OBSERVED deny must stay DELIVERABLE: dropEffect 'none' makes
      // Chromium cancel the drag at release, so the refused drop event never
      // fires and the reason could never be presented (UX matrix §5.3). The
      // tone-keyed row tint carries the denial; the drop-time adjudication
      // still refuses the mutation.
      event.dataTransfer.dropEffect = 'move'
      if (verdict.state === 'checking') {
        adjudication.scheduleColdCheck(
          { resourceId: node.resourceId, name: node.name, kind: node.kind, ancestorIds },
          source.parentKnown ? source.parentResourceId : null,
          () => {
            if (hoverOwnerRef.current !== source) return
            const fresh = adjudication.hoverVerdict(source, {
              resourceId: node.resourceId,
              name: node.name,
              kind: node.kind,
              ancestorIds,
            })
            setDropStatesByResourceId(previous =>
              sameGfsDropVerdict(previous[node.resourceId], fresh)
                ? previous
                : { ...previous, [node.resourceId]: fresh }
            )
            setDropVerdictAnnouncement(
              gfsDropVerdictLiveAnnouncement(fresh, node.name, source.name)
            )
          }
        )
      }
    },
    [adjudication, resolveActiveSource]
  )

  const handleNodeDragLeave = useCallback(
    (node: GfsBrowserChild, event: React.DragEvent<HTMLElement>) => {
      if (!Array.from(event.dataTransfer.types || []).includes(GFS_RESOURCE_DRAG_TYPE)) return
      event.preventDefault()
      event.stopPropagation()
      setDropStatesByResourceId(previous => {
        if (!(node.resourceId in previous)) return previous
        const next = { ...previous }
        delete next[node.resourceId]
        return next
      })
      setDropVerdictAnnouncement('')
    },
    []
  )

  const commitMove = useCallback(
    async (
      source: GfsDragSource,
      destination: { resourceId: string; name: string },
      options: GfsExplicitMoveCommitOptions
    ) => {
      movingResourceIdRef.current = source.resourceId
      setMovingResourceId(source.resourceId)
      try {
        return await commitGfsExplicitMove(
          {
            ops: ctrl,
            handleAuthorityFailure: (message, scope) =>
              ctrl.handleAuthorityFailure(message, 'operation', scope),
            occupiedDestinationNames: cachedDestinationNames,
            pushToast,
          },
          source,
          destination,
          options
        )
      } finally {
        movingResourceIdRef.current = null
        if (mountedRef.current) setMovingResourceId(null)
      }
    },
    [cachedDestinationNames, ctrl, pushToast]
  )

  const handleNodeDrop = useCallback(
    async (
      node: GfsBrowserChild,
      event: React.DragEvent<HTMLElement>,
      ancestorIds: readonly (string | null)[]
    ) => {
      if (!Array.from(event.dataTransfer.types || []).includes(GFS_RESOURCE_DRAG_TYPE)) return
      event.preventDefault()
      event.stopPropagation()
      setDropStatesByResourceId({})
      setDropVerdictAnnouncement('')
      const source = resolveActiveSource()
      if (!source || node.kind !== 'directory' || movingResourceIdRef.current) return
      const epoch = dragSessionEpochRef.current
      const sessionGeneration = dragSession?.currentGeneration() ?? null
      const scopeAtDrop = liveDragScopeRef.current
      const publishedGeneration = ctrl.sessionGeneration
      const ownsPublishedAuthority = () =>
        isGfsSessionAuthorityCurrent(
          source.scope,
          publishedGeneration,
          liveAuthorityRef.current.scope,
          liveAuthorityRef.current.generation
        )
      if (!ownsPublishedAuthority()) return
      try {
        const authoritativeSessionGeneration = await window.clerum.auth.getSessionGeneration()
        if (authoritativeSessionGeneration !== publishedGeneration || !ownsPublishedAuthority())
          return
        const decision = await adjudication.adjudicateDrop(source, {
          resourceId: node.resourceId,
          name: node.name,
          kind: node.kind,
          ancestorIds,
        })
        if (
          !ownsPublishedAuthority() ||
          (await window.clerum.auth.getSessionGeneration()) !== authoritativeSessionGeneration
        ) {
          return
        }
        if (!decision.allowed && decision.reason === 'session-lost') {
          // Presented BEFORE the ownership guard: the revocation that caused
          // this refusal has already invalidated the gesture's ownership, so
          // the normal callback path would return silently. The revoked
          // surface below carries the sentence persistently; this local
          // banner/announcement is gated by the captured scope/session
          // identity so a superseded call cannot declare a NEW, healthy
          // session ended (A11).
          if (
            mayPaintGfsSessionLostBanner({
              capturedScope: scopeAtDrop,
              liveScope: liveDragScopeRef.current,
              capturedEpoch: epoch,
              liveEpoch: dragSessionEpochRef.current,
              capturedSessionGeneration: sessionGeneration,
              liveSessionGeneration: dragSession?.currentGeneration() ?? null,
              hasSharedSession: dragSession != null,
            })
          ) {
            setDropSessionLost(true)
            setDropVerdictAnnouncement(GFS_DROP_SESSION_LOST_MESSAGE)
          }
          return
        }
        if (!ownsDrop(source, epoch, sessionGeneration)) return
        if (!decision.allowed) {
          const { message, tone } = presentGfsDropRefusal(decision, {
            source: source.name,
            target: node.name,
          })
          setDropVerdictAnnouncement(message)
          pushToast(message, tone)
          return
        }
        if (source.kind === 'directory') {
          setPendingFolderMove({
            source,
            gestureGeneration: epoch,
            sessionGeneration,
            authoritativeSessionGeneration,
            destination: { resourceId: node.resourceId, name: node.name },
          })
          return
        }
        await commitMove(
          source,
          { resourceId: node.resourceId, name: node.name },
          {
            isCurrent: () => ownsPublishedAuthority() && ownsDrop(source, epoch, sessionGeneration),
            isPresentationCurrent: () =>
              ownsPublishedAuthority() &&
              mountedRef.current &&
              liveDragScopeRef.current === source.scope,
            authoritativeSessionGeneration,
          }
        )
      } finally {
        finishNodeDropCleanup(source, epoch, sessionGeneration)
      }
    },
    [
      adjudication,
      cachedDestinationNames,
      finishNodeDropCleanup,
      commitMove,
      ctrl.sessionGeneration,
      ctrl.sessionScope,
      dragSession,
      ownsDrop,
      pushToast,
      resolveActiveSource,
    ]
  )

  const authorityFailureForMenu = ctrl.handleAuthorityFailure
  /**
   * One menu read through the shared authority read: same cache, freshness and
   * rate-limit pause as an action's own check. Null when it failed. A failure
   * that is not the session's raises no toast: these bits only shape the menu,
   * which keeps their actions inert, and the host proves authority again
   * before any action opens.
   */
  const readMenuAffordances = useCallback(
    (scope: string, generation: number, resourceId: string, resourceName: string) =>
      fetchGfsAuthority(
        { scope, gen: generation, resourceId, resourceName, drive: GFS_DRIVE_MAIN },
        {
          queryClient,
          handleAuthorityFailure: (error, failedScope, failedGeneration) =>
            authorityFailureForMenu(
              error instanceof Error ? error.message : String(error),
              'operation',
              failedScope,
              failedGeneration
            ),
          // The opening's token decides relevance; the read always reports.
          isCurrent: () => true,
        }
      ),
    [authorityFailureForMenu, queryClient]
  )

  const handleRequestMenu = useCallback(
    (
      node: GfsBrowserChild,
      ancestorIds: readonly (string | null)[],
      ancestorCrumbs: readonly GfsCrumb[],
      anchor: FileExplorerMenuAnchor
    ) => {
      const sessionScope = ctrl.sessionScope
      const scope = sessionScope ?? 'anonymous'
      const generation = ctrl.sessionGeneration
      if (ctrl.accessState !== 'active' || !isGfsSessionGeneration(generation)) return
      rowMenuTokenRef.current += 1
      const token = rowMenuTokenRef.current
      const parentResourceId = node.parentResourceId ?? ancestorIds[0] ?? null
      // Forest roots carry their permissions on the accessible listing, as on
      // the Files page's root view; nested rows need their own affordances.
      const listing = ancestorCrumbs.length === 0 ? 'roots' : 'folder'
      const target: GfsHostActionTarget = {
        ...node,
        parentResourceId,
        ancestorCrumbs: [...ancestorCrumbs],
      }
      const needsRowRead = listing === 'folder'
      // A root with no parent has nothing left to read: its bits are the
      // listing's and Move is never offered, so its menu opens settled instead
      // of painting every action inert first.
      const settled = !needsRowRead && !parentResourceId
      setRowMenu({
        token,
        target,
        listing,
        anchor,
        authority: { scope: sessionScope, generation },
        bits: settled ? 'ok' : 'pending',
        rowAffordances: null,
        parentAffordances: null,
      })
      if (settled) return
      const rowRead = needsRowRead
        ? readMenuAffordances(scope, generation, node.resourceId, node.name)
        : null
      const parentRead = parentResourceId
        ? readMenuAffordances(scope, generation, parentResourceId, 'the source folder')
        : null
      void Promise.all([rowRead, parentRead]).then(([rowAffordances, parentAffordances]) => {
        if (rowMenuTokenRef.current !== token) return
        // The parent's bits only decide Move: a failed parent read greys out
        // Move and leaves every other action on its row's bits. Unlike the
        // Files page, a 429 does not keep earlier parent bits; this read has
        // none of its own to keep.
        const rowFailed = rowRead !== null && rowAffordances === null
        setRowMenu(menu =>
          menu?.token !== token
            ? menu
            : rowFailed
              ? { ...menu, bits: 'error' }
              : { ...menu, bits: 'ok', rowAffordances, parentAffordances }
        )
      })
    },
    [ctrl.accessState, ctrl.sessionGeneration, ctrl.sessionScope, readMenuAffordances]
  )

  const handleActivateFolder = useCallback(
    (node: GfsBrowserChild) => {
      // A folder grant without inheritance lists the folder but denies its
      // contents: opening its files tab would 403 on every child. Refuse the
      // activation with the same message the Files page uses on the row click.
      if (node.readable === false) {
        pushToast(`You do not have read access to ${displayName(node.name)}`, 'error')
        return
      }
      onOpenFolder(node.gfsUri)
    },
    [onOpenFolder, pushToast]
  )

  const authorityFailure = ctrl.handleAuthorityFailure
  const handleAuthorityFailure = useCallback(
    (message: string, scope: string, sessionGeneration: number) =>
      authorityFailure(message, 'operation', scope, sessionGeneration),
    [authorityFailure]
  )

  // A file now activates on single-click, so a real double-click (or accidental
  // rapid clicks) fires activation more than once. The preview path is naturally
  // idempotent — the host dedupes preview tabs by gfsUri — but a download has no
  // such guard, so repeated activations would save the file and toast N times.
  // Track in-flight downloads by gfsUri and drop any activation for one already
  // running, making a file's double-click idempotent on the download path too.
  const downloadsInFlight = useRef<Set<string>>(new Set())

  const handleActivateFile = useCallback(
    (node: GfsBrowserChild) => {
      // A file whose parent grant does not inherit is listed but unreadable:
      // both the preview and the download fallback would 403. Refuse before
      // either, matching the Files page's openResource guard and toast.
      if (node.readable === false) {
        pushToast(`You do not have read access to ${displayName(node.name)}`, 'error')
        return
      }
      setSelectedId(node.resourceId)
      const preview = resolveGfsPreview(node)
      if (preview) {
        onOpenPreview(preview)
        return
      }
      if (downloadsInFlight.current.has(node.gfsUri)) return
      downloadsInFlight.current.add(node.gfsUri)
      void (async () => {
        try {
          // The raw name is the real on-disk filename; the toast shows the cleaned one.
          await saveGfsFileToDisk(node.gfsUri, node.name)
          pushToast(`Downloaded ${displayName(node.name)}`, 'success')
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (authorityFailure(message, 'operation')) return
          pushToast(message, 'error')
        } finally {
          downloadsInFlight.current.delete(node.gfsUri)
        }
      })()
    },
    [authorityFailure, onOpenPreview, pushToast]
  )

  const rowMenuActions = (menu: FileExplorerRowMenu) => {
    const { target } = menu
    const inHost = (actionId: GfsHostActionId) => () => {
      if (!host) return
      // A menu opened under another session never reaches the host,
      // even before the session-change cleanup has closed it.
      const live = liveAuthorityRef.current
      if (
        liveDragScopeRef.current === null ||
        live.scope !== menu.authority.scope ||
        live.generation !== menu.authority.generation
      ) {
        closeRowMenu()
        return
      }
      host.openGfsAction(target, actionId)
    }
    // Built like the Files row menu.
    return getGfsMenuActions(
      buildGfsResourceActions(
        sidebarRowActionOptions({
          kind: target.kind,
          uri: target.gfsUri,
          readable: target.readable,
          previewable: resolveGfsPreview(target) !== null,
          parentResourceId: target.parentResourceId,
          availability: gfsRowActionAvailability({
            resource: target,
            listing: menu.listing,
            rowAffordances: menu.rowAffordances,
            parentAffordances: menu.parentAffordances,
          }),
          hostAvailable: Boolean(host),
          mutating: ctrl.mutating,
          handlers: {
            'copy-link': inHost('copy-link'),
            'open-folder': () => handleActivateFolder(target),
            'new-folder': inHost('new-folder'),
            'upload-file': inHost('upload-file'),
            rename: inHost('rename'),
            move: inHost('move'),
            share: inHost('share'),
            delete: inHost('delete'),
            preview: () => handleActivateFile(target),
            download: inHost('download'),
          },
        })
      )
    )
  }

  const makeTreeData = (
    items: GfsBrowserChild[],
    visibleOrderPrefix: readonly number[],
    ancestorIds: readonly (string | null)[],
    ancestorCrumbs: readonly GfsCrumb[]
  ): FileExplorerTreeDataNode[] =>
    items.map((node, index) => {
      const order = [...visibleOrderPrefix, index]
      const nodeAncestorIds =
        ancestorIds.length > 0
          ? ancestorIds
          : node.parentResourceId != null
            ? [node.parentResourceId]
            : []
      const pathKey = [...nodeAncestorIds].filter((id): id is string => id !== null).reverse()
      pathKey.push(node.resourceId)
      const treeKey = `${pathKey.join('/') || 'root'}@${order.join('.')}`
      const childrenKey = `${ctrl.sessionScope ?? 'anonymous'}:${ctrl.sessionGeneration ?? 'none'}:${node.resourceId}`
      const loadedChildren = childrenByResourceId[childrenKey] ?? []
      const nextAncestorIds = [node.resourceId, ...nodeAncestorIds]
      const nextAncestorCrumbs: GfsCrumb[] = [
        ...ancestorCrumbs,
        {
          resourceId: node.resourceId,
          gfsUri: node.gfsUri,
          name: node.name,
          kind: 'directory',
          version: node.version,
          bytes: node.bytes,
        },
      ]
      return {
        key: treeKey,
        resourceId: node.resourceId,
        isLeaf: node.kind !== 'directory',
        selectable: true,
        title: (
          <FileExplorerNode
            visibleOrder={order}
            onExpandedFolderVisibility={handleExpandedFolderVisibility}
            accessActive={ctrl.accessState === 'active'}
            ancestorCrumbs={ancestorCrumbs}
            ancestorIds={nodeAncestorIds}
            dragSourceName={dragSourceName}
            dropState={dropStatesByResourceId[node.resourceId]}
            dropStatesByResourceId={dropStatesByResourceId}
            onChildrenChange={onChildrenChange}
            expandedIds={expandedIds}
            movingResourceId={movingResourceId}
            hostMovingResourceId={hostMovingResourceId}
            node={node}
            onActivateFile={handleActivateFile}
            onActivateFolder={handleActivateFolder}
            onAuthorityFailure={handleAuthorityFailure}
            onNodeDragEnd={clearDragState}
            onNodeDragLeave={handleNodeDragLeave}
            onNodeDragOver={handleNodeDragOver}
            onNodeDragStart={handleNodeDragStart}
            onNodeDrop={handleNodeDrop}
            onRequestMenu={handleRequestMenu}
            onToggle={handleToggle}
            scope={ctrl.sessionScope ?? 'anonymous'}
            sessionGeneration={ctrl.sessionGeneration}
            selectedId={selectedId}
          />
        ),
        ...(loadedChildren.length > 0
          ? { children: makeTreeData(loadedChildren, order, nextAncestorIds, nextAncestorCrumbs) }
          : {}),
      }
    })
  const treeData = makeTreeData(roots, [], [], [])
  const resourceIdByTreeKey = new Map<string, string>()
  const collectExpandedKeys = (items: FileExplorerTreeDataNode[]): string[] =>
    items.flatMap(item => {
      resourceIdByTreeKey.set(item.key, item.resourceId)
      return [
        ...(expandedIds.has(item.resourceId) ? [item.key] : []),
        ...(item.children ? collectExpandedKeys(item.children) : []),
      ]
    })
  const expandedTreeKeys = collectExpandedKeys(treeData)
  const selectedTreeKeys = [...resourceIdByTreeKey.entries()]
    .filter(([, resourceId]) => resourceId === selectedId)
    .map(([treeKey]) => treeKey)

  return (
    <div className="da-file-explorer">
      {/* The drop verdict is painted on the target row; this live region is
          its spoken form, so a screen reader learns whether the folder under
          the pointer accepts the move (RP-026). */}
      <p aria-live="polite" className="visually-hidden">
        {dropVerdictAnnouncement}
      </p>
      {dropSessionLost ? (
        // Persistent (A11): the refusal outlives the dead gesture and the
        // revoked tree surface below — it is not a one-shot toast.
        <Alert title={GFS_DROP_SESSION_LOST_MESSAGE} showIcon type="error" />
      ) : null}
      {ctrl.accessState === 'revoked' ? (
        // Mirror the Files page's revoked surface, adapted to the sidebar's
        // compact chrome. Without this branch a revoked drive falls through to
        // "No shared files yet." — the fail-closed purge has already dropped the
        // discovery error and roots, so an unauthorized drive would read empty.
        <div className="da-file-explorer__revoked" role="alert">
          <p className="da-file-explorer__revoked-title">File access is not authorized</p>
          {/* The revoked surface owns the session-ended sentence (A11): it
              outlives any gesture's ownership, so a drag whose probe died
              stays explained even after the revocation invalidated it. */}
          <p className="da-file-explorer__revoked-body">{GFS_DROP_SESSION_LOST_MESSAGE}</p>
          <p className="da-file-explorer__revoked-body">
            Your current session cannot access these files. Sign in again or contact an
            administrator.
          </p>
          <AntButton onClick={() => ctrl.retryAccess()} size="small" htmlType="button" type="text">
            Retry file access
          </AntButton>
        </div>
      ) : ctrl.accessibleNotice ? (
        <p className="da-file-explorer__message muted">{ctrl.accessibleNotice}</p>
      ) : ctrl.accessibleError ? (
        <Alert title={ctrl.accessibleError} showIcon type="error" />
      ) : ctrl.loadingAccessible && roots.length === 0 ? (
        <p className="da-file-explorer__message muted" role="status">
          Loading files…
        </p>
      ) : roots.length === 0 && !ctrl.hasMoreAccessible ? (
        <p className="da-file-explorer__message muted">No shared files yet.</p>
      ) : (
        <div className="da-file-explorer__tree-shell">
          <FileExplorerTreeViewContext.Provider value={{ expandedIds, selectedId }}>
            <Tree
              className="da-file-explorer__tree"
              aria-label="Shared files"
              blockNode
              expandAction={false}
              expandedKeys={expandedTreeKeys}
              selectable
              selectedKeys={selectedTreeKeys}
              showIcon={false}
              switcherIcon={null}
              treeData={treeData}
              onExpand={(_keys, info) => {
                const resourceId = resourceIdByTreeKey.get(String(info.node.key))
                if (!resourceId) return
                setExpandedIds(previous => {
                  const next = new Set(previous)
                  if (info.expanded) next.add(resourceId)
                  else next.delete(resourceId)
                  return next
                })
              }}
            />
          </FileExplorerTreeViewContext.Provider>
          {ctrl.hasMoreAccessible ? (
            <div className="da-file-explorer__more">
              <AntButton
                loading={ctrl.isFetchingMoreAccessible}
                onClick={() => ctrl.loadMoreAccessible()}
                size="small"
                htmlType="button"
                type="text"
              >
                Load more
              </AntButton>
            </div>
          ) : null}
        </div>
      )}

      {pendingFolderMove ? (
        <GfsMoveConfirmDialog
          busy={movingResourceId === pendingFolderMove.source.resourceId}
          request={{
            sourceName: displayName(pendingFolderMove.source.name),
            destinationName: displayName(pendingFolderMove.destination.name),
          }}
          onCancel={() => setPendingFolderMove(null)}
          onConfirm={() => {
            const pending = pendingFolderMove
            setPendingFolderMove(null)
            if (
              pending &&
              ownsDrop(pending.source, pending.gestureGeneration, pending.sessionGeneration)
            ) {
              void commitMove(pending.source, pending.destination, {
                isCurrent: () =>
                  ownsDrop(pending.source, pending.gestureGeneration, pending.sessionGeneration),
                isPresentationCurrent: () =>
                  mountedRef.current && liveDragScopeRef.current === pending.source.scope,
                authoritativeSessionGeneration: pending.authoritativeSessionGeneration,
              })
            }
          }}
        />
      ) : null}

      {rowMenu ? (
        <GfsResourceMenu
          key={rowMenu.token}
          actions={rowMenuActions(rowMenu)}
          anchor={rowMenu.anchor}
          permissionStatus={rowMenu.bits}
          resourceName={displayName(rowMenu.target.name)}
          onDismiss={closeRowMenu}
          onOpenChange={onGfsMenuOpenChange}
        />
      ) : null}
    </div>
  )
}
