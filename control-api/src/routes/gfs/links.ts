import type { Router } from 'express'
import {
  buildGfsResourceLinks,
  isLocalOnlyProfileUiOrigin,
  normalizeGfsResourceUri,
  normalizeProfileUiOrigin,
} from '@clerum/desktop-app-links'
import { config } from '../../config.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { requireAuthForControlUI } from '../../middleware/controlUIAuth.js'
import { rootLogger } from '../../observability/logger.js'
import type { HttpResult } from './resolve.js'

export type ProfileUiBaseRejection = 'invalid' | 'local_only'

export interface LinksResult extends HttpResult {
  baseRejection?: ProfileUiBaseRejection
}

const BASE_UNCONFIGURED: LinksResult['body'] = { error: 'profile_ui_base_unconfigured' }

/**
 * GET /api/v1/gfs/links?uri= — share links (web + desktop deep link) for a
 * canonical gfs:// URI. The links are not credentials: whoever opens one is
 * authorized at that point, so this does not look the resource up.
 *
 * Only the already-canonical form is accepted. The package normalizer would
 * lower-case an upper-case rid, but `/gfs/resolve` treats that same input as a
 * path lookup, so accepting it would emit links to a different resource than
 * the one the caller resolved.
 */
export function linksToHttp(uri: unknown, rawBase: string, allowLocalOnly: boolean): LinksResult {
  if (typeof uri !== 'string' || normalizeGfsResourceUri(uri) !== uri) {
    return { status: 400, body: { error: 'uri_invalid' } }
  }
  if (normalizeProfileUiOrigin(rawBase) === null) {
    return { status: 503, body: BASE_UNCONFIGURED, baseRejection: 'invalid' }
  }
  // A base only the opening machine can reach yields a link that is broken for
  // everyone it is shared with, so it counts as unconfigured unless the deploy
  // explicitly opts in (local dev clusters).
  if (isLocalOnlyProfileUiOrigin(rawBase) && !allowLocalOnly) {
    return { status: 503, body: BASE_UNCONFIGURED, baseRejection: 'local_only' }
  }
  return { status: 200, body: buildGfsResourceLinks(rawBase, uri) }
}

export function registerGfsLinksRoutes(router: Router): void {
  router.get(
    '/gfs/links',
    requireAuthForControlUI,
    asyncHandler(async (req, res) => {
      const result = linksToHttp(
        req.query.uri,
        config.desktopProfileUiBaseUrl,
        config.allowLoopbackProfileUi
      )
      if (result.baseRejection) {
        // The raw base may carry userinfo, so only the classification is logged.
        ;(req.log ?? rootLogger).warn(
          { reason: result.baseRejection },
          'profile ui base unusable for gfs share links'
        )
      }
      res.status(result.status).json(result.body)
    })
  )
}
