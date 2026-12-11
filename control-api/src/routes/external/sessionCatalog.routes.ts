import { type Request, type Response, Router } from 'express'
import {
  type HiddenItemV1,
  type HideRejectionCode,
  SESSION_CATALOG_DEFAULT_LIMIT,
  SESSION_CATALOG_MAX_LIMIT,
  buildHideBatchResponse,
  isValidHiddenItem,
  isValidHostRef,
  parseHideBatchRequest,
} from '@clerum/session-catalog-contract'
import { config } from '../../config.js'
import { createExternalClientRateLimiters } from '../../middleware/externalClientIdentity.js'
import {
  type ExternalAuthedRequest,
  requireExternalUserParamMatch,
  requireValidExternalSessionToken,
} from '../../middleware/externalSessionAuth.js'
import { rateLimitMiddleware } from '../../middleware/rateLimitMiddleware.js'
import {
  type SessionCatalogReadDeps,
  hideSessionCatalogItems,
  listSessionCatalogPage,
} from '../../services/sessionCatalog/readService.js'

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LIMIT_PATTERN = /^[1-9][0-9]{0,2}$/

type QueryValue = { ok: true; value: string | null } | { ok: false }

// A repeated parameter arrives as an array and a bracketed one as an object;
// both are rejected instead of silently picking one value.
function singleQueryValue(req: Request, name: string): QueryValue {
  const raw = req.query[name]
  if (raw === undefined) return { ok: true, value: null }
  if (typeof raw !== 'string') return { ok: false }
  return { ok: true, value: raw }
}

function invalidQuery(res: Response, field: string): void {
  res.status(400).json({ error: 'invalid_query', field })
}

/**
 * The desktop's session catalog (C7 read, C8 hide) under /external/users.
 * Mounted ahead of the users router so these routes run their own session and
 * edge-limit chain once, instead of also passing through the users chain.
 * The user always comes from the session: the path user must match it.
 */
export function createExternalSessionCatalogRouter(deps: SessionCatalogReadDeps = {}): Router {
  const router = Router()
  const rateLimits = createExternalClientRateLimiters(
    'session-catalog',
    config.approvalRlExternalClientIpPerMin,
    config.approvalRlExternalEdgePerMin
  )
  const guards = [...rateLimits, requireValidExternalSessionToken, requireExternalUserParamMatch()]
  // Hiding writes rows, so it also has a per-user budget across all of the
  // user's sessions and addresses, stricter than the per-session edge one.
  const userMutationLimit = rateLimitMiddleware({
    bucketType: 'external_user',
    maxPerMinute: config.approvalRlExternalPerMin,
    getBucketKey: req => {
      const userId = (req as ExternalAuthedRequest).externalAuth?.userId
      return userId ? `user:${userId}:session-catalog-hide` : null
    },
    onBackendUnavailable: 'process-memory',
  })
  const mutationGuards = [...guards, userMutationLimit]

  router.get('/external/users/:userId/sessions', ...guards, async (req, res, next) => {
    try {
      const agent = singleQueryValue(req, 'agent')
      if (!agent.ok || (agent.value !== null && !isValidHostRef(agent.value))) {
        return invalidQuery(res, 'agent')
      }
      const limitValue = singleQueryValue(req, 'limit')
      if (!limitValue.ok) return invalidQuery(res, 'limit')
      let limit: number = SESSION_CATALOG_DEFAULT_LIMIT
      if (limitValue.value !== null) {
        limit = LIMIT_PATTERN.test(limitValue.value) ? Number(limitValue.value) : 0
        if (limit < 1 || limit > SESSION_CATALOG_MAX_LIMIT) return invalidQuery(res, 'limit')
      }
      const cursor = singleQueryValue(req, 'cursor')
      if (!cursor.ok) return invalidQuery(res, 'cursor')

      const claims = (req as ExternalAuthedRequest).externalAuth!
      // A team id that is not a UUID cannot name a team row: it grants nothing.
      const teamId =
        typeof claims.teamId === 'string' && CANONICAL_UUID.test(claims.teamId)
          ? claims.teamId
          : null
      const outcome = await listSessionCatalogPage(
        { userId: claims.userId, teamId, agent: agent.value, limit, cursor: cursor.value },
        { ...deps, log: req.log?.child({ module: 'session-catalog' }) ?? deps.log }
      )
      if (outcome.kind === 'invalid_cursor') {
        return res.status(400).json({ error: 'invalid_cursor' })
      }
      return res.status(200).json(outcome.page)
    } catch (error) {
      return next(error)
    }
  })

  router.post(
    '/external/users/:userId/sessions/hidden',
    ...mutationGuards,
    async (req, res, next) => {
      try {
        const parsed = parseHideBatchRequest(req.body)
        if (!parsed.ok) {
          return res.status(400).json({ error: 'invalid_hide_batch', reason: parsed.reason })
        }
        const valid: HiddenItemV1[] = []
        const validIndexes: number[] = []
        const rejected: Array<{ index: number; code: HideRejectionCode }> = []
        parsed.items.forEach((item, index) => {
          if (isValidHiddenItem(item)) {
            valid.push({ agent: item.agent, chatId: item.chatId })
            validIndexes.push(index)
          } else rejected.push({ index, code: 'invalid_item' })
        })
        const userId = (req as ExternalAuthedRequest).externalAuth!.userId
        const outcome = await hideSessionCatalogItems(userId, valid, deps)
        for (const position of outcome.overLimit) {
          rejected.push({ index: validIndexes[position]!, code: 'hidden_limit' })
        }
        rejected.sort((a, b) => a.index - b.index)
        return res.status(200).json(buildHideBatchResponse({ hidden: outcome.hidden, rejected }))
      } catch (error) {
        return next(error)
      }
    }
  )

  router.delete(
    '/external/users/:userId/sessions/:agent/:chatId',
    ...mutationGuards,
    async (req, res, next) => {
      try {
        const item = { agent: req.params.agent, chatId: req.params.chatId }
        if (!isValidHiddenItem(item)) return res.status(400).json({ error: 'invalid_item' })
        const userId = (req as ExternalAuthedRequest).externalAuth!.userId
        // A single hide has no per-item answer to carry the rejection, so a key
        // that does not fit under the cap is a conflict with the user's state;
        // an already hidden key still answers 204.
        const outcome = await hideSessionCatalogItems(userId, [item], deps)
        if (outcome.overLimit.length > 0) return res.status(409).json({ error: 'hidden_limit' })
        return res.status(204).end()
      } catch (error) {
        return next(error)
      }
    }
  )

  return router
}
