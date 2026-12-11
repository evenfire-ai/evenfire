import { useMemo } from 'react'
// Aliased specifiers on purpose: the identity-presentation browser fixture swaps
// these modules by specifier, and a relative path would load the real query hook
// without its provider.
import { useChatListContext } from '@contexts/ChatListContext'
import { useAgentsDataController } from '@hooks/domain/useAgentsDataController'
import { agentDisplayLabels, sessionDisplayLabels } from '@lib/agentDisplayLabels'

/**
 * Presentation labels for the cross-agent session list, shared by every surface
 * that shows it so one chat carries the same agent label and accessible name
 * everywhere. Labels are allocated over the complete list, never a filtered
 * subset: a filter must not change what a row is called. An agent the catalog
 * has no name for keeps its identifier.
 */
export function useSessionPresentation() {
  const { latestChatSessions } = useChatListContext()
  const { agentDisplayByName } = useAgentsDataController()

  const agentLabels = useMemo(
    () =>
      agentDisplayLabels(
        [
          ...Object.keys(agentDisplayByName),
          ...latestChatSessions.map(session => session.agentRef),
        ],
        agentDisplayByName
      ),
    [agentDisplayByName, latestChatSessions]
  )

  const sessionLabels = useMemo(
    () => sessionDisplayLabels(latestChatSessions, agentLabels),
    [latestChatSessions, agentLabels]
  )

  return { agentLabels, sessionLabels }
}
