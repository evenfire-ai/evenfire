import type { DbClient } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import { rootLogger } from '../../observability/logger.js'
import { recipeKey, workflowAccessOf } from '../../services/access/workflowAccess.js'
import {
  asRecord,
  getResourceName,
  getResourceNamespace,
  listRecipesWithoutRuns,
} from '../../services/workflows/workflowRecipeAccessService.js'

const logger = rootLogger.child({ module: 'sandbox-ui-scope' })

/**
 * Decides whether to grant `sandbox:ui:view` to a user at RPC token issuance:
 * whether they reach at least one recipe with a `spec.ui` block, directly or
 * through any of their teams.
 *
 * Returns false on a K8s or DB failure. Granting on error would over-permission
 * users while the registry is broken; the registry endpoint is the authoritative
 * gate downstream, so a missing scope only affects whether rpc-proxy attempts a
 * session mint.
 */
export async function userHasUiBearingRecipeAccess(
  userId: string,
  gateway: K8sGateway,
  db: Pick<DbClient, 'query'>
): Promise<boolean> {
  try {
    const access = await workflowAccessOf(db, userId)
    if (access.size === 0) return false
    return (await listRecipesWithoutRuns(gateway)).some(
      recipe =>
        asRecord(asRecord(recipe.spec)?.ui) &&
        access.has(
          recipeKey({ namespace: getResourceNamespace(recipe), name: getResourceName(recipe) })
        )
    )
  } catch (err) {
    logger.warn({ err }, 'Sandbox UI scope access check failed')
    return false
  }
}
