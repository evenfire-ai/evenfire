// No import from ./api here: the pages that are built on the server use this file too.

/** `canonical` are unified accounts. `unavailable`: control-api cannot verify who administers. */
export type IdentityMode = 'legacy' | 'canonical' | 'unavailable'

/** What `GET /admin/auth/capabilities` says to everybody, also without a session. */
export type IdentityCapabilities = {
  identityMode: IdentityMode
  setup: 'pending' | 'done'
}

export const IDENTITY_CAPABILITIES_PATH = '/api/v1/admin/auth/capabilities'

const IDENTITY_MODES: readonly unknown[] = ['legacy', 'canonical', 'unavailable']

/** Throws for anything else, so that nobody takes an answer they do not know for a mode. */
export function parseIdentityCapabilities(body: unknown): IdentityCapabilities {
  const { identityMode, setup } = (body ?? {}) as Record<string, unknown>
  if (!IDENTITY_MODES.includes(identityMode) || (setup !== 'pending' && setup !== 'done')) {
    throw new Error('unexpected answer of the identity capabilities')
  }
  return { identityMode: identityMode as IdentityMode, setup }
}

/**
 * A control-api from before the route answers its 404 for a missing route
 * (control-api/src/app.ts). It runs beside a newer Control UI during a rolling update, and
 * it knows only the old accounts: the release floor keeps it from running after the switch.
 * Another 404, such as one of a proxy, says nothing about the accounts.
 */
export function isMissingCapabilitiesRoute(status: number, body: unknown): boolean {
  // style-rules-ignore-next-line no-text-decision -- the released versions send no code, and their text is fixed
  return status === 404 && (body as { error?: unknown } | null)?.error === 'Not Found'
}

/** What a control-api without the route would have answered. */
export const CAPABILITIES_BEFORE_THE_ROUTE: IdentityCapabilities = {
  identityMode: 'legacy',
  setup: 'done',
}

/** The refusals that a page gets when it was loaded in another mode, or before the setup. */
const CHANGED_CODES: ReadonlySet<unknown> = new Set([
  'unified_accounts',
  'unified_accounts_required',
  'not_available_with_unified_accounts',
  'username_not_used',
  'legacy_accounts_closed',
  'authority_unverifiable',
  'setup_pending',
  'setup_unavailable',
  // A page from before the switch names no account that it has seen, confirms nothing, and
  // sends the address of a member together with the name.
  'expected_required',
  'confirmation_required',
  'invalid_observed_generation',
  'binding_changed',
])

/** True when a refused request says that the capabilities have to be read again. */
export function saysIdentityCapabilitiesChanged(error: unknown): boolean {
  return CHANGED_CODES.has((error as { code?: unknown } | null | undefined)?.code)
}
