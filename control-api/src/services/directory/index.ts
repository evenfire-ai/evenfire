/** Control-plane directory: users, teams, membership, invites, context/agent access. */
export type { AdminDeleteTeamResult } from './types.js'

export { passwordLoginData, verifyUserPassword } from './login.js'

export {
  createAdminUser,
  DesktopUserRetirementError,
  getAdminUserContext,
  listUsers,
  retireDesktopUser,
  saveMemberProfile,
  updateAdminUserContext,
} from './users.js'
export type {
  DesktopUserRetirementErrorCode,
  DesktopUserRetirementOutcome,
  RetireDesktopUserResult,
} from './users.js'

export {
  adminDeleteTeam,
  createTeam,
  createTeamForMember,
  createTeamForUser,
  createTeamInTransaction,
  getCurrentTeam,
  getTeamById,
  listAllTeams,
  listTeams,
  renameTeam,
} from './teams.js'

export {
  type InvitationAsAdmin,
  acceptInvitationById,
  acceptInvitationForEmail,
  acceptInvitationForEmailInTransaction,
  getInvitationByToken,
  addMemberToTeam,
  createPasswordSetupInvitationForUser,
  createInvitation,
  createInvitationForTeams,
  createSilentInvitationForTeams,
  createManagedInvitationForUser,
  invitationWithoutToken,
  deleteManagedMemberForUser,
  deleteManagedUserForUser,
  findMemberRole,
  getPendingMemberInvitationForEmail,
  listPendingInvitationsForTeam,
  listAllPendingInvitationsAdmin,
  listManageableTeamsForUser,
  listManagedMembersForUser,
  listManagedPendingInvitationsForUser,
  resendInvitation,
  resendManagedInvitationForUser,
  revokeManagedInvitationForUser,
  revokePendingInvitation,
  findMembership,
  getMe,
  listMembers,
  listPendingInvitations,
  searchDirectory,
  DIRECTORY_SEARCH_MAX_QUERY_LENGTH,
  softDeleteMember,
  startDraftInvitationCleanup,
  stopDraftInvitationCleanup,
  updateManagedMemberRoleForUser,
  updateMemberRole,
  updateProfile,
} from './membership.js'
export {
  setInvitationPasswordForUser,
  setInvitationPasswordForEmail,
  updateUserPassword,
} from './memberPassword.js'
export {
  getTeamContexts,
  getUserContexts,
  listTeamContextsByTeam,
  listTeamsByContext,
  listUsersByContext,
  setTeamContexts,
  setUserContexts,
} from './contextAccess.js'

export {
  AgentGrantPreconditionError,
  getTeamAgents,
  getUserAgents,
  listTeamAgentsByTeam,
  listTeamsByAgent,
  listUsersByAgent,
  setAgentTeams,
  setAgentUsers,
  setTeamAgents,
  setUserAgents,
} from './agentAccess.js'

export { grantAgentAdditively } from './agentGrantAdditive.js'
export type { AgentGrantSubjects } from './agentGrantAdditive.js'

export {
  WorkflowGrantsChangedError,
  listTeamWorkflowGrants,
  listWorkflowGrants,
  listWorkflowGrantUserIds,
  setTeamWorkflowGrants,
  setWorkflowGrants,
} from './workflowGrants.js'
export type { WorkflowGrantTeam, WorkflowGrantUser } from './workflowGrants.js'

export * from './adminProvisioning.js'

export {
  requestProfilePasswordReset,
  createPasswordResetInvitation,
  createSilentPasswordResetInvitation,
} from './passwordResetInvitations.js'
