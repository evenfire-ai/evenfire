import type { ApprovalMode } from '@lib/approvalEffective'

/**
 * The approval names that both cards of the Approvals tab show. They live
 * here, not in either component: the tab renders the per-tool section and
 * imports from it, so the section cannot take them from the tab.
 */

/** The title of the card that shows and edits the approval settings. */
export const MODES_CARD_TITLE = 'Modes and channels'

export const MODE_LABELS: Readonly<Record<ApprovalMode, string>> = {
  manual: 'Manual',
  auto: 'Auto',
  allow_all: 'Allow all',
}
