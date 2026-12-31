export interface ControlAdminsPanelProps {
  highlightedAdminId?: string
  searchInput?: string
  refreshKey?: number
  onCountsChange?: (counts: { admins: number; invitations: number }) => void
  onLoadingChange?: (loading: boolean) => void
  /** A refusal said that administrators are member accounts now. */
  onModeChanged?: () => void
}
