/** Shared limits for helper sub-agents. */
export const SPAWN_MAX_TASKS = 4
export const HOST_MAX_RUNNING_HELPERS = 8
export const HELPER_MAX_ITERATIONS = 25
export const HELPER_TEXT_MAX_CHARS = 8000
export const HELPER_LABEL_MAX_CHARS = 40
export const HELPER_LABEL_PATTERN = new RegExp(`^[A-Za-z0-9 _-]{1,${HELPER_LABEL_MAX_CHARS}}$`)
/** The label rule in words: the schema shows it to the model, and a refusal repeats it. */
export const HELPER_LABEL_RULE = `1 to ${HELPER_LABEL_MAX_CHARS} characters from A-Z, a-z, 0-9, space, _ and -`
export const SPAWN_DEADLINE_GRACE_MS = 30_000
export const HELPER_MODEL_CONCURRENCY = { oauthBroker: 2, other: 4 } as const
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
