export type GrantEveryoneSubject = {
  agent: string
  /** The agent the channel leaves with this save, if it changes. */
  previousAgent: string | null
}

export type GrantEveryoneDecision = 'confirmed' | 'cancelled' | 'countUnavailable'

export type GrantEveryoneRequest = GrantEveryoneSubject & {
  agentHasTeams: boolean
  membersWithoutAgent: number
  resolve: (decision: GrantEveryoneDecision) => void
}
