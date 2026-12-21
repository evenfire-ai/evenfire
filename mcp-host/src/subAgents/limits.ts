/** Shared limits for helper sub-agents. */
export const SPAWN_MAX_TASKS = 4
export const HOST_MAX_RUNNING_HELPERS = 8
export const HELPER_MAX_ITERATIONS = 25
export const HELPER_TEXT_MAX_CHARS = 8000
export const HELPER_LABEL_MAX_CHARS = 40
export const SPAWN_DEADLINE_GRACE_MS = 30_000
// Helper model calls in flight per Host, shared by every chat on it. Four on an
// oauth-broker chain lets one spawn's four helpers run together; it is half of
// one subscription proxy replica's stream gate (STREAM_LIMITS.maxConcurrentStreams,
// 8), which queues the overflow for up to 60 s before refusing it.
export const HELPER_MODEL_CONCURRENCY = { oauthBroker: 4, other: 4 } as const
export const HELPER_IMAGE_CONCURRENCY_OAUTH_BROKER = 1
export const HANDBACK_MAX_ENTRIES = 8
export const HANDBACK_ARGUMENTS_MAX_CHARS = 2000

export const HOST_CAP_TEXT = `spawn_agent has reached max running helpers for this host (${HOST_MAX_RUNNING_HELPERS}/${HOST_MAX_RUNNING_HELPERS}). Wait for one to finish.`
export const WITHHELD_RESULT_TEXT =
  "This call needs the person's approval. It was not run, and it is listed for the agent."

export function connectRequiredResultText(server: string): string {
  return `This call needs the person to connect ${server} first. It did not complete, and it is listed for the agent.`
}

export function unavailableToolResultText(name: string): string {
  return `Tool ${name} is not available to helpers.`
}
