import { type Request, type Response, Router } from 'express'
import type { ControlApiQuery } from '../controlApiClient.js'
import { ControlApiError } from '../controlApiClient.js'
import {
  isControlApiRateLimited,
  relayControlApiQuotaHeaders,
  sendControlApiRateLimited,
} from '../http/controlApiRetry.js'
import { sendPasswordAuthorityError } from '../http/passwordAdmissionError.js'
import {
  type AuthedRequest,
  extractAuthToken,
  requireAuth,
  requireSelf,
  requireSessionAuth,
} from '../middleware/auth.js'
import { createRateLimiter } from '../middleware/rateLimit.js'
import {
  getMe,
  getMyAgents,
  getMyContexts,
  getMyTeamDirectory,
  hideMySession,
  hideMySessions,
  listMySessions,
  listTeams,
  switchTeam,
  updatePassword,
  updateProfile,
} from '../services/meService.js'
import { setProfileSessionCookie } from '../sessionCookie.js'
import { PASSWORD_CREDENTIAL_CHANGED_PUBLIC_RESPONSE } from './mePasswordErrors.js'

const teamDirectoryRateLimit = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 10,
  keyFn: req => {
    const userId = (req as AuthedRequest).auth?.userId
    return userId ? `team-directory:${userId}` : 'team-directory:unknown'
  },
})

const SESSION_LIST_QUERY_KEYS = ['agent', 'limit', 'cursor'] as const

// control-api limits the catalog twice: its edge limiter answers 429 with a
// text body (relayed as is it would become a 502 non-JSON error) and the
// per-user hide limiter with a JSON body of its own. The desktop backs off
// only on a 429 with Retry-After, so both reach it in the edge's one shape.
const SESSION_CATALOG_WINDOW_SECONDS = 60

/**
 * The catalog query relayed to control-api, which validates it. A repeated
 * parameter is relayed with every value so control-api rejects it; a bracketed
 * one has no wire form and is rejected here. Other parameters are not relayed.
 * A present but empty value is relayed as a one-element list: the client drops
 * empty strings, and control-api must see it to answer its 400.
 */
function sessionListQuery(req: Request): ControlApiQuery | { invalid: string } {
  const query: ControlApiQuery = {}
  for (const key of SESSION_LIST_QUERY_KEYS) {
    const value = req.query[key]
    if (value === undefined) continue
    if (typeof value === 'string') query[key] = value === '' ? [value] : value
    else if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
      query[key] = value as string[]
    } else return { invalid: key }
  }
  return query
}

function relaySessionCatalogRateLimit(error: unknown, res: Response): boolean {
  if (!(error instanceof ControlApiError)) return false
  if (error.status !== 429 && !isControlApiRateLimited(error)) return false
  // The quota control-api reported reaches the client as the global relay
  // would send it; sendControlApiRateLimited then reports nothing left.
  relayControlApiQuotaHeaders(error, res)
  sendControlApiRateLimited(error, res, SESSION_CATALOG_WINDOW_SECONDS)
  return true
}

export function createMeRouter(): Router {
  const router = Router()

  router.get('/me/teams', requireAuth, async (req: AuthedRequest, res, next) => {
    try {
      const auth = req.auth!
      const sessionToken = extractAuthToken(req)
      res.status(200).json(await listTeams(auth.userId, auth.teamId, sessionToken))
    } catch (error) {
      next(error)
    }
  })

  router.get(
    '/me/teams/directory',
    requireAuth,
    teamDirectoryRateLimit,
    async (req: AuthedRequest, res, next) => {
      try {
        const auth = req.auth!
        const sessionToken = extractAuthToken(req)
        res.status(200).json(await getMyTeamDirectory(auth.userId, sessionToken))
      } catch (error) {
        next(error)
      }
    }
  )

  router.post('/me/switch-team', requireAuth, async (req: AuthedRequest, res, next) => {
    try {
      const auth = req.auth!
      const sessionToken = extractAuthToken(req)
      const nextTeamId = String(req.body?.teamId || '').trim()
      if (!nextTeamId) {
        res.status(400).json({ error: 'teamId is required' })
        return
      }

      const result = await switchTeam(auth.userId, auth.email, nextTeamId, sessionToken)
      if (!result) {
        res.status(403).json({ error: 'You are not a member of this team' })
        return
      }
      const browserRequest = Boolean(req.header('origin') || req.header('sec-fetch-site'))
      if (browserRequest) setProfileSessionCookie(req, res, result.token)
      res.status(200).json(browserRequest ? { team: result.team } : result)
    } catch (error) {
      next(error)
    }
  })

  // The session probe: an ended session leaves this route as a 401 with the
  // `invalid_session` envelope, from this edge's token check or forwarded from
  // control-api. Clients decide by the status, not by the envelope.
  router.get('/me', requireSessionAuth, async (req: AuthedRequest, res, next) => {
    try {
      const auth = req.auth!
      const sessionToken = extractAuthToken(req)
      const me = await getMe(auth.userId, auth.teamId, sessionToken)
      if (!me) {
        res.status(404).json({ error: 'User not found' })
        return
      }
      res.status(200).json(me)
    } catch (error) {
      next(error)
    }
  })

  router.get('/me/contexts', requireAuth, async (req: AuthedRequest, res, next) => {
    try {
      const auth = req.auth!
      const sessionToken = extractAuthToken(req)
      res.status(200).json(await getMyContexts(auth.userId, sessionToken))
    } catch (error) {
      next(error)
    }
  })

  router.get('/me/agents', requireAuth, async (req: AuthedRequest, res, next) => {
    try {
      const auth = req.auth!
      const sessionToken = extractAuthToken(req)
      res.status(200).json(await getMyAgents(auth.userId, sessionToken))
    } catch (error) {
      next(error)
    }
  })

  router.get('/me/sessions', requireAuth, async (req: AuthedRequest, res, next) => {
    try {
      const query = sessionListQuery(req)
      if ('invalid' in query) {
        res.status(400).json({ error: 'invalid_query', field: query.invalid })
        return
      }
      const auth = req.auth!
      res.status(200).json(await listMySessions(auth.userId, query, extractAuthToken(req)))
    } catch (error) {
      if (relaySessionCatalogRateLimit(error, res)) return
      next(error)
    }
  })

  router.post('/me/sessions/hidden', requireAuth, async (req: AuthedRequest, res, next) => {
    try {
      const auth = req.auth!
      res
        .status(200)
        .json(await hideMySessions(auth.userId, req.body?.items, extractAuthToken(req)))
    } catch (error) {
      if (relaySessionCatalogRateLimit(error, res)) return
      next(error)
    }
  })

  router.delete(
    '/me/sessions/:agent/:chatId',
    requireAuth,
    async (req: AuthedRequest, res, next) => {
      try {
        const auth = req.auth!
        await hideMySession(auth.userId, req.params.agent, req.params.chatId, extractAuthToken(req))
        res.status(204).end()
      } catch (error) {
        if (relaySessionCatalogRateLimit(error, res)) return
        next(error)
      }
    }
  )

  router.put(
    '/me/profile',
    requireAuth,
    requireSelf('userId'),
    async (req: AuthedRequest, res, next) => {
      try {
        const auth = req.auth!
        const displayName = String(req.body?.displayName || '').trim()
        const sessionToken = extractAuthToken(req)
        res
          .status(200)
          .json(await updateProfile(auth.userId, displayName, req.body?.channels, sessionToken))
      } catch (error) {
        next(error)
      }
    }
  )

  router.put('/me/password', requireAuth, async (req: AuthedRequest, res, next) => {
    try {
      const auth = req.auth!
      const sessionToken = extractAuthToken(req)
      const currentPassword = String(req.body?.currentPassword || '')
      const newPassword = String(req.body?.newPassword || '')
      if (!currentPassword || !newPassword) {
        res.status(400).json({ error: 'Current password and new password are required' })
        return
      }
      res
        .status(200)
        .json(await updatePassword(auth.userId, currentPassword, newPassword, sessionToken))
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      if (message.includes('(401)')) {
        res.status(401).json({ error: 'Invalid current password' })
        return
      }
      if (message.includes('(409)')) {
        const upstreamError = error instanceof ControlApiError ? error.code : null
        if (upstreamError === 'credential_changed') {
          res
            .status(PASSWORD_CREDENTIAL_CHANGED_PUBLIC_RESPONSE.status)
            .json(PASSWORD_CREDENTIAL_CHANGED_PUBLIC_RESPONSE.body)
          return
        }
        res.status(409).json({ error: 'Password is not set' })
        return
      }
      if (message.includes('(400)')) {
        res.status(400).json({ error: 'Password must be between 8 and 256 characters' })
        return
      }
      if (sendPasswordAuthorityError(error, res)) return
      next(error)
    }
  })

  return router
}
