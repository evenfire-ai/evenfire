export type AllSessionsPageProps = {
  /** The agent reference the table is narrowed to; `null` lists every agent. */
  agentFilter: string | null
  /** Replaces the filter of the open All sessions tab. Not a navigation. */
  onAgentFilterChange: (agentFilter: string | null) => void
}
