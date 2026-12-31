/** How long the pages of a signed link wait for control-api. */
export const PUBLIC_TOKEN_TIMEOUT_MS = 15_000

/**
 * How long the completion of an administrator invitation waits. It can replace
 * the administrator who invited, and control-api waits up to 15 seconds for a
 * lock before it answers `503 removal_busy`. A shorter wait here would hide that
 * answer.
 */
export const COMPLETE_ADMIN_INVITATION_TIMEOUT_MS = 30_000
