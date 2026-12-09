/** Control-plane directory: users, teams, membership, invites, context/agent access. */
export type { AdminDeleteTeamResult, AdminDeleteUserResult } from './types.js'

export { googleLoginData, passwordLoginData, verifyUserPassword } from './login.js'

export {
  adminDeleteUser,
  createAdminUser,
  DesktopUserRetirementError,
  getAdminUserContext,
  listUsers,
  retireDesktopUser,
  updateAdminUserContext,
} from './users.js'
export type {
  DesktopUserRetirementActor,
  DesktopUserRetirementErrorCode,
  DesktopUserRetirementOutcome,
  RetireDesktopUserResult,
} from './users.js'

export {
  findNewestQualifyingRestore,
  findQualifyingRestore,
  hasPendingQualifyingRestore,
  insertPendingInvitationRestore,
  listRemovedMembers,
  restoreRemovedMember,
  restoreRemovedMemberFromControlUi,
  UserRestorationError,
} from './userRestoration.js'
export type {
  RemovedMember,
  RestoreRemovedMemberInput,
  RestoreRemovedMemberResult,
  RestoreTeam,
  UserRestorationErrorCode,
} from './userRestoration.js'

export {
  adminDeleteTeam,
  createTeam,
  createTeamForUser,
  getCurrentTeam,
  getTeamById,
  listAllTeams,
  listTeams,
  renameTeam,
} from './teams.js'

export {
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
  externalManagedInvitationResponse,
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
export type { InvitationRestoreConfirmation } from './membership.js'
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

export {
  listTeamWorkflowGrants,
  listWorkflowGrants,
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
