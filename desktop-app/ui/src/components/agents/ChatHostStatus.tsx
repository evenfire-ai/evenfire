import { useAgentChatActionsContext } from '@contexts/AgentChatActionsContext'
import { useHostWakePhase } from '@contexts/HostWakeContext'
import { Button, StatusBanner } from '@components/Common'

type ChatHostStatusProps = {
  agentRef: string | null
  syncing: boolean
  offline: boolean
}

/**
 * The active chat's host status above the composer. While the host's wake is
 * pending the wake banner replaces only the "Offline" variant of the sync
 * indicator ("Syncing…" stays). Once the phase is idle again, an offline chat
 * shows the indicator with Retry, so a chat left without a transcript always
 * offers one. Both Retry buttons wait while a reconcile is in flight: each
 * click is a fresh wake request.
 */
export function ChatHostStatus({ agentRef, syncing, offline }: ChatHostStatusProps) {
  const phase = useHostWakePhase(agentRef)
  const { handleRetryActiveChatWake } = useAgentChatActionsContext()
  const retry = () => void handleRetryActiveChatWake()
  const wakePending = phase !== 'idle'
  const showOffline = offline && !wakePending
  return (
    <>
      {wakePending ? (
        <div className="agent-chat-wake-banner" role="status" aria-live="polite">
          <StatusBanner tone={phase === 'failed' ? 'error' : 'info'} compact>
            <span>{phase === 'failed' ? 'Could not wake the agent' : 'Waking up the agent…'}</span>
            {phase === 'failed' ? (
              <Button type="button" size="xs" variant="outline" disabled={syncing} onClick={retry}>
                Retry
              </Button>
            ) : null}
          </StatusBanner>
        </div>
      ) : null}
      {showOffline || syncing ? (
        <div
          className={`agent-chat-sync-indicator${
            showOffline ? ' agent-chat-sync-indicator--offline' : ''
          }`}
          role="status"
          aria-live="polite"
        >
          <span className="agent-chat-sync-indicator-dot" aria-hidden="true" />
          {showOffline ? 'Offline — showing cached chat' : 'Syncing…'}
          {showOffline ? (
            <Button
              type="button"
              size="xs"
              variant="text"
              className="agent-chat-sync-indicator-action"
              disabled={syncing}
              onClick={retry}
            >
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
