import { type CSSProperties, useId, useMemo } from 'react'
import { useChatListContext } from '@contexts/ChatListContext'
import { useNavigationContext } from '@contexts/NavigationContext'
import { EmptyState, Field, SelectInput } from '@components/Common'
import { useSessionPresentation } from '@hooks/useSessionPresentation'
import { sessionPresentationKey } from '@lib/agentDisplayLabels'
import { formatRelativeTime } from '@lib/format'
import type { AllSessionsPageProps } from './AllSessionsPage.types'

// A native <select> cannot carry `null`; the empty string stands for every agent.
const ALL_AGENTS_VALUE = ''

/**
 * Every visible session across agents, newest first, optionally narrowed to one
 * agent. Rows open their chat through the same navigation entry as the sidebar.
 * Labels come from the shared session presentation so a chat reads the same
 * here and in the sidebar; filtering, keys and navigation use the references.
 */
export function AllSessionsPage({ agentFilter, onAgentFilterChange }: AllSessionsPageProps) {
  const { latestChatSessions, latestChatSessionsLoading } = useChatListContext()
  const { handleSelectChatAgent } = useNavigationContext()
  const { agentLabels, sessionLabels } = useSessionPresentation()
  const filterId = useId()
  const rowCellIdPrefix = useId()

  const rows = useMemo(
    () =>
      agentFilter === null
        ? latestChatSessions
        : latestChatSessions.filter(session => session.agentRef === agentFilter),
    [agentFilter, latestChatSessions]
  )

  // Offered over the complete list, so another agent stays reachable while a
  // filter is applied. The current filter stays selectable even with no rows:
  // otherwise the select would silently show a different agent than it filters.
  const agentOptions = useMemo(() => {
    const refs = [...new Set(latestChatSessions.map(session => session.agentRef))]
    if (agentFilter !== null && !refs.includes(agentFilter)) refs.push(agentFilter)
    return refs
      .map(ref => ({ ref, label: agentLabels[ref] ?? ref }))
      .sort((left, right) => left.label.localeCompare(right.label))
  }, [agentFilter, agentLabels, latestChatSessions])

  const loading = latestChatSessionsLoading && latestChatSessions.length === 0

  return (
    <section className="page all-sessions-page">
      <div className="page-header">
        <h2>All sessions</h2>
        <p className="muted">Recent sessions across your agents.</p>
      </div>

      <div className="page-layout">
        <section className="page-card all-sessions-card">
          <div className="all-sessions-toolbar">
            <Field label="Agent" htmlFor={filterId}>
              <SelectInput
                id={filterId}
                dense
                value={agentFilter ?? ALL_AGENTS_VALUE}
                onChange={event =>
                  onAgentFilterChange(
                    event.target.value === ALL_AGENTS_VALUE ? null : event.target.value
                  )
                }
              >
                <option value={ALL_AGENTS_VALUE}>All agents</option>
                {agentOptions.map(option => (
                  <option key={option.ref} value={option.ref}>
                    {option.label}
                  </option>
                ))}
              </SelectInput>
            </Field>
          </div>

          {loading ? (
            <EmptyState title="Loading sessions…" body="Fetching your recent sessions." />
          ) : rows.length === 0 ? (
            <EmptyState
              title="No sessions"
              body={
                agentFilter === null
                  ? 'Start a chat to see it here.'
                  : 'This agent has no recent sessions.'
              }
            />
          ) : (
            <div
              className="da-grid"
              style={
                {
                  '--da-grid-cols': 'minmax(0, 2fr) minmax(0, 1fr) minmax(0, 0.6fr)',
                } as CSSProperties
              }
            >
              <div className="da-grid__head">
                <span className="da-grid__col-header">Title</span>
                <span className="da-grid__col-header">Agent</span>
                <span className="da-grid__col-header da-grid__col-header--right">Updated</span>
              </div>
              <div className="da-grid__body">
                {rows.map((session, index) => {
                  const presentation =
                    sessionLabels[sessionPresentationKey(session.agentRef, session.id)]
                  const sessionLabel = presentation?.label ?? session.title
                  // A second line only when the title collides: the agent column
                  // already names the agent of every other row.
                  const disambiguator =
                    presentation && presentation.label !== session.title
                      ? presentation.secondary
                      : null
                  // The row's accessible name is its session label, which a screen
                  // reader announces instead of the cells; the agent and date cells
                  // are attached as its description so they are still read.
                  const agentCellId = `${rowCellIdPrefix}-agent-${index}`
                  const updatedCellId = `${rowCellIdPrefix}-updated-${index}`
                  return (
                    <div
                      key={sessionPresentationKey(session.agentRef, session.id)}
                      className="all-sessions-row"
                      data-testid="agent-chat-row"
                      data-agent-ref={session.agentRef}
                      data-chat-id={session.id}
                    >
                      <button
                        type="button"
                        className="da-grid__row da-grid__row--clickable"
                        aria-label={`Open ${sessionLabel}`}
                        aria-describedby={`${agentCellId} ${updatedCellId}`}
                        onClick={() =>
                          handleSelectChatAgent(session.agentRef, {
                            chatId: session.id,
                            selectLatest: false,
                            isRemote: session.remote === true,
                            title: session.title,
                          })
                        }
                      >
                        <span className="da-grid__cell all-sessions-row__title">
                          <span className="all-sessions-row__primary">{session.title}</span>
                          {disambiguator ? (
                            <span className="all-sessions-row__secondary" title={disambiguator}>
                              {disambiguator}
                            </span>
                          ) : null}
                        </span>
                        <span id={agentCellId} className="da-grid__cell all-sessions-row__agent">
                          {agentLabels[session.agentRef] ?? session.agentRef}
                        </span>
                        <span
                          id={updatedCellId}
                          className="da-grid__cell da-grid__cell--right all-sessions-row__time"
                        >
                          {session.updatedAt ? formatRelativeTime(session.updatedAt) : '—'}
                        </span>
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </section>
      </div>
    </section>
  )
}
