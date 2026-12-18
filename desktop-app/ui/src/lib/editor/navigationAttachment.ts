import type { useNavigationController } from '@hooks/domain/useNavigationController'
import { closeWorkspaceTab, openEditorTab } from '@lib/workspaceTabs'
import type {
  DocumentEditorEntry,
  EditorAttachmentClaim,
  EditorDocumentOwner,
} from './documentOwner'
import type { EditorEntry } from './registry.types'

type Navigation = Pick<
  ReturnType<typeof useNavigationController>,
  | 'isNavigationIntentCurrent'
  | 'nextWorkspaceTabId'
  | 'transitionWorkspaceTabs'
  | 'getWorkspaceTabsSnapshot'
>
type Admission = { entry: EditorEntry<DocumentEditorEntry>; claim: EditorAttachmentClaim }
type Result = { kind: 'attached'; tabId: string } | { kind: 'obsolete' }

/** Attach an exact provisional entry through the live navigation owner. */
export function attachEditorTab(
  nav: Navigation,
  owner: EditorDocumentOwner,
  admission: Admission,
  intent: number
): Result {
  const { entry, claim } = admission
  const workspaceId = entry.workspaceId
  const current = () => {
    const workspace = owner.getWorkspace()
    return Boolean(
      nav.isNavigationIntentCurrent(intent) &&
      workspace?.workspace.identity.workspaceIncarnation === workspaceId &&
      workspace.registry.isLive(entry) &&
      owner.isAttachmentClaimCurrent(claim, entry) &&
      nav.isNavigationIntentCurrent(intent)
    )
  }
  const tabId = nav.nextWorkspaceTabId()
  let transition: ReturnType<Navigation['transitionWorkspaceTabs']> | undefined
  let committedAttachment = false
  try {
    transition = nav.transitionWorkspaceTabs(state => {
      if (!current()) return state
      return openEditorTab(state, {
        id: tabId,
        workspaceIncarnation: workspaceId,
        entryIncarnation: entry.id,
      })
    })
    if (transition.kind !== 'committed' || !current()) return { kind: 'obsolete' }
    const committedState = transition.after
    const selected = committedState.tabs.find(tab => tab.id === committedState.activeTabId)
    if (
      selected?.kind !== 'editor' ||
      selected.editor?.workspaceIncarnation !== workspaceId ||
      selected.editor.entryIncarnation !== entry.id
    )
      return { kind: 'obsolete' }
    const selectedId = selected.id
    const committed = owner.commitAttachment(claim, () => {
      if (!current()) return false
      const state = nav.getWorkspaceTabsSnapshot()
      const active = state.tabs.find(tab => tab.id === state.activeTabId)
      return (
        nav.isNavigationIntentCurrent(intent) &&
        active?.id === selectedId &&
        active.kind === 'editor' &&
        active.editor?.workspaceIncarnation === workspaceId &&
        active.editor.entryIncarnation === entry.id
      )
    })
    committedAttachment = committed
    return committed ? { kind: 'attached', tabId: selectedId } : { kind: 'obsolete' }
  } finally {
    if (
      !committedAttachment &&
      transition?.kind === 'committed' &&
      transition.after !== transition.before
    ) {
      const before = transition.before
      const after = transition.after
      const inserted = after.tabs.find(tab => tab.id === tabId)
      const created = inserted && !before.tabs.some(tab => tab.id === tabId)
      nav.transitionWorkspaceTabs(state => {
        if (owner.hasCommittedAttachment(entry)) return state
        if (state === after) return before
        // Preserve unrelated intervening navigation while removing only the exact
        // unowned tab inserted by this transaction.
        if (created && state.tabs.some(tab => tab === inserted))
          return closeWorkspaceTab(state, tabId)
        return state
      })
    }
    owner.releaseAttachmentClaim(claim)
  }
}
