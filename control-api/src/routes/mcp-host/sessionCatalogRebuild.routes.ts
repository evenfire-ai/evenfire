import express, { type NextFunction, type Request, type Response, Router } from 'express'
import {
  MAX_INGEST_BODY_BYTES,
  MAX_REBUILD_ROWS,
  type ParsedRebuildPhase,
  buildBindingMismatchError,
  buildInvalidBatchError,
  buildRebuildEndResponse,
  buildRebuildNotActiveError,
  buildRebuildPoll,
  buildRebuildStartResponse,
  buildStaleEpochError,
  buildUnknownNonceError,
  checkEventBinding,
  parseRebuildPhase,
} from '@clerum/session-catalog-contract'
import { config } from '../../config.js'
import { mcpHostHttpMetrics } from '../../middleware/mcpHostHttpMetrics.js'
import { requireMcpHostJwt } from '../../middleware/mcpHostJwtAuth.js'
import { rateLimitMiddleware } from '../../middleware/rateLimitMiddleware.js'
import { rootLogger } from '../../observability/logger.js'
import {
  type PageProblem,
  type RebuildPhaseOutcome,
  type SessionCatalogRebuildDeps,
  applySessionCatalogRebuildPhase,
  pollSessionCatalogRebuild,
} from '../../services/sessionCatalog/rebuildService.js'
import { mcpHostRateLimitBucketKey } from '../../utils/auth/mcpHostJwtToken.js'
import { bodyParserRejectionReason } from './sessionCatalog.routes.js'

export const SESSION_CATALOG_REBUILD_PATH = '/mcp-host/session-catalog/rebuild'

const LOG_MODULE = 'session-catalog'
const fallbackLog = rootLogger.child({ module: LOG_MODULE })

// Logs carry hostRef, nonce, attempt and bounded reason codes only: never the
// chatId, title or sessionKey of a snapshot row.
function requestLog(req: Request) {
  return req.log?.child({ module: LOG_MODULE }) ?? fallbackLog
}

function boundHostRef(req: Request): string | null {
  const hostRef = req.mcpHostJwt!.hostRefs[0]
  // A Host name is DNS-1123 and never carries '/'; a recipe binding does.
  return hostRef && !hostRef.includes('/') ? hostRef : null
}

// A rebuild that is no longer active or a snapshot epoch that moved on is the
// normal end of an abandoned attempt, not a fault of the Host.
const ROUTINE_REJECTIONS = new Set(['rebuild_not_active', 'stale_epoch'])

function reject(
  req: Request,
  res: Response,
  status: number,
  reason: string,
  body: object,
  context: { hostRef?: string; nonce?: string } = {}
): void {
  // Before the JWT the caller is unknown, so those rejections log at debug
  // (mcpHostHttpMetrics still logs every non-401 4xx).
  const level = !req.mcpHostJwt ? 'debug' : ROUTINE_REJECTIONS.has(reason) ? 'info' : 'warn'
  requestLog(req)[level]({
    event: 'session_catalog_rebuild_rejected',
    hostRef: context.hostRef,
    nonce: context.nonce,
    reason,
    status,
  })
  res.status(status).json(body)
}

// A snapshot row must be valid and belong to the token's Host. Either fault
// is a rebuilder bug; the service fails the rebuild for it, but only after
// checking the page belongs to the current attempt and epoch.
function pageProblem(
  phase: Extract<ParsedRebuildPhase, { phase: 'rows' }>,
  hostRef: string
): PageProblem | null {
  if (phase.rowError) {
    return { status: 400, rowIndex: phase.rowError.rowIndex, reason: phase.rowError.reason }
  }
  for (const [rowIndex, row] of phase.rows.entries()) {
    const binding = checkEventBinding(row, hostRef)
    if (binding.ok) continue
    return binding.code === 'fields_mismatch'
      ? { status: 400, rowIndex, reason: 'fields_mismatch' }
      : { status: 403, rowIndex, reason: 'host_binding_mismatch' }
  }
  return null
}

// Row indexes point into a rebuild page, which holds more rows than an ingest
// batch holds events.
const PAGE_INDEX = { maxItems: MAX_REBUILD_ROWS } as const

function sendPhaseOutcome(
  req: Request,
  res: Response,
  outcome: RebuildPhaseOutcome,
  context: { hostRef: string; nonce: string }
): void {
  switch (outcome.kind) {
    case 'started':
      res.status(200).json(buildRebuildStartResponse({ attempt: outcome.attempt }))
      return
    case 'page_accepted':
      res.status(204).end()
      return
    case 'ended':
      res.status(200).json(
        buildRebuildEndResponse({
          status: outcome.status,
          rowCount: outcome.rowCount,
          error: outcome.error,
        })
      )
      return
    case 'not_active':
      reject(
        req,
        res,
        409,
        'rebuild_not_active',
        buildRebuildNotActiveError({ status: outcome.status, rebuildError: outcome.rebuildError }),
        context
      )
      return
    case 'unknown_nonce':
      reject(req, res, 404, 'unknown_nonce', buildUnknownNonceError(), context)
      return
    case 'stale_epoch':
      reject(req, res, 409, 'stale_epoch', buildStaleEpochError(outcome.currentEpochSeq), context)
      return
    case 'invalid_page': {
      const { problem } = outcome
      const body =
        problem.rowIndex === undefined
          ? buildInvalidBatchError({ reason: problem.reason })
          : problem.status === 403
            ? buildBindingMismatchError(problem.rowIndex, PAGE_INDEX)
            : buildInvalidBatchError(
                { eventIndex: problem.rowIndex, reason: problem.reason },
                PAGE_INDEX
              )
      reject(req, res, problem.status, problem.reason, body, context)
      return
    }
  }
}

/**
 * The Host side of the session catalog rebuild on the /mcp-host facade: the
 * poll and the start/rows/end phases. As in the ingest, the bounded body and
 * its shape are checked before the RS256 verification, and the Host comes only
 * from the token's `hostRefs[0]`.
 */
export function createMcpHostSessionCatalogRebuildRoutes(deps: SessionCatalogRebuildDeps): Router {
  const router = Router()
  // The app-wide parser skips this path (app.ts): pages are capped like
  // ingest batches, and the rebuilder splits a page past the cap.
  const phaseBodyParser = express.json({ limit: MAX_INGEST_BODY_BYTES, inflate: false })
  // One budget per Host for the poll and every phase; the rebuilder retries a
  // 429 with backoff within its hold window.
  const rebuildRateLimit = rateLimitMiddleware({
    bucketType: 'session_catalog_rebuild',
    maxPerMinute: config.sessionCatalogRebuildRlPerMin,
    getBucketKey: req => mcpHostRateLimitBucketKey('session-catalog-rebuild', req.mcpHostJwt),
    onBackendUnavailable: 'process-memory',
  })

  router.get(
    SESSION_CATALOG_REBUILD_PATH,
    mcpHostHttpMetrics('mcp_host_session_catalog_rebuild_poll'),
    requireMcpHostJwt,
    rebuildRateLimit,
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        try {
          const hostRef = boundHostRef(req)
          if (!hostRef) {
            reject(req, res, 403, 'host_binding_mismatch', buildBindingMismatchError(0))
            return
          }
          const poll = await pollSessionCatalogRebuild(hostRef, { ...deps, log: requestLog(req) })
          if (!poll) {
            res.status(204).end()
            return
          }
          res.status(200).json(buildRebuildPoll(poll))
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  router.post(
    SESSION_CATALOG_REBUILD_PATH,
    mcpHostHttpMetrics('mcp_host_session_catalog_rebuild_phase'),
    (req: Request, res: Response, next: NextFunction) => {
      phaseBodyParser(req, res, (err?: unknown) => {
        if (!err) {
          next()
          return
        }
        // Only the fixed type of the body-parser error is inspected; nothing
        // of it (it carries the raw body) is logged or echoed.
        const typed = err as { type?: string; status?: number }
        if (typeof typed.status !== 'number' || typed.status >= 500) {
          next(err)
          return
        }
        const reason = bodyParserRejectionReason(typed)
        const status = reason === 'body_too_large' ? 413 : 400
        reject(req, res, status, reason, buildInvalidBatchError({ reason }))
      })
    },
    (req: Request, res: Response, next: NextFunction) => {
      const parsed = parseRebuildPhase(req.body)
      if (!parsed.ok) {
        reject(req, res, 400, parsed.reason, buildInvalidBatchError({ reason: parsed.reason }))
        return
      }
      res.locals.sessionCatalogRebuildPhase = parsed.phase
      next()
    },
    requireMcpHostJwt,
    rebuildRateLimit,
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        try {
          const hostRef = boundHostRef(req)
          if (!hostRef) {
            reject(req, res, 403, 'host_binding_mismatch', buildBindingMismatchError(0))
            return
          }
          const phase = res.locals.sessionCatalogRebuildPhase as ParsedRebuildPhase
          const serviceDeps = { ...deps, log: requestLog(req) }
          const outcome = await applySessionCatalogRebuildPhase(
            hostRef,
            phase.phase === 'rows'
              ? { phase, pageProblem: pageProblem(phase, hostRef) }
              : { phase },
            serviceDeps
          )
          requestLog(req).debug({
            event: 'session_catalog_rebuild_phase',
            hostRef,
            nonce: phase.nonce,
            phase: phase.phase,
            outcome: outcome.kind,
          })
          sendPhaseOutcome(req, res, outcome, { hostRef, nonce: phase.nonce })
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  return router
}
