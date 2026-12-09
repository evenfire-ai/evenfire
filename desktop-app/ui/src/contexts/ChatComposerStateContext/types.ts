import type { ReactNode } from 'react'
import type {
  ComposerFileAttachment,
  ComposerFileRefusal,
  ComposerImageAttachment,
  ComposerReferenceAttachment,
  FailedAgentSend,
} from '../../uiTypes'

/**
 * Composer-owned state, read only by ComposerPanel. Exposes `activeMessageCount`
 * (a scalar) instead of the hot `activeMessages` array so the composer doesn't
 * re-render on every message append — it only needs to know whether the chat is
 * empty (for auto-focus).
 */
export interface ChatComposerStateContextValue {
  activeChatId: string | null
  /** Exact workspace chat-tab identity that owns the mounted composer. */
  workspaceChatTabId?: string | null
  /** Identity of this blank chat's current lifetime, retained across retargets. */
  composerDraftOwnerId?: string | null
  /** Opaque exact key used by the attachment controller, including saved lane. */
  composerAttachmentOwnerKey?: string
  /** Exact Host model-store key accepted for this composer; null means unresolved. */
  /** A new-chat composer on an App surface must wait for exact tab ownership. */
  requiresWorkspaceDraftOwner?: boolean
  composerImageAttachments: ComposerImageAttachment[]
  composerFileAttachments: ComposerFileAttachment[]
  /** Why the documents of the last attach were not attached (#678). */
  composerFileRefusals: ComposerFileRefusal[]
  composerReferenceAttachments: ComposerReferenceAttachment[]
  agentSending: boolean
  agentError: string | null
  failedAgentSend: FailedAgentSend | null
  activeMessageCount: number
  composerFocusRequestId: number
  /**
   * Bumps `composerFocusRequestId` so the mounted composer focuses (and
   * scrolls) itself. Stable identity — safe in deps. Used by surfaces outside
   * the composer (e.g. TASK-42 resend) to draw attention to a repopulated draft.
   */
  requestComposerFocus: () => void
}

export interface ChatComposerStateProviderProps {
  value: ChatComposerStateContextValue
  children: ReactNode
}
