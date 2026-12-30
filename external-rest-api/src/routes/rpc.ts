import { Router } from 'express'
import { type AuthedRequest, extractAuthToken, requireAuth } from '../middleware/auth.js'
import { issueResourceToken, issueRpcAccessToken } from '../services/rpcService.js'
import { boundedClientVersion } from './rpcDelegations.js'

export function createRpcRouter(): Router {
  const router = Router()

  router.post('/rpc/token', requireAuth, async (req: AuthedRequest, res, next) => {
    try {
      const sessionToken = extractAuthToken(req)
      if (!sessionToken) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const result = await issueRpcAccessToken(sessionToken, req.body?.scopes, req.body?.hostRefs)
      if ('error' in result) {
        // Relay control-api's specific reason (e.g. host_access_denied) so the
        // desktop app can act on it instead of surfacing an opaque "no access".
        res.status(403).json({ error: result.error })
        return
      }
      res.status(200).json(result)
    } catch (error) {
      next(error)
    }
  })

  router.post('/rpc/resource-token', requireAuth, async (req: AuthedRequest, res, next) => {
    try {
      const result = await issueResourceToken({
        sessionToken: extractAuthToken(req),
        requestBody: req.body,
        clientVersion: boundedClientVersion(req.header('x-evenfire-client-version')),
      })
      res.setHeader('Cache-Control', 'no-store')
      res.status(200).json(result)
    } catch (error) {
      // The public error handler relays control-api's status and code.
      next(error)
    }
  })

  return router
}
