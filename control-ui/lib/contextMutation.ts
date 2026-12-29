import type { ContextSpec } from './api'

export type ContextUpdatePayload = {
  metadata: { resourceVersion: string }
  spec: ContextSpec
}

const CONTEXT_VERSION_UNAVAILABLE = 'context_version_unavailable'

export function buildContextUpdatePayload(
  resourceVersion: string | undefined,
  spec: ContextSpec
): ContextUpdatePayload {
  const version = resourceVersion?.trim()
  if (!version) {
    throw Object.assign(
      new Error('A required version is unavailable. Reload before changing access.'),
      { code: CONTEXT_VERSION_UNAVAILABLE }
    )
  }
  return { metadata: { resourceVersion: version }, spec }
}

/** True when the update was never sent because the loaded Context had no version. */
export function isContextVersionUnavailable(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === CONTEXT_VERSION_UNAVAILABLE
}

export function contextMutationError(error: unknown, fallback: string): string {
  if ((error as { status?: unknown } | null)?.status === 409) {
    return 'This access changed since it was loaded. Reload the page before applying your changes.'
  }
  return error instanceof Error ? error.message : fallback
}
