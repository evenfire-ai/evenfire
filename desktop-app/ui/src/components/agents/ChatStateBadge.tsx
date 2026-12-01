import { Badge, Spin, Tooltip } from 'antd'
import type { SessionStateLite } from '../../hooks/domain/useAgentChatController'

/** Single state badge per chat (mutually exclusive by construction, D.5 §6.2). */
export function ChatStateBadge({
  sessionState,
  unreadTerminal,
}: {
  sessionState: SessionStateLite | undefined
  unreadTerminal: boolean
}) {
  const indicator = (status: 'processing' | 'warning' | 'success', label: string) => (
    <Tooltip title={label} placement="top">
      <span role="status" aria-label={label} className="chat-state-indicator">
        <Badge status={status} />
      </span>
    </Tooltip>
  )

  if (sessionState?.state === 'processing') {
    return (
      <Tooltip title="Running" placement="top">
        <span role="status" aria-label="Running" className="chat-state-indicator">
          <Spin size="small" />
        </span>
      </Tooltip>
    )
  }
  if (sessionState?.state === 'awaiting_approval') return indicator('warning', 'Awaiting approval')
  if ((!sessionState || sessionState.state === 'idle') && unreadTerminal)
    return indicator('success', 'Completed, unread')
  return null
}
