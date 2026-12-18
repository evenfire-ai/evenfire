import { Badge, type BadgeProps } from '@components/Common'
import type { SessionStateLite } from '../../hooks/domain/useAgentChatController'

/**
 * The state badge a chat shows, or null when it shows none. A surface that
 * describes the chat by its badge reads this to know whether there is one.
 */
export function chatStateBadgeOf(
  sessionState: SessionStateLite | undefined,
  unreadTerminal: boolean
): Required<Pick<BadgeProps, 'variant' | 'label'>> | null {
  if (sessionState?.state === 'processing') return { variant: 'running', label: 'Running' }
  if (sessionState?.state === 'awaiting_approval')
    return { variant: 'awaiting_approval', label: 'Awaiting approval' }
  if ((!sessionState || sessionState.state === 'idle') && unreadTerminal)
    return { variant: 'completed_unread', label: 'Completed, unread' }
  return null
}

/** Single state badge per chat (mutually exclusive by construction, D.5 §6.2). */
export function ChatStateBadge({
  sessionState,
  unreadTerminal,
}: {
  sessionState: SessionStateLite | undefined
  unreadTerminal: boolean
}) {
  const badge = chatStateBadgeOf(sessionState, unreadTerminal)
  return badge ? <Badge variant={badge.variant} label={badge.label} /> : null
}
