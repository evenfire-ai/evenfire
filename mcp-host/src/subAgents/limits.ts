/** Shared limits for helper sub-agents. */
export const SPAWN_MAX_TASKS = 4
export const HOST_MAX_RUNNING_HELPERS = 8
export const HELPER_MAX_ITERATIONS = 25
export const HELPER_TEXT_MAX_CHARS = 8000
export const HELPER_LABEL_MAX_CHARS = 40
export const SPAWN_DEADLINE_GRACE_MS = 30_000
/** Wall-clock deadline for a whole spawn_agent call when approval cards apply (30 minutes); without cards the helper limit plus SPAWN_DEADLINE_GRACE_MS applies. */
export const SPAWN_CARD_DEADLINE_MS = 30 * 60_000
/** A helper approval card expires 10 minutes after it becomes visible, whatever the Host's approval timeout is. */
export const HELPER_CARD_EXPIRY_MS = 10 * 60_000
export const HELPER_MODEL_CONCURRENCY = { oauthBroker: 2, other: 4 } as const
export const HELPER_IMAGE_CONCURRENCY_OAUTH_BROKER = 1
export const HANDBACK_MAX_ENTRIES = 8
export const HANDBACK_ARGUMENTS_MAX_CHARS = 2000

export const HOST_CAP_TEXT = `spawn_agent has reached max running helpers for this host (${HOST_MAX_RUNNING_HELPERS}/${HOST_MAX_RUNNING_HELPERS}). Wait for one to finish.`
/** A helper's call the person already refused, or whose card expired, earlier in the same spawn. */
export const HELPER_SPAWN_DENIED_TEXT =
  'The person already refused this call in this run. It was not run.'
/** A helper's call the person denied on its approval card. */
export const HELPER_CARD_DENIED_TEXT = 'The person denied this call. It was not run.'
/** A helper's call whose approval card expired before anyone decided it. */
export const HELPER_CARD_EXPIRED_TEXT = 'The approval card for this call expired. It was not run.'
/** A queued helper call that the decision read again at the queue front now denies. */
export const HELPER_RECHECK_DENIED_TEXT = 'This call is no longer allowed. It was not run.'
export const WITHHELD_RESULT_TEXT =
  "This call needs the person's approval. It was not run, and it is listed for the agent."

export function connectRequiredResultText(server: string): string {
  return `This call needs the person to connect ${server} first. It did not complete, and it is listed for the agent.`
}

export function unavailableToolResultText(name: string): string {
  return `Tool ${name} is not available to helpers.`
}
