import {
  checkCommunicationChannelAccess,
  loadCommunicationChannelAccessSubject,
} from './communicationChannelAccess.js'
import type { ExternalChannelReceivingScope } from './externalChannelExclusions.js'

/** Why a confirmed code left its channel as it was. */
export type TargetAssociationRefusal = 'target_not_ready' | 'agent_changed' | 'access_refused'

/**
 * The check of a confirmation that is about to write a channel, on the spec the
 * write starts from: an operator may have saved the channel after the
 * confirmation checked it. Null lets the write go on. It runs again on every
 * attempt of the write, and each run loads the access of the person again. A
 * failed load is thrown.
 */
export async function targetAssociationRefusal(params: {
  spec: unknown
  /** The target the medium makes of `spec`, or null when it makes none. */
  target: { agentName: string } | null
  checkedTarget: { agentName: string }
  userId: string
  receiving: ExternalChannelReceivingScope
}): Promise<TargetAssociationRefusal | null> {
  if (!params.target) return 'target_not_ready'
  if (params.target.agentName !== params.checkedTarget.agentName) return 'agent_changed'
  const subject = await loadCommunicationChannelAccessSubject(params.userId)
  return checkCommunicationChannelAccess(params.spec, subject, params.receiving) === null
    ? null
    : 'access_refused'
}
