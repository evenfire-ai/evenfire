import express, { type RequestHandler } from 'express'
import { posix } from 'node:path'
import { config } from './config.js'
import type { DbClient } from './db.js'
import { clerumErrorHandler } from './http/errorHandler.js'
import { K8sGateway } from './k8s.js'
import { type UiAuthedRequest, requireAuthForControlUI } from './middleware/controlUIAuth.js'
import { correlationIdMiddleware } from './middleware/correlationId.js'
import { requireInternalService, requireInternalToken } from './middleware/internalServiceAuth.js'
import {
  createTracingInFlightLimiter,
  getTracingMaxInFlight,
} from './middleware/tracingSubmitterAuth.js'
import { createCimdRouter } from './oauth/cimd.js'
import { createAdminAuthRouter } from './routes/admin/auth.js'
import { createAdminRouter } from './routes/admin/index.js'
import { createAdminOidcSignInRouter } from './routes/admin/oidcSignIn.js'
import { createWorkflowsAdminRouter } from './routes/admin/workflows/index.js'
import { createAuthRoutes } from './routes/auth/index.js'
import { createExternalRouter } from './routes/external/index.js'
import { createOAuthCallbackRouter } from './routes/external/oauthCallback.js'
import { createGfsRouter } from './routes/gfs/index.js'
import { createHealthRouter } from './routes/health.js'
import { createInternalActionAuthorityCheckpointRouter } from './routes/internal/actionAuthorityCheckpoint.js'
import { createInternalActionAuthorityHostWakeRouter } from './routes/internal/actionAuthorityHostWake.js'
import { createInternalAdminProofRouter } from './routes/internal/adminProof.js'
import { createInternalAdministrativeEventsRouter } from './routes/internal/administrativeEvents.js'
import { createInternalAgentRunEventsRouter } from './routes/internal/agentRunEvents.js'
import { createInternalBudgetsCheckRouter } from './routes/internal/budgetsCheck.js'
import { createInternalInfrastructureTelemetryEventsRouter } from './routes/internal/infrastructureTelemetryEvents.js'
import { createInternalLlmProviderAttemptRoutes } from './routes/internal/llmProviderAttempts.js'
import { createInternalOAuthRouter } from './routes/internal/oauth.js'
import { createInternalPluginWorkloadSdkRouter } from './routes/internal/pluginWorkloadSdk.js'
import { createInternalPr2ReadinessEvidenceRouter } from './routes/internal/pr2ReadinessEvidence.js'
import { createInternalSandboxUiRouter } from './routes/internal/sandboxUi.js'
import { createInternalApprovalPromptHistoryRouter } from './routes/internal/tracing/approvalPromptHistory.routes.js'
import { createInternalUsageEventsRouter } from './routes/internal/usageEvents.js'
import { createInternalWebhooksRouter } from './routes/internal/webhooks.js'
import { createInternalWorkflowApprovalReaderRouter } from './routes/internal/workflowApprovalReader.js'
import { createMcpHostRoutes } from './routes/mcp-host/index.js'
import { createMcpOauthRouter } from './routes/mcpOauth.js'
import { createMetricsRouter } from './routes/metrics.js'
import { createRecipeOauthRouter } from './routes/recipeOauth.js'
import { createRegistryRouter } from './routes/registry.js'
import { createRpcAccessRouter } from './routes/rpc-access/index.js'
import { actorFromRequest } from './services/identity/adminActor.js'
import { setAdministrativeOperationService } from './services/resourceService.js'
import { HccAdministrativeOutcomeBindingResolver } from './services/tracing/adminOperationBindingResolver.js'
import { runWithAdministrativeRequestContext } from './services/tracing/adminOperationContext.js'
import {
  ControlApiAdministrativeOperationService,
  PostgresAdministrativeIntentLookup,
} from './services/tracing/adminOperationService.js'
import { ApprovalPromptHistoryService } from './services/tracing/approvalPromptHistoryService.js'
import { DirectRunAttributionBindingService } from './services/tracing/directRunAttributionBindingService.js'
import { HccHealthTransitionBindingResolver } from './services/tracing/hccHealthTransitionBindingResolver.js'
import { getTracingPools, withTraceIngestTransaction } from './services/tracing/pools.js'
import { meterTracingDbClient } from './services/tracing/queryMeter.js'
import { RouteTracingSubmissionService } from './services/tracing/routeSubmissionService.js'
import {
  AgentRunBindingResolverChain,
  HostReferencedRunBindingResolver,
  WorkflowRunBindingResolver,
} from './services/tracing/workflowRunBindingResolver.js'
import {
  InfrastructureBindingResolverChain,
  WrcInfrastructureBindingResolver,
} from './services/tracing/wrcInfrastructureBindingResolver.js'

const TRACING_INTERNAL_PATH_PREFIX = '/api/v1/internal/tracing/'
const RPC_HOST_ACCESS_PATH = /^\/api\/v1\/rpc\/access\/users\/[^/]+\/mcp-hosts\/[^/]+\/?$/i
// Upload v2 part bodies are raw octet streams. They must reach the streaming
// proxy untouched; parsing them as JSON would either reject the first binary
// byte or buffer the whole part in the control plane.
const GFS_UPLOAD_PART_PATH =
  /^\/api\/v1\/(?:gfs\/proxy\/v1|external\/gfs)\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/parts\/[0-9]+$/i
// Authorize parses its own JSON, up to the larger of the Codex and Grok visual
// envelopes (35 MiB), after the cheap limiter and JWT.
// The global 150mb parser must not buffer an unauthenticated body.
const LLM_AUTHORIZE_PATH = /^\/api\/v1\/mcp-host\/llm\/provider-attempts\/authorize\/?$/i
// Session catalog ingest batches and rebuild phases parse their own JSON with
// a 256 KiB cap before the JWT; the global 150mb parser must not buffer the
// unauthenticated body first.
const SESSION_CATALOG_EVENTS_PATH = /^\/api\/v1\/mcp-host\/session-catalog\/events\/?$/i
const SESSION_CATALOG_REBUILD_PATH = /^\/api\/v1\/mcp-host\/session-catalog\/rebuild\/?$/i

// nginx selects the authorize location on the percent-decoded, dot-resolved,
// slash-collapsed URI. Apply the same canonicalization here, so an alias that
// nginx admitted with the 35 MiB allowance cannot reach the global parser.
// Returns null when the path holds a malformed percent escape.
function canonicalRequestPath(path: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch (err) {
    if (err instanceof URIError) return null
    throw err
  }
  return posix.normalize(decoded).replace(/\/+/g, '/')
}

/**
 * The JSON 404 for any request no route answered. Exported so the contract
 * test records the same body the app sends.
 */
export const externalNotFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'Not Found' })
}

export function createApp(gateway: K8sGateway) {
  const traceIngestDb: DbClient = meterTracingDbClient({
    query: (text, params) => getTracingPools().traceIngestPool.query(text, params),
  })
  const app = express()
  app.set('trust proxy', 1)
  // Reject compressed JSON before inflation: this parser runs before
  // authentication, and a small encoded body can allocate a much larger one.
  const jsonBodyParser = express.json({ limit: config.jsonBodyLimit, inflate: false })
  const tracingInFlightLimiter = createTracingInFlightLimiter(getTracingMaxInFlight())
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path.startsWith(TRACING_INTERNAL_PATH_PREFIX)) {
      tracingInFlightLimiter(req, res, next)
      return
    }
    if (req.method === 'POST' && RPC_HOST_ACCESS_PATH.test(req.path)) {
      next()
      return
    }
    if (req.method === 'PUT' && GFS_UPLOAD_PART_PATH.test(req.path)) {
      next()
      return
    }
    // Match the exemption on the canonical path without changing request
    // routing. An alias that is not the routed path gets no body parser at
    // all and ends in the routing 401/404; only the exact route parses its
    // body, after the limiter and JWT. Express also permits repeated
    // separators at router mount boundaries, which the canonical form covers.
    if (req.method === 'POST') {
      const canonicalPath = canonicalRequestPath(req.path)
      if (canonicalPath === null) {
        // The path cannot be classified, so its body is not parsed. The raw
        // URI is not logged: it is caller-controlled.
        res.status(400).json({ error: 'invalid_request' })
        return
      }
      if (
        LLM_AUTHORIZE_PATH.test(canonicalPath) ||
        SESSION_CATALOG_EVENTS_PATH.test(canonicalPath) ||
        SESSION_CATALOG_REBUILD_PATH.test(canonicalPath)
      ) {
        next()
        return
      }
    }
    jsonBodyParser(req, res, next)
  })

  // Correlation ID must be the very first middleware so every downstream log
  // line (including JSON parse errors) carries the id.
  app.use(correlationIdMiddleware)

  // /metrics served without auth (Prometheus scrape, internal only) and
  // outside the /api/v1 mount point so it is not fronted by any auth gate.
  app.use(createMetricsRouter())

  app.use(createHealthRouter(gateway))

  const api = express.Router()
  const tracingSubmissionService = new RouteTracingSubmissionService({
    transaction: withTraceIngestTransaction,
    agentRunBindingResolver: new AgentRunBindingResolverChain([
      new WorkflowRunBindingResolver(traceIngestDb),
      new HostReferencedRunBindingResolver(gateway, traceIngestDb),
    ]),
    administrativeOperationBindingResolver: new HccAdministrativeOutcomeBindingResolver(
      gateway,
      new PostgresAdministrativeIntentLookup(traceIngestDb)
    ),
    infrastructureWorkloadBindingResolver: new InfrastructureBindingResolverChain([
      new HccHealthTransitionBindingResolver(gateway),
      new WrcInfrastructureBindingResolver(traceIngestDb),
    ]),
  })
  const directRunAttributionBindingService = new DirectRunAttributionBindingService(
    withTraceIngestTransaction
  )
  setAdministrativeOperationService(
    new ControlApiAdministrativeOperationService({
      transaction: withTraceIngestTransaction,
    })
  )

  // Allows admin users in the control-ui to authenticate. The provider sign-in
  // comes first: the other router closes /admin/auth once unified accounts are used.
  api.use(createAdminOidcSignInRouter(gateway))
  api.use(createAdminAuthRouter(gateway))

  // Restrict UI auth middleware to /admin/* routes only, excluding /admin/auth/*.
  api.use('/admin', (req, res, next) => {
    if (
      req.path.startsWith('/auth/') ||
      req.path === '/workflows' ||
      req.path.startsWith('/workflows/')
    ) {
      next()
      return
    }
    void requireAuthForControlUI(req, res, next)
  })

  api.use('/admin', (req, _res, next) => {
    const { adminAuth } = req as UiAuthedRequest
    if (!adminAuth?.sub) {
      next()
      return
    }
    runWithAdministrativeRequestContext(
      {
        operatorSub: adminAuth.sub,
        requestId: req.correlationId ?? null,
        actor: actorFromRequest(adminAuth),
      },
      next
    )
  })

  // All admin/control-ui routes are mounted through a single admin router:
  // overview + resources/secrets + admin profile operations.
  api.use(createAdminRouter(gateway))

  // Internal service API used by external-rest-api and rpc-proxy for auth, directory, and access resolution.
  // Security policy requires both:
  // - Authorization: Bearer <service-token>
  // - x-service-token: <service-name>
  // The service name is mapped to an expected token and checked with timing-safe comparison.

  // mcp-host runtime routes use mcpHostJwt; provisioner issuance routes use InternalControl JWT.
  // Must be mounted BEFORE requireInternalToken which would block them.
  api.use(createMcpHostRoutes(gateway, directRunAttributionBindingService))
  api.use(createInternalActionAuthorityCheckpointRouter(gateway))
  api.use(createInternalPr2ReadinessEvidenceRouter())
  api.use(createInternalAdminProofRouter())
  api.use(createInternalActionAuthorityHostWakeRouter(gateway))
  api.use(
    createInternalAgentRunEventsRouter({
      submit: input => tracingSubmissionService.submit(input),
    })
  )
  api.use(
    createInternalApprovalPromptHistoryRouter({
      capture: input =>
        withTraceIngestTransaction(db => new ApprovalPromptHistoryService(db).capture(input)),
    })
  )
  api.use(
    createInternalAdministrativeEventsRouter({
      submit: input => tracingSubmissionService.submit(input),
    })
  )
  api.use(
    createInternalInfrastructureTelemetryEventsRouter({
      submit: input => tracingSubmissionService.submit(input),
    })
  )
  api.use(createInternalUsageEventsRouter())
  api.use(createInternalPluginWorkloadSdkRouter())
  api.use(createInternalBudgetsCheckRouter())
  api.use(createInternalWebhooksRouter(gateway))
  api.use(createInternalWorkflowApprovalReaderRouter(gateway))
  // OAuth callback receives provider redirects; auth is the signed `state`
  // parameter, not a Clerum cookie or service token. Mounted BEFORE
  // requireInternalToken so the public can hit it.
  api.use(createOAuthCallbackRouter(gateway))
  // CIMD (SEP-991): public GET of the platform's OAuth Client ID Metadata
  // Document for the remote MCP-OAuth lane. Read-only, no auth — a remote AS
  // fetches it. Mounted BEFORE requireInternalToken so it stays public.
  api.use(createCimdRouter())
  api.use(createAuthRoutes(gateway))
  // Recipe OAuth broker — background workloads present a per-recipe broker
  // token (Bearer, aud=oauth-broker). Auth is the broker token itself, not a
  // Clerum cookie or service token, so it is mounted BEFORE requireInternalToken.
  api.use(createRecipeOauthRouter(gateway))
  // OAuth mcp-server broker (U1): POST /api/v1/mcp-oauth/user-token, gated by
  // the mcp-host control JWT + scope oauth:user-token (self-authenticating, like
  // the recipe broker — mounted before the internal-token gate below).
  api.use(createMcpOauthRouter(gateway))

  // Workflow trigger endpoints use control-ui JWT auth (admin users).
  // Mounted BEFORE requireInternalToken — same pattern as mcpHost.
  api.use(createWorkflowsAdminRouter(gateway))

  // Registry identity voucher: control-ui JWT auth applied at the route
  // level. Mounted BEFORE requireInternalToken so unauthenticated callers
  // get 401 from requireAuthForControlUI rather than the service-token gate.
  api.use(createRegistryRouter())

  // gfs (Global File System) human mint contract: POST /api/v1/gfs/token.
  // control-ui JWT auth applied at the route level, so it is mounted BEFORE
  // requireInternalToken (same pattern as the registry/workflows admin routers).
  api.use(createGfsRouter())

  // Unknown GFS control-ui routes must not fall through to the internal
  // service-token gate. Stale UI bundles or mistyped GFS endpoints should
  // surface as ordinary 404s for authenticated operators, not as session
  // expiry 401s that log the browser out.
  api.use('/gfs', requireAuthForControlUI, (_req, res) => {
    res.status(404).json({ error: 'Not Found' })
  })

  // Unknown admin/control-ui routes must not fall through to the internal
  // service-token gate. Otherwise stale UI code can surface as a browser
  // session-expired logout instead of a normal missing-route error.
  api.use('/admin', (_req, res) => {
    res.status(404).json({ error: 'Not Found' })
  })

  api.use(requireInternalToken)
  api.use('/external', requireInternalService('external-rest-api'))
  api.use('/rpc', requireInternalService('rpc-proxy'))
  api.use(createExternalRouter(gateway))
  api.use(createRpcAccessRouter(gateway, directRunAttributionBindingService))
  // Sandbox UI registry: rpc-proxy resolves (recipeNs, recipeName) → upstream
  // Service. requireInternalService('rpc-proxy') is applied per-route inside
  // the router so the `/internal/sandbox-ui/...` path does not collide with
  // the `/external` and `/rpc` prefix gates above.
  api.use(createInternalSandboxUiRouter(gateway))
  // OAuth helpers (rpc-proxy → control-api). Route-level requireInternalService
  // gates the boundary; the public-facing cookie-authed endpoints live in
  // rpc-proxy and forward here with the user identity asserted in the body.
  api.use(createInternalOAuthRouter(gateway))
  api.use(createInternalLlmProviderAttemptRoutes(gateway.llmAllowedModelsConfigMap()))
  app.use('/api/v1', api)

  app.use(externalNotFoundHandler)

  app.use(clerumErrorHandler)

  return app
}
