import type { GovernedTracePrincipalKind } from '@lib/governedTrace'

const KINDS: Record<GovernedTracePrincipalKind, string> = {
  control_admin: 'Control UI administrator',
  canonical_admin: 'Administrator with a member account',
  platform_user: 'Platform user',
  deployment_operator: 'Deployment operator',
  system: 'System principal',
  unresolved: 'Unresolved principal',
}

/** The kind in words. One that this page does not know yet is shown as it is. */
export function formatPrincipalKind(kind: string): string {
  return Object.hasOwn(KINDS, kind) ? KINDS[kind as GovernedTracePrincipalKind] : kind
}

/** Whether somebody acted in Control UI itself, with either kind of account. */
export function isAdministratorKind(kind: string | null | undefined): boolean {
  return kind === 'control_admin' || kind === 'canonical_admin'
}

/** Whether the id of the principal is the id of a member, who has a page. */
export function isMemberKind(kind: string | null | undefined): boolean {
  return kind === 'platform_user' || kind === 'canonical_admin'
}
