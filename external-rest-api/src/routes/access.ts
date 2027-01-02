import { Router } from 'express'
import { controlApiRequest } from '../controlApiClient.js'
import { relayControlApiEdgeRateLimit } from '../http/controlApiRetry.js'
import { type AuthedRequest, extractAuthToken, requireAuth } from '../middleware/auth.js'

const CATALOG_SECTIONS = ['hosts', 'contexts', 'connectors', 'apps', 'workflows']

/**
 * control-api applies the same rule. It is repeated here because the client drops
 * an empty parameter, which control-api would read as a request for every section.
 */
function areCatalogSections(raw: unknown): boolean {
  if (raw === undefined) return true
  if (typeof raw !== 'string') return false
  const names = raw.split(',')
  return (
    new Set(names).size === names.length && names.every(name => CATALOG_SECTIONS.includes(name))
  )
}

export function createAccessRouter(): Router {
  const router = Router()
  router.use('/me/access', requireAuth)

  // Control API errors go through next(error) to the edge's public error
  // handler, which relays Control API's status and body (M-10).
  router.get('/me/access/capabilities', async (req: AuthedRequest, res, next) => {
    try {
      const result = await controlApiRequest('GET', '/external/access/capabilities', {
        userSessionToken: extractAuthToken(req),
      })
      res.status(200).json(result)
    } catch (error) {
      next(error)
    }
  })

  router.get('/me/access/catalog', async (req: AuthedRequest, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    const { sections } = req.query
    if (!areCatalogSections(sections)) {
      res.status(400).json({ error: 'invalid_sections' })
      return
    }
    try {
      const catalog = await controlApiRequest('GET', '/external/access/catalog', {
        query: { sections: sections as string | undefined },
        userSessionToken: extractAuthToken(req),
      })
      res.status(200).json(catalog)
    } catch (error) {
      if (relayControlApiEdgeRateLimit(error, res)) return
      next(error)
    }
  })

  return router
}
