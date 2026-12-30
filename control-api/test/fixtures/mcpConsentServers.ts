import { config } from '../../src/config.js'
import type { DbClient } from '../../src/db.js'
import type { DiscoveryResult } from '../../src/oauth/discovery.js'
import type { GrantScope } from '../../src/oauth/mcpServerOAuthSpec.js'
import { MockGateway } from '../mockGateway.js'
import { bakedOAuth, genericOAuth } from './legacyOAuthGrant.js'
import {
  discoverPilot,
  installRemoteServer,
  installWorkIqServer,
  withRfc9207,
} from './perServerInstall.js'
import { PILOTS, makeInMemoryDynamicClientsDb } from './remoteOAuthDiscovery.js'

type Block = Record<string, unknown>
export type McpServerSpec = Block & { auth: { type: string }; oauth?: Block; remote?: Block }

/** A McpServer and what asking consent for it answers to a user who may connect it. */
export interface ConsentServerCase {
  what: string
  name: string
  spec: (grantScope: GrantScope) => McpServerSpec
  /** The status and body of the refusal, or null when its configuration is not refused. */
  refusal: { status: number; body: Record<string, unknown> } | null
  /** Whether the refusal comes before the access of the user is looked at. */
  beforeAccess: boolean
}

export const CONSENT_SERVERS_NAMESPACE = config.mcpServersNamespace

/** The Secret the servers of a known provider read their client id from. */
export const CONSENT_SECRET = {
  name: 'google-creds',
  data: {
    'client-id': Buffer.from('CID').toString('base64'),
    'client-secret': Buffer.from('CSEC').toString('base64'),
  },
}

const without = (block: Block, key: string): Block => {
  const { [key]: _removed, ...rest } = block
  return rest
}

/** The `spec` the remote install route writes, for a client registered beforehand. */
async function installedRemote(
  baseUrl: string,
  discovery: DiscoveryResult,
  grantScope: GrantScope
): Promise<McpServerSpec> {
  const gateway = new MockGateway(CONSENT_SERVERS_NAMESPACE)
  const db: DbClient = makeInMemoryDynamicClientsDb().db
  const savedCallbackBaseUrl = config.oauthCallbackBaseUrl
  config.oauthCallbackBaseUrl = 'https://control.example.com'
  try {
    const body = {
      serverName: 'installed',
      baseUrl,
      mode: 'pre-registered',
      clientId: 'client-abc',
      clientSecret: 'client-secret',
      grantScope,
    }
    const answer = await installRemoteServer({ gateway, db, discovery, body })
    if (answer.status !== 201) throw new Error(`install failed: ${JSON.stringify(answer.body)}`)
  } finally {
    config.oauthCallbackBaseUrl = savedCallbackBaseUrl
  }
  const cr = await gateway.getResource('mcpservers', 'installed', CONSENT_SERVERS_NAMESPACE)
  return (cr as { spec: McpServerSpec }).spec
}

/**
 * Healthy servers of every kind, and one for each 4xx the consent mint answers
 * because of how the server is configured. The remote ones are what the install
 * route writes. No install path produces a refused one, and the CRD in force
 * rejects most of them: they stand for objects older than its rules, or written
 * without that validation.
 */
export async function consentServerCases(): Promise<ConsentServerCase[]> {
  const { mcpUrl } = PILOTS.notion
  const sharedCallback = await discoverPilot(withRfc9207(PILOTS.notion))
  const ownCallback = await discoverPilot(PILOTS.notion)
  const remotes = {
    shared: {
      user: await installedRemote(mcpUrl, sharedCallback, 'user'),
      context: await installedRemote(mcpUrl, sharedCallback, 'context'),
    },
    own: {
      user: await installedRemote(mcpUrl, ownCallback, 'user'),
      context: await installedRemote(mcpUrl, ownCallback, 'context'),
    },
  }
  const workIq = (await installWorkIqServer()).spec as McpServerSpec

  // Hand-written around the oauth block: the registry install needs a catalog entry.
  const local = (oauth: Block | undefined, authType = 'oauth'): McpServerSpec => ({
    image: 'example/mcp:1',
    transport: { type: 'streamableHttp', url: 'https://mcp.example.com/mcp' },
    auth: { type: authType },
    ...(oauth ? { oauth } : {}),
  })
  const google = (s: GrantScope) => bakedOAuth('google', s)
  const shared = (s: GrantScope) => remotes.shared[s]
  const own = (s: GrantScope) => remotes.own[s]
  // The install that writes its profile takes no scope.
  const entra = (s: GrantScope) => ({ ...workIq, oauth: { ...workIq.oauth, grantScope: s } })
  const withOAuth = (spec: McpServerSpec, oauth: Block): McpServerSpec => ({
    ...spec,
    oauth: { ...spec.oauth, ...oauth },
  })
  const withoutOAuth = (spec: McpServerSpec, key: string): McpServerSpec => ({
    ...spec,
    oauth: without(spec.oauth!, key),
  })

  type Spec = ConsentServerCase['spec']
  const healthy = (what: string, name: string, spec: Spec): ConsentServerCase => ({
    what,
    name,
    spec,
    refusal: null,
    beforeAccess: false,
  })
  const notOAuth = (what: string, name: string, spec: Spec): ConsentServerCase => ({
    what,
    name,
    spec,
    refusal: { status: 400, body: { error: 'not_oauth_server' } },
    beforeAccess: true,
  })
  const refused = (
    what: string,
    name: string,
    spec: Spec,
    status: number,
    body: Record<string, unknown>
  ): ConsentServerCase => ({ what, name, spec, refusal: { status, body }, beforeAccess: false })
  const incoherent = (what: string, name: string, spec: Spec, reason: string) =>
    refused(what, name, spec, 409, { error: 'remote_oauth_spec_incoherent', reason })

  return [
    healthy('a known provider', 'baked', s => local(google(s))),
    healthy('a remote with the shared callback', 'remote-shared', shared),
    healthy('a remote with its own callback', 'remote-own', own),
    healthy('a remote of an Entra tenant', 'remote-entra', entra),
    healthy('a generic provider', 'generic', s => local(genericOAuth(s))),
    // The rule on names is of the servers with their own callback.
    healthy('a dotted name with the shared callback', 'remote.shared', shared),
    healthy('a dotted name of a known provider', 'baked.dotted', s => local(google(s))),
    notOAuth('no oauth block', 'no-block', () => local(undefined)),
    notOAuth('an oauth block with auth none', 'auth-none', s => local(google(s), 'none')),
    notOAuth('no client secret reference', 'no-secret-ref', s =>
      withoutOAuth(local(google(s)), 'clientSecretRef')
    ),
    notOAuth('no provider', 'no-provider', s => withoutOAuth(local(google(s)), 'provider')),
    notOAuth('a remote without a token endpoint', 'remote-no-token', s =>
      withoutOAuth(shared(s), 'tokenEndpoint')
    ),
    notOAuth('a generic with one of its two references', 'generic-half', s =>
      local({ ...genericOAuth(s), clientIdRef: { name: 'generic-creds', key: 'client-id' } })
    ),
    refused('an unknown provider', 'unknown-provider', s => local(bakedOAuth('acme', s)), 400, {
      error: 'unsupported_provider',
      provider: 'acme',
    }),
    refused('a dotted name with its own callback', 'remote.own', own, 400, {
      error: 'invalid_request',
    }),
    incoherent(
      'a remote that wants the token in the body',
      'remote-bearer-body',
      s => withOAuth(shared(s), { bearerInBody: true }),
      'bearer_in_body'
    ),
    incoherent(
      'a remote whose token endpoint is on another site',
      'remote-cross-site',
      s => withOAuth(own(s), { tokenEndpoint: 'https://token.example.net/token' }),
      'as_endpoints_cross_site'
    ),
    incoherent(
      'an Entra tenant whose server moved to another host',
      'remote-entra-moved',
      s => ({ ...entra(s), remote: { baseUrl: 'https://moved.example.net/mcp' } }),
      'scope_audience_mismatch'
    ),
    // Incoherent and incomplete at once: the incoherence is answered.
    incoherent(
      'a remote incoherent and incomplete',
      'remote-both',
      s => withoutOAuth(withOAuth(shared(s), { bearerInBody: true }), 'tokenEndpoint'),
      'bearer_in_body'
    ),
  ]
}

/** The server of a case as a resource to create. */
export const consentServerResource = (
  { name, spec }: ConsentServerCase,
  grantScope: GrantScope
) => ({ metadata: { name }, spec: spec(grantScope) })
