import type { OAuthInstallStep } from './types'

const INSTALL_STEP: OAuthInstallStep = {
  id: 'install',
  label: 'Install',
  description: 'Scopes and install',
  title: 'Scopes and install',
  subtitle: 'Set the grant type and scopes, then install the connector.',
}

export const STEPS: readonly OAuthInstallStep[] = [
  {
    id: 'provider',
    label: 'Provider',
    description: 'Register the redirect URI',
    title: 'Provider setup',
    subtitle: 'Register this redirect URI in the provider’s OAuth app before you continue.',
  },
  {
    id: 'credentials',
    label: 'Credentials',
    description: 'Add client credentials',
    title: 'Client credentials',
    subtitle: 'Provide the OAuth client the broker uses to exchange tokens.',
  },
  INSTALL_STEP,
]

/** The generic provider also needs its authorization server configured. */
export const GENERIC_STEPS: readonly OAuthInstallStep[] = [
  {
    id: 'provider',
    label: 'Provider',
    description: 'Register the redirect URI',
    title: 'Provider setup',
    subtitle:
      'Register this redirect URI (and, for a public client, the client id) in your authorization server before you continue.',
  },
  {
    id: 'endpoints',
    label: 'Endpoints',
    description: 'Authorization server',
    title: 'Endpoints & configuration',
    subtitle: 'Point the broker at your OAuth 2.0 authorization server and set its wire behaviour.',
  },
  {
    id: 'credentials',
    label: 'Credentials',
    description: 'Client credentials',
    title: 'Client credentials',
    subtitle:
      'Choose a public or confidential client. A confidential client needs a client secret.',
  },
  INSTALL_STEP,
]
