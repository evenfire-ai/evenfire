import type {
  RemoteCatalogExpectedRegistration,
  RemoteDiscoverRegistrationMode,
} from '../../lib/remoteMcp.types'
import type { GrantScopeOption } from './types'

export const REMOTE_WIZARD_STEPS = ['Identify', 'Configure', 'Confirm'] as const

export const REMOTE_WIZARD_STEP_DETAILS = [
  {
    description: 'URL and name',
    title: 'Identify the remote server',
    subtitle: 'Enter the URL of the remote MCP server and name the connector.',
  },
  {
    description: 'Detected OAuth configuration',
    title: 'Configure OAuth',
    subtitle: 'Review what discovery detected and provide any credentials the server requires.',
  },
  {
    description: 'Review and install',
    title: 'Confirm and install',
    subtitle: 'Review the pinned configuration, then install the remote connector.',
  },
] as const

export const GRANT_SCOPE_OPTIONS: readonly GrantScopeOption[] = [
  {
    value: 'user',
    label: 'Per user',
    description: 'Each user authorizes and holds their own token (recommended).',
  },
  {
    value: 'context',
    label: 'Shared account',
    description:
      'One account per agent, shared by everyone who uses it. Agents that share one connector set also share the account.',
  },
]

/** Short, operator-facing label for each detected registration mode. */
export const REGISTRATION_MODE_LABEL: Record<RemoteDiscoverRegistrationMode, string> = {
  cimd: 'Client ID Metadata Document (public client)',
  dcr: 'Dynamic Client Registration',
  manual: 'Pre-registered client required',
}

/** Registration a Marketplace entry declares it expects (catalog-mode drift notice). */
export const CATALOG_EXPECTED_REGISTRATION_LABEL: Record<
  RemoteCatalogExpectedRegistration,
  string
> = {
  cimd: REGISTRATION_MODE_LABEL.cimd,
  dcr: REGISTRATION_MODE_LABEL.dcr,
  'pre-registered': REGISTRATION_MODE_LABEL.manual,
}

/** One-line explanation shown under the detected mode. */
export const REGISTRATION_MODE_HINT: Record<RemoteDiscoverRegistrationMode, string> = {
  cimd: 'This platform registers as a public client automatically — no credentials needed.',
  dcr: 'This platform registers a client dynamically and manages its credentials for you.',
  manual:
    'The server offers neither CIMD nor dynamic registration, so you must supply a pre-registered client_id and client_secret.',
}

/**
 * Scopes the operator may type; mirrors the McpServer CRD `spec.oauth.scopes` maxItems.
 * Scopes an authorization-server profile adds (Entra's offline_access) are counted only
 * by control-api, which answers with its own message when the total is over.
 */
export const REMOTE_SCOPES_MAX = 128
