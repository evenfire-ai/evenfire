export const WORKFLOW_RECIPES_INTERNAL_BASE_URL =
  'http://workflow-recipes.control-plane.svc.cluster.local:8082'

export function buildWrcWorkflowArtifactsUrl(recipeName: string, artifactName?: string): string {
  const base =
    `${WORKFLOW_RECIPES_INTERNAL_BASE_URL}/api/v1/workflow/` +
    `${encodeURIComponent(recipeName)}/artifacts`
  return artifactName ? `${base}/${encodeURIComponent(artifactName)}` : base
}

/** The answers of workflow-recipes when it has asked for the administrator again. */
const ADMIN_STOPS: Record<string, number> = {
  admin_proof_stale: 403,
  admin_proof_unverifiable: 503,
}

/**
 * Whether workflow-recipes has stopped because of the administrator. Its answer then
 * goes on to the client as it is, with the files that were deleted before. Null for
 * every other answer, whose body stays unread unless it has such a status.
 */
export async function adminStopOfWrc(
  upstream: Response
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  if (!Object.values(ADMIN_STOPS).includes(upstream.status)) return null
  // Of another shape it is another answer, and the caller has one for those.
  const answer = (await upstream
    .clone()
    .json()
    .catch(() => null)) as Record<string, unknown> | null
  const { error, message, deleted } = answer ?? {}
  if (typeof error !== 'string' || ADMIN_STOPS[error] !== upstream.status) return null
  return {
    status: upstream.status,
    body: { error, message, ...(Array.isArray(deleted) ? { deleted } : {}) },
  }
}
