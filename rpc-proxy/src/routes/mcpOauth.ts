import { Response, Router } from 'express'
import { config } from '../config.js'
import {
  AuthedRequest,
  extractAuthToken,
  requireRpcAuth,
  requireScope,
} from '../middleware/auth.js'
import { jsonBody } from '../middleware/jsonBody.js'
import { respondUserTokenRefused, userTokenRefusalCode } from '../services/controlApiRefusal.js'

/**
 * POST /api/v1/mcp-oauth/:mcpServerName/authorize-url
 *
 * Desktop "Connect <server>" surface (U5 reactive OAuth). After a tool-call
 * against an OAuth mcp-server returns `connect_required`, the desktop main
 * process calls this to mint a fresh provider authorize-URL, then
 * `shell.openExternal`s it so the user consents in the OS browser.
 *
 * Auth chain:
 *   1. `requireRpcAuth` — RPC JWT (RS256, iss=control-api, aud=rpc-proxy).
 *   2. `requireScope('mcp:server:invoke')` — the SAME capability the desktop
 *      already holds to invoke mcp tools (rpc.ts). Connecting is a precondition
 *      of invoking, so no new scope is issued (would be a token-issuance change
 *      in control-api). A token for a Host, whichever it is, needs no scope: it
 *      only says who the user is. It is relayed to control-api, which checks
 *      its session.
 *
 * rpc-proxy forwards IDENTITY only. control-api owns the Context-membership
 * rule (one source of truth); this route never decides which Context a
 * server belongs to. The `userId` is taken from `req.auth.sub`, never the body.
 * An MCP server has no owning Context: for a context-scoped server the body
 * `contextId` names the Context the user consents for, and control-api
 * authorizes the user's membership in it and that it enables the server. For a
 * user-scoped server control-api ignores it.
 *
 * Error propagation from control-api's internal mint endpoint:
 *   - 401 with a code about the user's token or session → 401 with that code;
 *   - any other 401 → rpc-proxy↔control-api service-token misconfig (control-api
 *     answers 401 on a bad/absent service token) or one of the Kubernetes API →
 *     coerce to 502 so the user does not read it as their own credential failure;
 *   - 403 → legitimate `context_membership_denied` → propagate verbatim;
 *   - 404 (`server_not_found`) / 400 (`not_oauth_server`, `context_required`,
 *     `invalid_request`) / 503 (`integration_not_configured`) → propagate
 *     verbatim;
 *   - 200 → `{ authorizeUrl }`.
 */

// DNS-1123 subdomain — the shape a k8s resource name takes.
const K8S_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
function isValidK8sName(name: string): boolean {
  return name.length > 0 && name.length <= 253 && K8S_NAME_RE.test(name)
}

function controlApiHeaders(req: AuthedRequest): Record<string, string> {
  return {
    authorization: `Bearer ${config.controlApiServiceToken}`,
    'x-service-token': config.controlApiServiceName,
    'content-type': 'application/json',
    ...(req.resourceAccess ? { 'x-rpc-access-token': extractAuthToken(req) } : {}),
  }
}

async function respondUnauthorized(upstream: globalThis.Response, res: Response): Promise<void> {
  // An unreadable body carries no code, so it ends in the 502.
  const code = userTokenRefusalCode(await upstream.text().catch(() => ''))
  if (code) respondUserTokenRefused(res, code)
  else res.status(502).json({ error: 'control_api_auth_failed' })
}

export function createMcpOauthRouter(): Router {
  const router = Router()

  router.post(
    '/mcp-oauth/:mcpServerName/authorize-url',
    requireRpcAuth,
    requireScope('mcp:server:invoke'),
    jsonBody,
    async (req: AuthedRequest, res: Response) => {
      const { mcpServerName } = req.params
      if (!isValidK8sName(mcpServerName)) {
        res.status(400).json({ error: 'invalid_request' })
        return
      }
      const userId = req.auth!.sub
      const contextId =
        typeof req.body?.contextId === 'string' && req.body.contextId.trim().length > 0
          ? String(req.body.contextId).trim()
          : undefined

      const upstreamUrl = `${config.controlApiBaseUrl.replace(/\/+$/, '')}/internal/mcp-oauth/authorize-url`
      let upstream: globalThis.Response
      try {
        upstream = await fetch(upstreamUrl, {
          method: 'POST',
          headers: controlApiHeaders(req),
          body: JSON.stringify({
            mcpServerName,
            userId, // from req.auth.sub — never the body
            ...(contextId ? { contextId } : {}),
          }),
          signal: AbortSignal.timeout(config.upstreamTimeoutMs),
        })
      } catch {
        res.status(502).json({ error: 'control_api_unreachable' })
        return
      }

      // 403 IS a legitimate membership denial → propagate.
      if (upstream.status === 401) {
        await respondUnauthorized(upstream, res)
        return
      }

      const upstreamText = await upstream.text().catch(() => '')

      if (upstream.ok) {
        let parsed: unknown
        try {
          parsed = JSON.parse(upstreamText)
        } catch {
          parsed = null
        }
        const authorizeUrl = (parsed as { authorizeUrl?: unknown } | null)?.authorizeUrl
        if (typeof authorizeUrl !== 'string' || !authorizeUrl) {
          res.status(502).json({ error: 'control_api_invalid_response' })
          return
        }
        res.status(200).json({ authorizeUrl })
        return
      }

      // Forward the upstream JSON error verbatim.
      res
        .status(upstream.status)
        .type(upstream.headers.get('content-type') ?? 'application/json')
        .send(upstreamText)
    }
  )

  // ── DELETE /api/v1/mcp-oauth/:mcpServerName/grant ─────────────────────────
  //
  // Desktop "Disconnect <server>" surface (spec 11 U4). Revokes the caller's
  // OAuth grant for an mcp-server. Same auth chain as the authorize-URL mint:
  //   1. `requireRpcAuth` — RPC JWT.
  //   2. `requireScope('mcp:server:invoke')` — the SAME capability the desktop
  //      already holds to connect/invoke; revoking is the inverse of connecting,
  //      so no new scope is issued.
  //
  // rpc-proxy forwards IDENTITY only. control-api owns the per-flavor
  // authorization (user: own grant; context: Context membership) — this route
  // never decides which Context a server belongs to. The `userId` is
  // `req.auth.sub`, never the body. For a context-scoped server the body
  // `contextId` names the Context whose shared grant is revoked; control-api
  // ignores it for a user-scoped server.
  //
  // Error propagation mirrors the authorize-URL route exactly:
  //   - 401 → the user's with its code, any other as 502;
  //   - 403 → legitimate `context_membership_denied` → propagate verbatim;
  //   - 404 (`server_not_found`) / 400 (`not_oauth_server`, `context_required`,
  //     `invalid_request`) → propagate verbatim;
  //   - 204 → success (idempotent; empty body).
  router.delete(
    '/mcp-oauth/:mcpServerName/grant',
    requireRpcAuth,
    requireScope('mcp:server:invoke'),
    jsonBody,
    async (req: AuthedRequest, res: Response) => {
      const { mcpServerName } = req.params
      if (!isValidK8sName(mcpServerName)) {
        res.status(400).json({ error: 'invalid_request' })
        return
      }
      const userId = req.auth!.sub
      const contextId =
        typeof req.body?.contextId === 'string' && req.body.contextId.trim().length > 0
          ? String(req.body.contextId).trim()
          : undefined

      const upstreamUrl = `${config.controlApiBaseUrl.replace(/\/+$/, '')}/internal/mcp-oauth/grant`
      let upstream: globalThis.Response
      try {
        upstream = await fetch(upstreamUrl, {
          method: 'DELETE',
          headers: controlApiHeaders(req),
          body: JSON.stringify({
            mcpServerName,
            userId, // from req.auth.sub — never the body
            ...(contextId ? { contextId } : {}),
          }),
          signal: AbortSignal.timeout(config.upstreamTimeoutMs),
        })
      } catch (err) {
        // Distinguish a timeout from a genuine connect failure. `AbortSignal.
        // timeout()` rejects fetch with a `TimeoutError`; a manual abort would
        // be `AbortError`. A timeout means control-api was reachable but slow →
        // 504 (gateway timeout); anything else → 502 (unreachable). Bind + log
        // the error either way (it was silently swallowed before).
        const name = err instanceof Error ? err.name : ''
        if (name === 'TimeoutError' || name === 'AbortError') {
          console.warn(`[RPC_PROXY] control-api disconnect timed out server=${mcpServerName}`)
          res.status(504).json({ error: 'control_api_timeout' })
          return
        }
        console.warn(
          `[RPC_PROXY] control-api disconnect fetch failed server=${mcpServerName} error=${
            err instanceof Error ? err.message : String(err)
          }`
        )
        res.status(502).json({ error: 'control_api_unreachable' })
        return
      }

      // 403 IS a legitimate membership denial → propagate.
      if (upstream.status === 401) {
        await respondUnauthorized(upstream, res)
        return
      }

      // Success is EXACTLY 204 (no body) per the internal contract. Any OTHER
      // 2xx is an unexpected shape from control-api — coerce it to 502 rather
      // than forwarding an ambiguous "success" the desktop can't interpret.
      if (upstream.status === 204) {
        res.status(204).end()
        return
      }
      if (upstream.ok) {
        console.warn(
          `[RPC_PROXY] control-api disconnect unexpected 2xx status=${upstream.status} server=${mcpServerName}`
        )
        res.status(502).json({ error: 'control_api_invalid_response' })
        return
      }

      // Forward the upstream error, but ALWAYS as application/json with a
      // structured body, preserving the upstream STATUS. control-api answers
      // JSON errors, but an intermediary (nginx, an ingress) can interpose an
      // HTML error page; reflecting its `content-type`/body would hand the
      // desktop `text/html` it can't parse. Parse the body as JSON when
      // possible; otherwise synthesize a structured error.
      const upstreamText = await upstream.text().catch(() => '')
      let parsed: unknown
      try {
        parsed = upstreamText ? JSON.parse(upstreamText) : null
      } catch {
        parsed = null
      }
      res
        .status(upstream.status)
        .json(parsed && typeof parsed === 'object' ? parsed : { error: 'control_api_error' })
    }
  )

  return router
}
