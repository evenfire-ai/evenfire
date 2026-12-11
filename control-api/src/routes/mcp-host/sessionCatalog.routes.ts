import express, { type NextFunction, type Request, type Response, Router } from 'express'
import {
  MAX_INGEST_BODY_BYTES,
  type ParsedIngestBatch,
  buildBindingMismatchError,
  buildIngestResponse,
  buildInvalidBatchError,
  buildStaleEpochError,
  checkEventBinding,
  parseIngestBatch,
} from '@clerum/session-catalog-contract'
import { config } from '../../config.js'
import { mcpHostHttpMetrics } from '../../middleware/mcpHostHttpMetrics.js'
import { requireMcpHostJwt } from '../../middleware/mcpHostJwtAuth.js'
import { rateLimitMiddleware } from '../../middleware/rateLimitMiddleware.js'
import { rootLogger } from '../../observability/logger.js'
import { sessionCatalogIngestRejectedTotal } from '../../observability/metrics.js'
import {
  type SessionCatalogIngestDeps,
  ingestSessionCatalogBatch,
} from '../../services/sessionCatalog/ingestService.js'
import { mcpHostRateLimitBucketKey } from '../../utils/auth/mcpHostJwtToken.js'

export const SESSION_CATALOG_EVENTS_PATH = '/mcp-host/session-catalog/events'

const ROUTE_LABEL = 'mcp_host_session_catalog_events'
const LOG_MODULE = 'session-catalog'
const fallbackLog = rootLogger.child({ module: LOG_MODULE })

// Logs carry hostRef, counts and bounded reason codes only: never the chatId,
// title or sessionKey of an event.
function requestLog(req: Request) {
  return req.log?.child({ module: LOG_MODULE }) ?? fallbackLog
}

function rejectBatch(
  req: Request,
  res: Response,
  status: 400 | 403 | 409 | 413,
  reason: string,
  body: object,
  hostRef?: string
): void {
  sessionCatalogIngestRejectedTotal.inc({ reason })
  // Body and shape checks run before the JWT, so they cannot tell a legitimate
  // Host from any other caller: this line logs them at debug, and only
  // rejections after the JWT (binding, fields, epoch), which come from a
  // verified Host, log at warn. The route's mcpHostHttpMetrics still logs every
  // non-401 4xx at warn with its status, so a malformed batch from a publisher
  // shows there and in the rejection counter, without the reason.
  const level = req.mcpHostJwt ? 'warn' : 'debug'
  requestLog(req)[level]({ event: 'session_catalog_batch_rejected', hostRef, reason, status })
  res.status(status).json(body)
}

// Every envelope failure is invalid_catalog_batch without eventIndex and only
// the reason tells them apart. Past the cap the status is 413, not 400: the
// publisher splits a batch on 413 (as it does on a gateway's 413) but treats a
// 400 without eventIndex as a retry of the same batch, which for an oversized
// one would never end. Aborted or truncated reads are not JSON errors either.
export function bodyParserRejectionReason(err: { type?: string; status?: number }): string {
  if (err.type === 'entity.too.large' || err.status === 413) return 'body_too_large'
  if (err.type === 'encoding.unsupported') return 'unsupported_content_encoding'
  if (err.type === 'charset.unsupported') return 'unsupported_charset'
  if (err.type === 'entity.parse.failed') return 'invalid_json'
  return 'unreadable_body'
}

/**
 * Session catalog ingest on the /mcp-host facade. The order is the
 * heartbeat's: the bounded body and its shape are checked before the RS256
 * verification, then identity comes only from the token's `hostRefs[0]`.
 * A batch is all or nothing: one invalid or foreign event rejects it without
 * a write, so the publisher can bisect and quarantine.
 */
export function createMcpHostSessionCatalogRoutes(deps: SessionCatalogIngestDeps = {}): Router {
  const router = Router()
  // The app-wide parser skips this path (app.ts), so the cap counts the bytes
  // actually read, chunked bodies included, before anything is authenticated.
  const ingestBodyParser = express.json({ limit: MAX_INGEST_BODY_BYTES, inflate: false })
  // The publisher retries a 429 with backoff, so a runaway Host slows down
  // instead of losing events.
  const ingestRateLimit = rateLimitMiddleware({
    bucketType: 'session_catalog_ingest',
    maxPerMinute: config.sessionCatalogIngestRlPerMin,
    getBucketKey: req => mcpHostRateLimitBucketKey('session-catalog-ingest', req.mcpHostJwt),
    onBackendUnavailable: 'process-memory',
  })

  router.post(
    SESSION_CATALOG_EVENTS_PATH,
    mcpHostHttpMetrics(ROUTE_LABEL),
    (req: Request, res: Response, next: NextFunction) => {
      ingestBodyParser(req, res, (err?: unknown) => {
        if (!err) {
          next()
          return
        }
        // body-parser attaches the raw body to its errors; only the fixed type
        // is inspected and nothing of the error is logged or echoed.
        const typed = err as { type?: string; status?: number }
        if (typeof typed.status !== 'number' || typed.status >= 500) {
          next(err)
          return
        }
        const reason = bodyParserRejectionReason(typed)
        const status = reason === 'body_too_large' ? 413 : 400
        rejectBatch(req, res, status, 'invalid_catalog_batch', buildInvalidBatchError({ reason }))
      })
    },
    (req: Request, res: Response, next: NextFunction) => {
      const parsed = parseIngestBatch(req.body)
      if (!parsed.ok) {
        rejectBatch(
          req,
          res,
          400,
          'invalid_catalog_batch',
          buildInvalidBatchError({ eventIndex: parsed.eventIndex, reason: parsed.reason })
        )
        return
      }
      res.locals.sessionCatalogBatch = parsed.batch
      next()
    },
    requireMcpHostJwt,
    ingestRateLimit,
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        try {
          const batch = res.locals.sessionCatalogBatch as ParsedIngestBatch
          const hostRef = req.mcpHostJwt!.hostRefs[0]
          // A Host name is DNS-1123 and never carries '/'; a recipe binding
          // (`namespace/name`) does. No event key can bind to such a claim,
          // so the first event is the first one that does not bind.
          if (!hostRef || hostRef.includes('/')) {
            rejectBatch(req, res, 403, 'host_binding_mismatch', buildBindingMismatchError(0))
            return
          }
          for (const [eventIndex, event] of batch.events.entries()) {
            const binding = checkEventBinding(event, hostRef)
            if (binding.ok) continue
            if (binding.code === 'fields_mismatch') {
              rejectBatch(
                req,
                res,
                400,
                'fields_mismatch',
                buildInvalidBatchError({ eventIndex, reason: 'fields_mismatch' }),
                hostRef
              )
            } else {
              rejectBatch(
                req,
                res,
                403,
                'host_binding_mismatch',
                buildBindingMismatchError(eventIndex),
                hostRef
              )
            }
            return
          }

          const outcome = await ingestSessionCatalogBatch(hostRef, batch, {
            ...deps,
            log: requestLog(req),
          })
          if (outcome.kind === 'stale_epoch') {
            rejectBatch(
              req,
              res,
              409,
              'stale_epoch',
              buildStaleEpochError(outcome.currentEpochSeq),
              hostRef
            )
            return
          }
          requestLog(req).debug({
            event: 'session_catalog_batch_processed',
            hostRef,
            ...outcome.counts,
          })
          res.status(200).json(
            buildIngestResponse({
              appliedThroughVersion: outcome.appliedThroughVersion,
              lastAppliedVersion: outcome.lastAppliedVersion,
            })
          )
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  return router
}
