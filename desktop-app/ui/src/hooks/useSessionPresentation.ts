import { useMemo } from 'react'
// Aliased specifiers on purpose: the identity-presentation browser fixture swaps
// these modules by specifier, and a relative path would load the real query hook
// without its provider.
import { useChatListContext } from '@contexts/ChatListContext'
import { useAgentsDataController } from '@hooks/domain/useAgentsDataController'
import {
  agentDisplayLabels,
  sessionDisplayLabels,
  sessionPresentationKey,
} from '@lib/agentDisplayLabels'
import type { SessionPresentation } from './useSessionPresentation.types'

/**
 * Agent labels over the access catalog only (display names and agent list),
 * never over the loaded rows: a page that brings or drops an agent's sessions
 * must not rename the agent.
 */
export function presentAgents(
  agentDisplayByName: Record<string, string>,
  agentNames: readonly string[]
): Record<string, string> {
  return agentDisplayLabels([...Object.keys(agentDisplayByName), ...agentNames], agentDisplayByName)
}

/** Session labels and titles, by `sessionPresentationKey`, over the session union. */
export function presentSessions(
  sessions: ReadonlyArray<{ agentRef: string; id: string; title: string }>,
  agentLabels: Record<string, string>
): Record<string, SessionPresentation> {
  const labels = sessionDisplayLabels(sessions, agentLabels)
  return Object.fromEntries(
    sessions.map(session => {
      const key = sessionPresentationKey(session.agentRef, session.id)
      return [key, { ...labels[key]!, title: session.title }]
    })
  )
}

/**
 * Presentation labels for the cross-agent session list, shared by every surface
 * that shows a session so one chat carries the same title, label and accessible
 * name everywhere. Labels are allocated over the union of the mounted feeds,
 * never a filtered subset: a filter must not change what a row is called. An
 * agent the catalog has no name for keeps its identifier.
 */
export function useSessionPresentation() {
  const { sessionUnion } = useChatListContext()
  return useSessionPresentationOf(sessionUnion)
}

/** `useSessionPresentation` over a given session union, for callers outside the chat-list context. */
export function useSessionPresentationOf(
  sessionUnion: ReadonlyArray<{ agentRef: string; id: string; title: string }>
) {
  const { agentDisplayByName, agentNames } = useAgentsDataController()

  const agentLabels = useMemo(
    () => presentAgents(agentDisplayByName, agentNames),
    [agentDisplayByName, agentNames]
  )

  const sessionLabels = useMemo(
    () => presentSessions(sessionUnion, agentLabels),
    [sessionUnion, agentLabels]
  )

  return { agentLabels, sessionLabels }
}
