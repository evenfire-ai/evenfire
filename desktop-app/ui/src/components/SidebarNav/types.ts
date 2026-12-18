import type { GfsBrowserChild } from '@hooks/domain/useGfsBrowserController'
import type { SidebarResizeControls } from '@hooks/useSidebarResize'
import type { GfsPreviewResource } from '@lib/gfsPreview'
import type { ActiveSandboxUiApp, NavItem, Tone } from '@/uiTypes'

export type CompactMenuCloseFocus = 'preserve-destination-focus'

export type SidebarNavProps = {
  navItem: NavItem
  collapsed: boolean
  compactMode: boolean
  compactMenuOpen: boolean
  /** Preserve focus when this action's destination explicitly owns focus. */
  onCompactMenuOpenChange: (open: boolean, closeFocus?: CompactMenuCloseFocus) => void
  resize?: SidebarResizeControls
  activeSandboxUiApp: ActiveSandboxUiApp | null
  availableSandboxUiApps: ActiveSandboxUiApp[]
  onCollapsedChange: (collapsed: boolean) => void
  onNewChat: () => void
  onOpenSandboxUiApp: (app: ActiveSandboxUiApp) => void
  onSettingsMenuOpenChange?: (open: boolean) => void
  onSelect: (item: NavItem) => void
  /** Open the All sessions tab with every agent's sessions ("Show all"). */
  onShowAllSessions: () => void
  /** Open (or focus) a files tab at a folder's gfsUri — the file explorer's
   *  double-click / Enter action on a folder. */
  onOpenFilesSection: (gfsUri: string) => void
  /** Open (or focus) a preview tab — the file explorer's single-click / Enter
   *  action on a previewable file. */
  onOpenPreviewSection: (preview: GfsPreviewResource) => void
  onEditFile?: (resource: GfsBrowserChild) => void
  /** Transient feedback for the file explorer's download fallback. */
  pushToast: (message: string, tone: Tone) => void
  /** The file explorer's expanded, rendered folders as gfs:// URIs, in screen order. */
  onVisibleExpandedFoldersChange?: (gfsUris: string[]) => void
  /** Open-state report of the file explorer's resource menu (it covers the native app view). */
  onGfsMenuOpenChange?: (open: boolean) => void
  toggleRequestId?: number
}
