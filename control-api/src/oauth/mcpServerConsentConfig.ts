import {
  type GrantScope,
  type McpServerOAuthSpecInput,
  type RemoteOAuthSpecIncoherence,
  type ResolvedServerOAuthSubject,
  remoteOAuthSpecIncoherenceOf,
  resolveServerOAuth,
  resolveServerOAuthSubject,
} from './mcpServerOAuthSpec.js'
import { isKnownOAuthProvider } from './providers.js'
import { isValidRemoteServerNameSegment, remoteCallbackVariant } from './remoteCallback.js'

/** McpServer shape read to tell whether consent can be asked for it. */
export type McpServerConsentInput = McpServerOAuthSpecInput & {
  spec?: McpServerOAuthSpecInput['spec'] & { auth?: { type?: unknown } }
}

/**
 * What a McpServer's own configuration says about asking consent for it. Every
 * kind but `ok` is one the authorize-URL mint answers with a 4xx; those that
 * carry `grantScope` are answered only to a caller who passes the access gate of
 * that scope, because they disclose how the server is configured.
 */
export type McpServerConsentConfig =
  | { kind: 'ok'; grantScope: GrantScope; subject: ResolvedServerOAuthSubject }
  | { kind: 'not_oauth_server' }
  | { kind: 'incoherent'; grantScope: GrantScope; reason: RemoteOAuthSpecIncoherence }
  /** Per-server callback of a name that cannot be a URL segment: its route would never match. */
  | { kind: 'invalid_callback_name'; grantScope: GrantScope }
  | { kind: 'unsupported_provider'; grantScope: GrantScope; provider: string }

/**
 * The part of the consent mint that depends only on the CR. It says nothing of
 * what lives elsewhere: the client Secret, the registered DCR client or the
 * configured callback origin.
 */
export function mcpServerConsentConfig(server: McpServerConsentInput): McpServerConsentConfig {
  const coordinate = server.spec?.auth?.type === 'oauth' ? resolveServerOAuth(server) : null
  if (!coordinate) return { kind: 'not_oauth_server' }
  const { grantScope } = coordinate
  const reason = remoteOAuthSpecIncoherenceOf(server, 'consent')
  if (reason) return { kind: 'incoherent', grantScope, reason }
  const subject = resolveServerOAuthSubject(server, 'consent')
  if (!subject) return { kind: 'not_oauth_server' }

  const { remote, generic, provider } = subject.decl
  if (remote) {
    return remoteCallbackVariant(remote) === 'per-server' &&
      !isValidRemoteServerNameSegment(server.metadata?.name)
      ? { kind: 'invalid_callback_name', grantScope }
      : { kind: 'ok', grantScope, subject }
  }
  if (!generic && !isKnownOAuthProvider(provider)) {
    return { kind: 'unsupported_provider', grantScope, provider }
  }
  return { kind: 'ok', grantScope, subject }
}
