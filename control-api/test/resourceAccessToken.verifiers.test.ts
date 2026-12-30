import { describe, expect, it, vi } from 'vitest'
import jwt from 'jsonwebtoken'
import { createPublicKey, randomUUID } from 'node:crypto'
import { HOST_EDGE_ASSERTION_HEADER } from '@clerum/action-context-contracts'
import { config } from '../src/config.js'

/**
 * The resource access token shares key, issuer and audience with the RPC access
 * token, so nothing but its claims keeps it apart. Every verifier of a token that
 * control-api signs is run here, from its own service, against the real token of
 * its family (the witness that it is set up to accept one) and against the
 * resource token, as issued and signed again the way that family is signed. The
 * reverse is checked on the two verifiers of the resource token.
 *
 * Not here: what control-api signs with a key of its own for the plugin registry,
 * and the tokens that workflow-recipes or a shared HMAC secret sign.
 */
const publicPem = vi.hoisted(() => (key: string) => {
  const { createPublicKey: toPublic } = process.getBuiltinModule('node:crypto')
  return toPublic(key).export({ type: 'spki', format: 'pem' }).toString()
})

vi.mock('../../rpc-proxy/src/config.js', async () => {
  const { config: own } = await import('../src/config.js')
  return {
    config: {
      jwtPublicKey: own.rpcJwtPublicKey,
      jwtIssuer: own.rpcJwtIssuer,
      jwtAudience: own.rpcJwtAudience,
    },
  }
})
vi.mock('../../external-rest-api/src/config.js', async () => {
  const { config: own } = await import('../src/config.js')
  return {
    config: {
      jwtPublicKey: publicPem(own.sessionJwtPrivateKey),
      jwtIssuer: own.jwtIssuer,
      jwtAudience: own.jwtAudience,
    },
  }
})
vi.mock('../../mcp-host/src/config', async () => {
  const { config: own } = await import('../src/config.js')
  return {
    config: {
      enableAuth: true,
      hostName: 'agent-x',
      namespace: own.hostsNamespace,
      authJwtPublicKey: own.rpcJwtPublicKey,
      authJwtIssuer: own.rpcJwtIssuer,
      authJwtAudience: own.rpcJwtAudience,
    },
  }
})
vi.mock('../../mcp-host/src/logger', () => ({ logger: { warn: vi.fn() } }))
// The refresh token also asks whether it was already used: it was not.
vi.mock('../src/db.js', () => ({ pool: { query: async () => ({ rows: [], rowCount: 0 }) } }))

const [
  { issueResourceAccessToken, verifyResourceAccessToken },
  rpcToken,
  delegation,
  receipt,
  { issueHostEdgeAssertion },
  sessionV1,
  sessionV2,
  admin,
  mcpHost,
  broker,
  { signGfsToken },
  { signWfcBrowsingToken },
  { signWrcDelegationToken },
  { prepareActionOperationTarget },
  { canonicalResourceIdentity },
  { verifyRpcToken },
  { verifyResourceAccessToken: verifyAtRpcProxy },
  rpcProxyDelegation,
  { verifyToken: verifyEdgeSession },
  { requireScope },
  { runtimeEdgeGuard },
  { verifyPlatformJwt: verifyCodexPlatformJwt },
  { verifyPlatformJwt: verifyGrokPlatformJwt },
  { loadVerificationKey },
  { verifyGfsToken },
  { JwtVerifier: WorkspaceFilesVerifier },
  workflowRecipes,
  { McpApiAuthenticator },
  codexTicket,
  grokTicket,
  sdkTicket,
  { signCodexAdminPermit },
  { signGrokAdminPermit },
  { verifyExecutionTicket: verifyCodexTicketAtProxy },
  { verifyExecutionTicket: verifyGrokTicketAtProxy },
  { verifyAdminPermit: verifyCodexAdminPermit },
  { verifyAdminPermit: verifyGrokAdminPermit },
] = await Promise.all([
  import('../src/utils/auth/resourceAccessToken.js'),
  import('../src/utils/auth/rpcAuthToken.js'),
  import('../src/utils/auth/userDelegationV2Token.js'),
  import('../src/utils/auth/hostMessageAdmissionReceipt.js'),
  import('../src/utils/auth/hostEdgeAssertion.js'),
  import('../src/utils/auth/externalSessionAuthToken.js'),
  import('../src/utils/auth/userSessionV2Token.js'),
  import('../src/utils/auth/adminAuthToken.js'),
  import('../src/utils/auth/mcpHostJwtToken.js'),
  import('../src/utils/auth/oauthBrokerJwtToken.js'),
  import('../src/auth/gfsToken.js'),
  import('../src/utils/auth/wfcBrowsingToken.js'),
  import('../src/utils/auth/delegationToken.js'),
  import('../src/services/access/actionMessageId.js'),
  import('../src/services/access/resourceIdentity.js'),
  import('../../rpc-proxy/src/authToken.js'),
  import('../../rpc-proxy/src/resourceAccessToken.js'),
  import('../../rpc-proxy/src/userDelegationV2.js'),
  import('../../external-rest-api/src/authToken.js'),
  import('../../mcp-host/src/server/authMiddleware.js'),
  import('../../mcp-host/src/server/edgeRuntimeAuth.js'),
  import('../../codex-llm-proxy/src/auth/platformJwtVerifier.js'),
  import('../../grok-llm-proxy/src/auth/platformJwtVerifier.js'),
  import('../../gfs-controller/src/auth/keys.js'),
  import('../../gfs-controller/src/auth/verify.js'),
  import('../../workspace-files-controller/src/auth/jwtVerifier.js'),
  import('../../workflow-recipes/src/workflow/workflowAuth.js'),
  import('../../host-context-controller/src/mcpApiAuthentication.js'),
  import('../src/services/llmProviderAttemptTicket.js'),
  import('../src/services/grokProviderAttemptTicket.js'),
  import('../src/services/pluginWorkloadSdkCredentialTicket.js'),
  import('../src/services/codexSubscriptionCatalog.js'),
  import('../src/services/grokSubscriptionCatalog.js'),
  import('../../codex-llm-proxy/src/auth/executionTicketVerifier.js'),
  import('../../grok-llm-proxy/src/auth/executionTicketVerifier.js'),
  import('../../codex-llm-proxy/src/auth/adminPermitVerifier.js'),
  import('../../grok-llm-proxy/src/auth/adminPermitVerifier.js'),
])

const USER = '10000000-0000-4000-8000-000000000001'
const SID = '20000000-0000-4000-8000-000000000002'
const HOST = 'agent-x'
const session = { sub: USER, sid: SID, sv: 1 }
const RESOURCES = {
  host: { kind: 'host', ref: HOST },
  recipe: { kind: 'recipe', namespace: config.sandboxNamespace, name: 'report' },
} as const

const hash = (prefix: string, letter: string) => `${prefix}_${letter.repeat(43)}`
const hostResource = canonicalResourceIdentity({
  environmentId: 'development:local',
  type: 'host',
  logicalId: `${config.hostsNamespace}/${HOST}`,
})
const chat = prepareActionOperationTarget({
  operationId: 'chat.message.invoke',
  resource: hostResource,
  operationTarget: {
    hostRef: `${config.hostsNamespace}/${HOST}`,
    channelType: 'rpc',
    channelId: 'chat-1',
  },
  allocateMessageId: () => randomUUID(),
})

const receiptRequest = {
  version: 2,
  principal: { sub: USER, sid: SID, sessionVersion: 1 },
  delegationJti: randomUUID(),
  resource: hostResource,
  operationId: 'chat.message.invoke',
  target: chat.target,
  targetHash: chat.targetHash,
  accessPathId: hash('ap1', 'a'),
  authorizationRevision: hash('ar1', 'b'),
  behaviorBindingHash: hash('bh2', 'c'),
} as never
const receiptCaller = { service: 'rpc-proxy', trustPlane: 'internal_service_token' } as never
const receiptContext = {
  sendNonce: randomUUID(),
  delegationExpiresAt: Math.floor(Date.now() / 1000) + 300,
} as never

/** Whether an Express guard lets a request with these headers through. */
function admits(
  guard: (req: never, res: never, next: never) => void,
  headers: Record<string, string>
): boolean {
  let admitted = false
  const res = { status: () => res, json: () => res }
  guard({ headers, body: {} } as never, res as never, (() => (admitted = true)) as never)
  return admitted
}

const issueRt = () =>
  rpcToken.issueRpcAccessToken({ userId: USER, teamId: null, role: 'member' }, undefined, [HOST])!
    .token
const issueDelegation = () =>
  delegation.issueUserDelegationV2({
    principal: { userId: USER, sid: SID, sessionVersion: 1 },
    operationIds: ['chat.message.invoke'],
    resource: hostResource,
    preparedTargets: { 'chat.message.invoke': chat },
    accessPathId: hash('ap1', 'a'),
    authorizationRevision: hash('ar1', 'b'),
    behaviorBindingHash: hash('bh2', 'c'),
    pathKind: 'direct',
    effectiveTeamId: null,
  } as never)
const issueSessionV1 = () =>
  sessionV1.signExternalSessionToken({
    userId: USER,
    email: 'member@example.test',
    teamId: null,
    role: 'member',
    authGeneration: 1,
  })
const issueSessionV2 = () =>
  sessionV2.signUserSessionV2Token(
    {
      ...session,
      jti: randomUUID(),
      email: 'member@example.test',
      auth_time: Math.floor(Date.now() / 1000),
      amr: ['pwd'],
    },
    Math.floor(Date.now() / 1000)
  )
const mcpHostToken = (
  issue: typeof mcpHost.issueMcpHostAccessJwt | typeof mcpHost.issueMcpHostRefreshJwt,
  scopes: never[] = []
) => issue(config.sandboxNamespace, 'report', undefined, { workflowControlScopes: scopes }).token

const llmProxyConfig = {
  jwtPublicKey: publicPem(config.adminJwtPrivateKey),
  jwtIssuer: config.adminJwtIssuer,
} as never
const gfsKey = loadVerificationKey(config.rpcJwtPublicKey)

const workspaceFiles = { sharedFileSystem: 'docs', sharedFileSystemNamespace: 'files' }
const workspaceFilesVerifier = new WorkspaceFilesVerifier({
  publicKeyPem: config.rpcJwtPublicKey,
  issuer: config.rpcJwtIssuer,
  audience: config.wfcJwtAudience,
  expectedSharedFileSystem: workspaceFiles.sharedFileSystem,
  expectedSharedFileSystemNamespace: workspaceFiles.sharedFileSystemNamespace,
})
const hccAuthenticator = new McpApiAuthenticator({
  publicKey: publicPem(config.adminJwtPrivateKey),
  issuer: config.adminJwtIssuer,
  hostNamespace: config.hostsNamespace,
})
await workflowRecipes.initializeControlApiPublicKey(publicPem(config.adminJwtPrivateKey))

const succeeds = async (verify: () => unknown): Promise<boolean> => {
  try {
    await verify()
    return true
  } catch {
    return false
  }
}

const attempt = {
  invocationId: randomUUID(),
  attemptGeneration: 1,
  providerAttemptId: randomUUID(),
  providerAttemptIndex: 1,
  policyRevision: 1,
  policyHash: 'a'.repeat(64),
}
const llmAttempt = {
  ...attempt,
  sub: `${config.sandboxNamespace}/report`,
  hostRef: HOST,
  model: 'model-1',
  requestHash: 'b'.repeat(64),
  budgetReservationId: randomUUID(),
  connectionRevision: 1,
  connectionId: randomUUID(),
}
// Takes the registration of a ticket, which its issuer writes before signing.
const ticketDb = { query: async () => ({ rows: [], rowCount: 1 }) }
const issueCodexTicket = async () =>
  (await codexTicket.issueRegisteredCodexExecutionTicket(ticketDb, llmAttempt)).executionTicket
const issueGrokTicket = async () =>
  (await grokTicket.issueRegisteredGrokExecutionTicket(ticketDb, llmAttempt)).executionTicket
const issueSdkTicket = () =>
  sdkTicket.issuePluginWorkloadSdkCredentialTicket({
    ...attempt,
    recipeNamespace: config.sandboxNamespace,
    recipeName: 'report',
    target: {
      targetRef: 'target-1',
      provider: 'openai',
      model: 'model-1',
      credentialSlot: 'slot-1',
    } as never,
  })

interface Family {
  key: string
  genuine: () => string | Promise<string>
  accepts: (token: string) => boolean | Promise<boolean>
}

const FAMILIES: Record<string, Family> = {
  'RPC access, control-api': {
    key: config.rpcJwtPrivateKey,
    genuine: issueRt,
    accepts: token => rpcToken.verifyRpcAccessToken(token) !== null,
  },
  'RPC access, rpc-proxy': {
    key: config.rpcJwtPrivateKey,
    genuine: issueRt,
    accepts: token => verifyRpcToken(token) !== null,
  },
  'RPC access, mcp-host': {
    key: config.rpcJwtPrivateKey,
    genuine: issueRt,
    accepts: token =>
      admits(requireScope('host:status:read') as never, { authorization: `Bearer ${token}` }),
  },
  'user delegation, control-api': {
    key: config.rpcJwtPrivateKey,
    genuine: issueDelegation,
    accepts: token => delegation.verifyUserDelegationV2(token) !== null,
  },
  'user delegation, rpc-proxy': {
    key: config.rpcJwtPrivateKey,
    genuine: issueDelegation,
    accepts: token => rpcProxyDelegation.verifyUserDelegationV2(token) !== null,
  },
  'message admission receipt, control-api': {
    key: config.rpcJwtPrivateKey,
    genuine: () =>
      receipt.issueHostMessageAdmissionReceipt(receiptRequest, receiptCaller, receiptContext),
    accepts: token =>
      receipt.verifyHostMessageAdmissionReceipt(
        token,
        receiptRequest,
        receiptCaller,
        receiptContext
      ),
  },
  'Host edge assertion, mcp-host': {
    key: config.rpcJwtPrivateKey,
    genuine: () =>
      issueHostEdgeAssertion({
        v: 1,
        sub: USER,
        host: `${config.hostsNamespace}/${HOST}`,
        expBound: null,
        fields: { teamId: null, scopes: ['host:status:read'] },
      } as never),
    accepts: token =>
      admits(runtimeEdgeGuard(['rpc-proxy'], undefined, 'host:status:read') as never, {
        'x-clerum-edge-caller': 'rpc-proxy',
        'x-clerum-edge-host-ref': HOST,
        'x-clerum-edge-user-id': USER,
        [HOST_EDGE_ASSERTION_HEADER]: token,
      }),
  },
  'V1 session, control-api': {
    key: config.sessionJwtPrivateKey,
    genuine: issueSessionV1,
    accepts: token => sessionV1.verifyExternalSessionToken(token) !== null,
  },
  'V1 session, external-rest-api': {
    key: config.sessionJwtPrivateKey,
    genuine: issueSessionV1,
    accepts: token => verifyEdgeSession(token) !== null,
  },
  'V2 session, control-api': {
    key: config.sessionJwtPrivateKey,
    genuine: issueSessionV2,
    accepts: token => sessionV2.verifyUserSessionV2Token(token) !== null,
  },
  'V2 session, external-rest-api': {
    key: config.sessionJwtPrivateKey,
    genuine: issueSessionV2,
    accepts: token => verifyEdgeSession(token) !== null,
  },
  'admin session, control-api': {
    key: config.adminJwtPrivateKey,
    genuine: () => admin.signAdminToken('admin-1'),
    accepts: token => admin.verifyAdminToken(token) !== null,
  },
  'mcp-host access, control-api': {
    key: config.adminJwtPrivateKey,
    genuine: () => mcpHostToken(mcpHost.issueMcpHostAccessJwt),
    accepts: token => mcpHost.verifyMcpHostAccessJwt(token) !== null,
  },
  'mcp-host access, codex-llm-proxy': {
    key: config.adminJwtPrivateKey,
    genuine: () => mcpHostToken(mcpHost.issueMcpHostAccessJwt, ['llm:codex:execute' as never]),
    accepts: token => verifyCodexPlatformJwt(token, llmProxyConfig) !== null,
  },
  'mcp-host access, grok-llm-proxy': {
    key: config.adminJwtPrivateKey,
    genuine: () => mcpHostToken(mcpHost.issueMcpHostAccessJwt, ['llm:grok:execute' as never]),
    accepts: token => verifyGrokPlatformJwt(token, llmProxyConfig) !== null,
  },
  'mcp-host refresh, control-api': {
    key: config.adminJwtPrivateKey,
    genuine: () => mcpHostToken(mcpHost.issueMcpHostRefreshJwt),
    accepts: async token => (await mcpHost.verifyMcpHostRefreshJwt(token)) !== null,
  },
  'mcp-host control, control-api': {
    key: config.adminJwtPrivateKey,
    genuine: () => mcpHost.issueMcpHostControlJwt(config.sandboxNamespace, 'report').token,
    accepts: token => mcpHost.verifyMcpHostControlJwt(token) !== null,
  },
  'OAuth broker, control-api': {
    key: config.adminJwtPrivateKey,
    genuine: () => broker.issueOAuthBrokerJwt(config.sandboxNamespace, 'report').token,
    accepts: token => broker.verifyOAuthBrokerJwt(token) !== null,
  },
  'shared drive, gfs-controller': {
    key: config.rpcJwtPrivateKey,
    genuine: () => signGfsToken({ subject: USER, drive: 'main', scopes: ['gfs.read'] }).token,
    accepts: token =>
      succeeds(() => verifyGfsToken(token, { key: gfsKey, audience: 'gfs-controller' })),
  },
  'shared files, workspace-files-controller': {
    key: config.rpcJwtPrivateKey,
    genuine: () => signWfcBrowsingToken({ subject: USER, ...workspaceFiles }).token,
    accepts: token => succeeds(() => workspaceFilesVerifier.verifyBearer(`Bearer ${token}`)),
  },
  'admin delegation, workflow-recipes': {
    key: config.adminJwtPrivateKey,
    genuine: () =>
      signWrcDelegationToken({
        adminUserId: 'admin-1',
        recipeName: 'report',
        recipeNamespace: config.sandboxNamespace,
        scope: 'artifact_read',
      }),
    accepts: token => succeeds(() => workflowRecipes.verifyIncomingToken(token)),
  },
  'mcp-host access, workflow-recipes': {
    key: config.adminJwtPrivateKey,
    genuine: () => mcpHostToken(mcpHost.issueMcpHostAccessJwt),
    accepts: token => succeeds(() => workflowRecipes.verifyPluginSdkBrokerCallerToken(token)),
  },
  'SDK credential ticket, control-api': {
    key: config.adminJwtPrivateKey,
    genuine: issueSdkTicket,
    accepts: token => sdkTicket.verifyPluginWorkloadSdkCredentialTicket(token) !== null,
  },
  'SDK credential ticket, workflow-recipes': {
    key: config.adminJwtPrivateKey,
    genuine: issueSdkTicket,
    accepts: token => succeeds(() => workflowRecipes.verifyPluginSdkCredentialTicket(token)),
  },
  'Codex execution ticket, control-api': {
    key: config.adminJwtPrivateKey,
    genuine: issueCodexTicket,
    accepts: token => codexTicket.verifyCodexExecutionTicket(token) !== null,
  },
  'Codex execution ticket, codex-llm-proxy': {
    key: config.adminJwtPrivateKey,
    genuine: issueCodexTicket,
    accepts: token => verifyCodexTicketAtProxy(token, llmProxyConfig) !== null,
  },
  'Codex admin permit, codex-llm-proxy': {
    key: config.adminJwtPrivateKey,
    genuine: () => signCodexAdminPermit('catalog_list'),
    accepts: token => verifyCodexAdminPermit(token, llmProxyConfig) !== null,
  },
  'Grok execution ticket, control-api': {
    key: config.adminJwtPrivateKey,
    genuine: issueGrokTicket,
    accepts: token => grokTicket.verifyGrokExecutionTicket(token) !== null,
  },
  'Grok execution ticket, grok-llm-proxy': {
    key: config.adminJwtPrivateKey,
    genuine: issueGrokTicket,
    accepts: token => verifyGrokTicketAtProxy(token, llmProxyConfig) !== null,
  },
  'Grok admin permit, grok-llm-proxy': {
    key: config.adminJwtPrivateKey,
    genuine: () => signGrokAdminPermit('catalog_list'),
    accepts: token => verifyGrokAdminPermit(token, llmProxyConfig) !== null,
  },
  'mcp-host access, host-context-controller': {
    key: config.adminJwtPrivateKey,
    genuine: () =>
      mcpHost.issueMcpHostAccessJwt(config.hostsNamespace, 'standalone', [HOST], {
        hccCredential: { hostUid: 'host-uid' },
      }).token,
    accepts: token =>
      succeeds(() => hccAuthenticator.authenticate({ authorization: `Bearer ${token}` })),
  },
}

/** The claims of `token`, signed as `like` is: same key, header, issuer and audience. */
function signedLike(token: string, like: string, key: string): string {
  const { iss: _iss, aud: _aud, ...claims } = jwt.decode(token) as jwt.JwtPayload
  const { header, payload } = jwt.decode(like, { complete: true })!
  const { iss, aud } = payload as jwt.JwtPayload
  return jwt.sign({ ...claims, iss, aud }, key, { algorithm: 'RS256', header })
}

/** The services that admit `token` as a resource token. */
const admittedBy = (token: string): string[] =>
  Object.entries({ 'control-api': verifyResourceAccessToken, 'rpc-proxy': verifyAtRpcProxy })
    .filter(([, verify]) => verify(token) !== null)
    .map(([service]) => service)

describe('resource access token', () => {
  it.each(Object.entries(RESOURCES))(
    'says who, from which session, and which %s',
    (_, resource) => {
      const issued = issueResourceAccessToken(session, resource)
      const claims = verifyResourceAccessToken(issued.token)!
      expect(claims).toEqual({
        typ: 'resource_access',
        ...session,
        res: resource,
        jti: expect.any(String),
        iat: expect.any(Number),
        exp: claims.iat + 120,
      })
      const { typ: _typ, ...sameClaims } = claims as typeof claims & { typ: string }
      expect(verifyAtRpcProxy(issued.token)).toEqual(sameClaims)
      expect(issued).toEqual({ token: issued.token, resource, expiresInSeconds: 120 })
      expect(Object.keys(jwt.decode(issued.token) as object).sort()).toEqual(
        ['aud', 'exp', 'iat', 'iss', 'jti', 'res', 'sid', 'sub', 'sv', 'typ'].sort()
      )
    }
  )

  const valid = () => jwt.decode(issueResourceAccessToken(session, RESOURCES.host).token) as object
  const sign = (
    claims: object,
    key = config.rpcJwtPrivateKey,
    algorithm: jwt.Algorithm = 'RS256'
  ) => jwt.sign(claims, key, { algorithm })

  it('admits its own claims signed again, so the refusals below come from what each changes', () => {
    expect(admittedBy(sign(valid()))).toEqual(['control-api', 'rpc-proxy'])
  })

  it.each<[string, Record<string, unknown>]>([
    ['the type of an RPC token', { typ: 'user' }],
    ['no type', { typ: undefined }],
    ['a subject that is not a uuid', { sub: 'user-1' }],
    ['no session', { sid: undefined }],
    ['a session that is not a uuid', { sid: 'session-1' }],
    ['no session version', { sv: undefined }],
    ['session version 0', { sv: 0 }],
    ['a fractional session version', { sv: 1.5 }],
    ['a session version in text', { sv: '1' }],
    ['no jti', { jti: undefined }],
    ['no expiry', { exp: undefined }],
    ['a past expiry', { exp: Math.floor(Date.now() / 1000) - 60 }],
    ['another issuer', { iss: 'someone-else' }],
    ['another audience', { aud: 'mcp-host' }],
    ['no resource', { res: undefined }],
    ['two resources', { res: [RESOURCES.host, RESOURCES.recipe] }],
    ['an unknown kind', { res: { kind: 'context', ref: HOST } }],
    ['a Host and a recipe in one', { res: { ...RESOURCES.recipe, ref: HOST } }],
    ['a version', { ver: 2 }],
    ['a team', { teamId: null }],
    ['scopes', { scopes: ['host:status:read'] }],
    ['a list of Hosts', { hostRefs: [HOST] }],
  ])('refuses one with %s', (_, change) => {
    const claims = Object.fromEntries(
      Object.entries({ ...valid(), ...change }).filter(([, value]) => value !== undefined)
    )
    expect(admittedBy(sign(claims))).toEqual([])
  })

  it('refuses one signed with another key, or not signed', () => {
    expect(admittedBy(sign(valid(), config.sessionJwtPrivateKey))).toEqual([])
    const [, payload] = sign(valid()).split('.')
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
    expect(admittedBy(`${header}.${payload}.`)).toEqual([])
  })

  // The two keys must differ, or the refusal above would prove nothing.
  it('the RPC and the session keys of this run are different', () => {
    const spki = (key: string) => createPublicKey(key).export({ type: 'spki', format: 'pem' })
    expect(spki(config.rpcJwtPrivateKey)).not.toBe(spki(config.sessionJwtPrivateKey))
  })
})

describe.each(Object.entries(FAMILIES))('%s', (_, family) => {
  it('accepts a genuine token of its family', async () => {
    expect(await family.accepts(await family.genuine())).toBe(true)
  })

  it.each(Object.entries(RESOURCES))(
    'refuses a resource token for a %s',
    async (_kind, resource) => {
      const { token } = issueResourceAccessToken(session, resource)
      expect(await family.accepts(token)).toBe(false)
      expect(await family.accepts(signedLike(token, await family.genuine(), family.key))).toBe(
        false
      )
    }
  )

  it('has no token that passes for a resource token', async () => {
    const genuine = await family.genuine()
    const { token } = issueResourceAccessToken(session, RESOURCES.host)
    expect(admittedBy(genuine)).toEqual([])
    expect(admittedBy(signedLike(genuine, token, config.rpcJwtPrivateKey))).toEqual([])
  })
})
