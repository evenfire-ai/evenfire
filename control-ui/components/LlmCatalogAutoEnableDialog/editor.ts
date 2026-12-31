import type { LlmProviderCatalogPolicy } from '@lib/api.types'

/** adminActorText in control-api/src/services/identity/adminActor.ts writes this kind. */
const MEMBER_ACCOUNT = 'canonical_admin:'

/** Who last changed the policy, with name and kind. A form without a name stays as it is. */
export function describeEditor({ updated_by, updated_by_name }: LlmProviderCatalogPolicy): string {
  if (!updated_by) return 'Unknown admin'
  if (updated_by.startsWith(MEMBER_ACCOUNT)) {
    return `${updated_by_name ?? updated_by.slice(MEMBER_ACCOUNT.length)} (administrator)`
  }
  return updated_by_name ? `${updated_by_name} (earlier admin account)` : updated_by
}
