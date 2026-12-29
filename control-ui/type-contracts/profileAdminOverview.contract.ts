import type { ProfileAdminOverview } from '../lib/api'

type AssertNever<T extends never> = T

/**
 * control-api still answers a Context count per team. A Context is internal, so
 * the client type leaves the count out and no page can show it.
 */
export type ProfileAdminOverviewMustOmitContextCounts = AssertNever<
  Extract<keyof ProfileAdminOverview, 'teamContextCounts'>
>
