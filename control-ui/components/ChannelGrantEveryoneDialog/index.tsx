'use client'

import React, { useState } from 'react'
import { ConfirmationDialog } from '@clerum/frontend-components'
import { grantEveryoneText, grantEveryoneTitle } from '@constants/communicationChannelAccess'
import { getAgentTeams, getAgentUsers } from '@lib/api'
import type { GrantEveryoneDecision, GrantEveryoneRequest, GrantEveryoneSubject } from './types'

/**
 * Asks before a save that gives an agent to every active member. It counts the
 * members who would receive it for each request, so the number shown is never
 * one loaded for another agent or before an earlier save. Without the number
 * there is no question to ask, and the save must not go on.
 */
export function useGrantEveryoneDialog(confirmLabel: string) {
  const [request, setRequest] = useState<GrantEveryoneRequest | null>(null)

  async function confirmGrantEveryone(
    subject: GrantEveryoneSubject
  ): Promise<GrantEveryoneDecision> {
    let count: number | undefined
    let agentHasTeams: boolean
    try {
      const [users, teams] = await Promise.all([
        getAgentUsers(subject.agent),
        getAgentTeams(subject.agent),
      ])
      count = users.activeMembersWithoutAgent
      agentHasTeams = (teams.items ?? []).length > 0
    } catch {
      // Not dropped: the page says that the number could not be loaded.
      return 'countUnavailable'
    }
    // A control-api older than the count does not send it.
    if (count === undefined) return 'countUnavailable'
    const membersWithoutAgent = count
    return new Promise(resolve =>
      setRequest({ ...subject, agentHasTeams, membersWithoutAgent, resolve })
    )
  }

  function decide(decision: GrantEveryoneDecision) {
    request?.resolve(decision)
    setRequest(null)
  }

  const grantEveryoneDialog = request ? (
    <ConfirmationDialog
      open
      tone="warning"
      title={grantEveryoneTitle(request.agent)}
      description={grantEveryoneText(request)}
      confirmLabel={confirmLabel}
      onCancel={() => decide('cancelled')}
      onConfirm={() => decide('confirmed')}
    />
  ) : null
  return { confirmGrantEveryone, grantEveryoneDialog }
}
