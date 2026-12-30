import express, { Router } from 'express'
import type { Response } from 'express'
import { HOST_EDGE_RPC_PROXY_ROUTE_SCOPES } from '@clerum/action-context-contracts'
import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import { pool } from '../../db.js'
import { K8sGateway } from '../../k8s.js'
import {
  type HostAccessAuthedRequest,
  refuseUserToken,
  requireRpcTokenUserMatch,
  requireValidHostAccessToken,
  requireValidRpcAccessToken,
} from '../../middleware/rpcAccessAuth.js'
import type { RpcAccessClaims } from '../../profileTypes.js'
import {
  resolveConnectorsForAgents,
  resolveInvocableMcpServersForContexts,
} from '../../services/access/mcpInvocable.js'
import {
  type AuthorizedRpcHostAccess,
  type RpcHostAccessDenialReason,
  authorizeRpcHostAccess,
} from '../../services/access/rpcHostAccessAuthorizer.js'
import { getUserAgents, getUserContexts } from '../../services/directory/index.js'
import {
  type DirectRunAttributionBindingService,
  DirectRunBindingConflictError,
} from '../../services/tracing/directRunAttributionBindingService.js'
import { parseDirectRunBindingRequest } from '../../services/tracing/directRunBindingRequest.js'
import {
  HostEdgeAssertionBindingError,
  issueHostEdgeAssertion,
} from '../../utils/auth/hostEdgeAssertion.js'
import type { ResourceAccessClaims } from '../../utils/auth/resourceAccessToken.js'

type RpcAccessUsersRouterOptions = {
  bindingService: Pick<DirectRunAttributionBindingService, 'bind'>
  db?: Pick<DbClient, 'query'>
  bindingBudgetMs?: number
}

const DEFAULT_DIRECT_RUN_BINDING_BUDGET_MS = 750

const HOST_ACCESS_SCOPES = [
  'host:message:invoke',
  'host:status:read',
  'host:health:read',
  'host:activity:read',
  'host:approval:write',
  'host:model:write',
  'host:task:read',
  'host:session:read',
  'host:session:write',
] as const

// A resource token carries no scope, and the Host refuses an assertion that does
// not hold the one of the route: access to the Host is access to all of them.
const EVERY_HOST_ROUTE_SCOPE = [...new Set(Object.values(HOST_EDGE_RPC_PROXY_ROUTE_SCOPES))]

type HostAccessClaims = RpcAccessClaims | ResourceAccessClaims

/**
 * Response header that tells rpc-proxy why control-api denied Host access. The
 * 403 body stays exactly `{"error":"Forbidden"}` (a pinned 21-byte contract);
 * the reason travels out of band so rpc-proxy can tell removed access from
 * other denials. Scope denials from the auth middleware carry no such header.
 */
export const HOST_ACCESS_DENIAL_REASON_HEADER = 'x-host-access-denial-reason'

export function denyHostAccess(
  req: HostAccessAuthedRequest,
  res: Response,
  reason: RpcHostAccessDenialReason | 'claims_missing' | 'session_not_live'
): void {
  req.log?.warn(
    { event: 'rpc_host_access_denied', reason },
    'rpc host access denied by control-plane authority'
  )
  if (reason === 'session_not_live') {
    refuseUserToken(res, reason)
    return
  }
  res.setHeader(HOST_ACCESS_DENIAL_REASON_HEADER, reason)
  res.status(403).json({ error: 'Forbidden' })
}

/**
 * Signs the Host edge assertion for an authorized V1 Host access. Every claim but the team comes
 * from the verified token or from the authorized connection; the lifetime ends no later than
 * the token. Returns null, after answering 401 as for an expired token, when the token ends in
 * the second of issue.
 *
 * The team is always null, even for a team token: the Host attributes usage to this claim, and
 * the session's team only says which team the user signed in with, not on whose behalf they act.
 * rpc-proxy must send no team header either, because the Host refuses a pair that differs.
 */
function issueV1HostEdgeAssertion(
  res: Response,
  claims: HostAccessClaims,
  connection: AuthorizedRpcHostAccess
): string | null {
  try {
    return issueHostEdgeAssertion({
      v: 1,
      sub: claims.sub,
      host: `${config.hostsNamespace}/${connection.hostRef}`,
      expBound: claims.exp,
      fields: {
        teamId: null,
        scopes: 'res' in claims ? EVERY_HOST_ROUTE_SCOPE : claims.scopes,
      },
    })
  } catch (error) {
    if (!(error instanceof HostEdgeAssertionBindingError)) throw error
    refuseUserToken(res, 'invalid_token')
    return null
  }
}

async function bindDirectRunWithinBudget(
  bindingService: Pick<DirectRunAttributionBindingService, 'bind'>,
  input: Parameters<DirectRunAttributionBindingService['bind']>[0],
  budgetMs: number
): Promise<'recorded' | 'unavailable' | 'conflict'> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  const bindingAttempt = bindingService.bind(input).then(
    () => 'recorded' as const,
    error =>
      error instanceof DirectRunBindingConflictError
        ? ('conflict' as const)
        : ('unavailable' as const)
  )
  const deadline = new Promise<'unavailable'>(resolve => {
    timeout = setTimeout(() => resolve('unavailable'), budgetMs)
  })
  try {
    return await Promise.race([bindingAttempt, deadline])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

export function createRpcAccessUsersRouter(
  gateway: K8sGateway,
  options: RpcAccessUsersRouterOptions
): Router {
  const router = Router()
  const { bindingService, db = pool } = options
  const bindingBudgetMs = options.bindingBudgetMs ?? DEFAULT_DIRECT_RUN_BINDING_BUDGET_MS

  router.get(
    '/rpc/access/users/:userId/contexts',
    requireValidRpcAccessToken(),
    requireRpcTokenUserMatch(),
    async (req, res, next) => {
      try {
        res.status(200).json(await getUserContexts(req.params.userId))
      } catch (error) {
        next(error)
      }
    }
  )

  router.get(
    '/rpc/access/users/:userId/agents',
    requireValidRpcAccessToken(),
    requireRpcTokenUserMatch(),
    async (req, res, next) => {
      try {
        res.status(200).json(await getUserAgents(req.params.userId))
      } catch (error) {
        next(error)
      }
    }
  )

  router.get(
    '/rpc/access/users/:userId/mcp-servers',
    requireValidRpcAccessToken(),
    requireRpcTokenUserMatch(),
    async (req, res, next) => {
      try {
        const userContexts = await getUserContexts(req.params.userId)
        // `req.params.userId` is authoritative here — `requireRpcTokenUserMatch()`
        // has already bound it to the RPC token subject. The DB client follows the
        // pool-wrapper idiom used by the other oauth routes (mcpOauth.ts,
        // internal/oauth.ts): `{ query: (t, v) => pool.query(t, v) }`.
        const servers = await resolveInvocableMcpServersForContexts(
          gateway,
          config.mcpServersNamespace,
          userContexts.contextIds,
          req.params.userId,
          { query: (text, values) => pool.query(text, values) },
          config.contextsNamespace
        )
        res.status(200).json({
          userId: req.params.userId,
          contextIds: userContexts.contextIds,
          servers,
        })
      } catch (error) {
        next(error)
      }
    }
  )

  // Proactive connectors panel read-model (spec 11 U1): the CLASSIFIED fleet
  // per agent — `authorized` / `requires_setup` / `no_oauth`. Same gate as
  // `/mcp-servers`; `req.params.userId` is authoritative (bound to the RPC
  // token subject by `requireRpcTokenUserMatch()`) and flows only into the
  // grant-presence key, never from a body. Agents derive from `getUserAgents`.
  router.get(
    '/rpc/access/users/:userId/mcp-connectors',
    requireValidRpcAccessToken(),
    requireRpcTokenUserMatch(),
    async (req, res, next) => {
      try {
        const { agentNames } = await getUserAgents(req.params.userId)
        const agents = await resolveConnectorsForAgents(
          gateway,
          {
            mcpServersNamespace: config.mcpServersNamespace,
            contextsNamespace: config.contextsNamespace,
            hostsNamespace: config.hostsNamespace,
            agentNames,
            userId: req.params.userId,
          },
          { query: (text, values) => pool.query(text, values) }
        )
        res.status(200).json({ userId: req.params.userId, agents })
      } catch (error) {
        next(error)
      }
    }
  )

  // One control-plane authority serves both read-only Host resolution and the
  // message-path resolve+bind operation. Access requires the signed subject and
  // host claim, a live grant (direct or through any of the user's teams), and an
  // enabled Host CR.
  const hostAccessPath = '/rpc/access/users/:userId/mcp-hosts/:hostRef'

  router.get(
    hostAccessPath,
    requireValidHostAccessToken([...HOST_ACCESS_SCOPES]),
    async (req: HostAccessAuthedRequest, res, next) => {
      try {
        const userId = String(req.params.userId || '').trim()
        const hostRef = String(req.params.hostRef || '').trim()
        const claims = req.resourceAuth ?? req.rpcAuth
        if (!claims) {
          denyHostAccess(req, res, 'claims_missing')
          return
        }
        const authorization = await authorizeRpcHostAccess(gateway, claims, userId, hostRef, db)
        if (!authorization.authorized) {
          denyHostAccess(req, res, authorization.reason)
          return
        }
        const edgeAssertion = issueV1HostEdgeAssertion(res, claims, authorization.connection)
        if (edgeAssertion === null) return
        res.status(200).json({ ...authorization.connection, edgeAssertion })
      } catch (error) {
        next(error)
      }
    }
  )

  router.post(
    hostAccessPath,
    requireValidHostAccessToken(['host:message:invoke']),
    express.json({ limit: '2kb', strict: true }),
    async (req: HostAccessAuthedRequest, res, next) => {
      try {
        const userId = String(req.params.userId || '').trim()
        const hostRef = String(req.params.hostRef || '').trim()
        const claims = req.resourceAuth ?? req.rpcAuth
        const binding = parseDirectRunBindingRequest(req.body)
        if (!claims) {
          denyHostAccess(req, res, 'claims_missing')
          return
        }
        if (!binding) {
          res.status(400).json({ error: 'invalid_direct_run_binding' })
          return
        }

        const authorization = await authorizeRpcHostAccess(gateway, claims, userId, hostRef, db)
        if (!authorization.authorized) {
          denyHostAccess(req, res, authorization.reason)
          return
        }
        // Signed before the binding, so a token that has no lifetime left records nothing.
        const edgeAssertion = issueV1HostEdgeAssertion(res, claims, authorization.connection)
        if (edgeAssertion === null) return

        const bindingStatus = await bindDirectRunWithinBudget(
          bindingService,
          {
            ...binding,
            hostRef,
            identityIssuer: config.rpcJwtIssuer,
            actorHumanSub: claims.sub,
            userId: claims.sub,
            teamId: null,
          },
          bindingBudgetMs
        )
        if (bindingStatus === 'recorded') {
          res.status(200).json({
            ...authorization.connection,
            bindingStatus: 'recorded',
            edgeAssertion,
          })
          return
        }
        if (bindingStatus === 'conflict') {
          res.status(409).json({ error: 'direct_run_binding_conflict' })
          return
        }
        req.log?.warn(
          {
            event: 'governed_trace_operational_error',
            scope: 'agent_run',
            reason: 'attribution_binding_unavailable',
          },
          'direct run attribution binding unavailable after host authorization'
        )
        res.status(200).json({
          ...authorization.connection,
          bindingStatus: 'unavailable',
          edgeAssertion,
        })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}
