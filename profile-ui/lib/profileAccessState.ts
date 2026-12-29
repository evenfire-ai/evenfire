import type { ApprovalChannelTarget } from '../app/types/approvalChannels'
import type { ManageableTeam } from '../app/types/profile'
import { readProfileAccessCache } from './profileAccess'

export type ProfileAccessDataState = {
  approvalTargets: ApprovalChannelTarget[]
  approvalTargetsError: boolean
  approvalTargetsLoading: boolean
  manageableTeams: ManageableTeam[]
  /** The last answer was a failure. It stays set while a retry is pending. */
  manageableTeamsError: boolean
  manageableTeamsLoading: boolean
}

/**
 * Whether to offer the member pages. A failed list says nothing about the user's teams, so it
 * must not hide them from an administrator; the server authorizes every call behind them.
 */
export function canManageMembersForAccess(
  access: Pick<ProfileAccessDataState, 'manageableTeams' | 'manageableTeamsError'>
): boolean {
  return access.manageableTeams.length > 0 || access.manageableTeamsError
}

export function profileAccessStateForUser(userId: string): ProfileAccessDataState {
  if (!userId) {
    return {
      approvalTargets: [],
      approvalTargetsError: false,
      approvalTargetsLoading: false,
      manageableTeams: [],
      manageableTeamsError: false,
      manageableTeamsLoading: false,
    }
  }

  const cached = readProfileAccessCache(userId)
  return {
    approvalTargets: cached.approvalTargets ?? [],
    approvalTargetsError: false,
    approvalTargetsLoading: !cached.approvalTargets,
    manageableTeams: cached.manageableTeams ?? [],
    manageableTeamsError: false,
    manageableTeamsLoading: !cached.manageableTeams,
  }
}

export function profileAccessStateAfterManageableTeamsError(
  previous: ProfileAccessDataState
): ProfileAccessDataState {
  return {
    ...previous,
    manageableTeamsError: true,
    manageableTeamsLoading: false,
  }
}

export function profileAccessStateAfterApprovalTargetsError(
  previous: ProfileAccessDataState
): ProfileAccessDataState {
  return {
    ...previous,
    approvalTargetsError: true,
    approvalTargetsLoading: false,
  }
}
