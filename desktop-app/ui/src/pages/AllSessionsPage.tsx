import { type CSSProperties, useEffect, useId, useMemo } from 'react'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext/types'
import { useChatListContext } from '@contexts/ChatListContext'
import { useNavigationContext } from '@contexts/NavigationContext'
import { Badge, Button, EmptyState, Field, SelectInput } from '@components/Common'
import { chatStateBadgeOf } from '@components/agents/ChatStateBadge'
import { useCatalogAutoPaginate } from '@hooks/useCatalogAutoPaginate'
import { useIntersectionVisible } from '@hooks/useIntersectionVisible'
import { useSessionPresentation } from '@hooks/useSessionPresentation'
import { sessionPresentationKey } from '@lib/agentDisplayLabels'
import { formatRelativeTime } from '@lib/format'
import type { AllSessionsPageProps } from './AllSessionsPage.types'

// A native <select> cannot carry `null`; the empty string stands for every agent.
const ALL_AGENTS_VALUE = ''

/**
 * Every visible session across agents, newest first, optionally narrowed to one
 * agent. The table reads the session catalog page by page: `all`, or the
 * filtered agent's own feed, and pages on while its end is on screen. Rows open
 * their chat through the same navigation entry as the sidebar. Titles and
 * labels come from the shared session presentation so a chat reads the same
 * here and in the sidebar; filtering, keys and navigation use the references.
 */
export function AllSessionsPage({ agentFilter, onAgentFilterChange }: AllSessionsPageProps) {
  const { sessionsTableFeed, mountSessionsTableFeed, heldAgentRefs, sessionStateByChatKey } =
    useChatListContext()
  const { handleSelectChatAgent } = useNavigationContext()
  const { agentLabels, sessionLabels } = useSessionPresentation()
  const filterId = useId()
  const [sentinelRef, sentinelVisible] = useIntersectionVisible()
  const rowCellIdPrefix = useId()

  useEffect(() => mountSessionsTableFeed(agentFilter), [agentFilter, mountSessionsTableFeed])

  // Until the feed of this filter is mounted, the table has nothing of its own
  // to show: it reads as loading, never as another filter's rows.
  const feedKey = agentFilter === null ? 'all' : `agent:${agentFilter}`
  const feed = sessionsTableFeed?.key === feedKey ? sessionsTableFeed : null
  useCatalogAutoPaginate(feed, sentinelVisible)

  // Offered from the access catalog, not from the loaded rows: an agent whose
  // sessions are past the loaded pages stays reachable. Held agents show no
  // sessions anywhere, so they are not offered. The current filter stays
  // selectable even when it left the list: otherwise the select would silently
  // show a different agent than it filters.
  const agentOptions = useMemo(() => {
    const held = new Set(heldAgentRefs)
    const refs = Object.keys(agentLabels).filter(ref => !held.has(ref))
    if (agentFilter !== null && !refs.includes(agentFilter)) refs.push(agentFilter)
    return refs
      .map(ref => ({ ref, label: agentLabels[ref] ?? ref }))
      .sort((left, right) => left.label.localeCompare(right.label))
  }, [agentFilter, agentLabels, heldAgentRefs])

  const rows = feed?.rows ?? []
  const loading = feed === null || feed.loading
  const failureRow = feed?.failureRow ?? null
  // Pages whose rows are all held back still leave the table empty while more
  // may come: "No sessions" only once nothing is left to load or retry.
  const mayHaveMore = failureRow !== null || feed?.loadingMore === true || feed?.hasMore === true
  // With no row yet and the chain still open (a tail in flight, or a Retry-After
  // window pausing it), the table is still loading; a failure row speaks for itself.
  const pagingIntoEmpty = rows.length === 0 && failureRow === null && mayHaveMore

  const retry = () => {
    if (!feed) return
    // A broken chain, or a first head that never published, has no cursor to
    // retry: only a new head restarts it.
    if (failureRow === 'broken' || failureRow === 'head') feed.refresh({ forced: true })
    else feed.retryTail()
  }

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

          {loading || pagingIntoEmpty ? (
            <EmptyState title="Loading sessions…" body="Fetching your recent sessions." />
          ) : rows.length === 0 && !mayHaveMore ? (
            <EmptyState
              title="No sessions"
              body={
                agentFilter === null
                  ? 'Start a chat to see it here.'
                  : 'This agent has no recent sessions.'
              }
            />
          ) : rows.length > 0 ? (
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
                  const sessionTitle = presentation?.title ?? session.title
                  const sessionLabel = presentation?.label ?? sessionTitle
                  // A second line only when the title collides: the agent column
                  // already names the agent of every other row.
                  const disambiguator =
                    presentation && presentation.label !== presentation.title
                      ? presentation.secondary
                      : null
                  const stateBadge = chatStateBadgeOf(
                    sessionStateByChatKey[makeTaskKey(session.agentRef, session.id)],
                    session.unreadTerminal === true
                  )
                  // The row's accessible name is its session label, which a screen
                  // reader announces instead of the cells; the agent and date cells,
                  // and the state badge when there is one, are attached as its
                  // description so they are still read.
                  const agentCellId = `${rowCellIdPrefix}-agent-${index}`
                  const updatedCellId = `${rowCellIdPrefix}-updated-${index}`
                  const stateId = `${rowCellIdPrefix}-state-${index}`
                  const describedBy = stateBadge
                    ? `${agentCellId} ${updatedCellId} ${stateId}`
                    : `${agentCellId} ${updatedCellId}`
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
                        aria-describedby={describedBy}
                        onClick={() =>
                          handleSelectChatAgent(session.agentRef, {
                            chatId: session.id,
                            selectLatest: false,
                            title: sessionTitle,
                          })
                        }
                      >
                        <span className="da-grid__cell all-sessions-row__title">
                          <span className="all-sessions-row__heading">
                            <span className="all-sessions-row__primary">{sessionTitle}</span>
                            {stateBadge ? (
                              <span className="all-sessions-row__state">
                                <Badge variant={stateBadge.variant} label={stateBadge.label} />
                                {/* The row is described by plain text: how a reader
                                    treats a labelled status nested in the
                                    description varies, plain text reads the same. */}
                                <span id={stateId} hidden>
                                  {stateBadge.label}
                                </span>
                              </span>
                            ) : null}
                          </span>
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
          ) : null}

          {!loading && failureRow !== null ? (
            <div className="all-sessions-more" role="status" data-testid="all-sessions-more-failed">
              <span>
                {failureRow === 'head' ? "Couldn't load sessions." : "Couldn't load more sessions."}
              </span>
              <Button color="neutral" onClick={retry} size="xs" variant="text">
                Retry
              </Button>
            </div>
          ) : null}
          {!loading ? (
            <div
              ref={sentinelRef}
              className="all-sessions-sentinel"
              data-testid="all-sessions-sentinel"
              aria-hidden="true"
            />
          ) : null}
        </section>
      </div>
    </section>
  )
}
