import { type NextFunction, type RequestHandler, type Response, Router } from 'express'
import {
  ControlApiError,
  ControlApiNonJsonResponseError,
  ControlApiTransportError,
  controlApiRequest,
} from '../controlApiClient.js'
import { relayControlApiEdgeRateLimit } from '../http/controlApiRetry.js'
import { type AuthedRequest, extractAuthToken, requireAuth } from '../middleware/auth.js'
import { TEAM_ROLES, type TeamRole } from '../types.js'

// Lowercase only: PostgreSQL reads any case as the same id, and the checks on the
// caller's own membership compare text.
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function requireCanonicalId(param: string, code: string): RequestHandler {
  return (req, res, next) => {
    if (CANONICAL_UUID.test(req.params[param])) {
      next()
      return
    }
    res.status(400).json({ error: code })
  }
}

const requireTeamId = requireCanonicalId('teamId', 'invalid_team_id')
const requireTargetId = requireCanonicalId('userId', 'invalid_target')

/** Whether the public error handler should relay the answer as control-api gave it. */
function isRelayable(error: ControlApiError): boolean {
  if (error instanceof ControlApiNonJsonResponseError) return false
  return error.status < 500 || error.status === 502 || error.status === 503
}

function answerFailure(error: unknown, res: Response, next: NextFunction): void {
  if (relayControlApiEdgeRateLimit(error, res)) return
  const fromUpstream = error instanceof ControlApiError || error instanceof ControlApiTransportError
  if (!fromUpstream || (error instanceof ControlApiError && isRelayable(error))) {
    next(error)
    return
  }
  res.status(502).json({ error: 'upstream_unavailable' })
}

function handle(work: (req: AuthedRequest, res: Response) => Promise<void>): RequestHandler {
  return async (req, res, next) => {
    try {
      await work(req as AuthedRequest, res)
    } catch (error) {
      answerFailure(error, res, next)
    }
  }
}

function isTeamRole(value: string): value is TeamRole {
  return (TEAM_ROLES as string[]).includes(value)
}

/**
 * Administration of the team named in the path. control-api decides on the caller's
 * live membership and role; the team and the role of the session token are not read.
 */
export function createTeamsRouter(): Router {
  const router = Router()

  router.get(
    '/teams/:teamId',
    requireAuth,
    requireTeamId,
    handle(async (req, res) => {
      const team = await controlApiRequest<{ id: string; name: string; role: TeamRole }>(
        'GET',
        `/external/teams/${req.params.teamId}/users/${encodeURIComponent(req.auth!.userId)}/current`,
        { userSessionToken: extractAuthToken(req) }
      )
      res.status(200).json({ team })
    })
  )

  router.put(
    '/teams/:teamId/name',
    requireAuth,
    requireTeamId,
    handle(async (req, res) => {
      const name = String(req.body?.name || '').trim()
      if (!name) {
        res.status(400).json({ error: 'Team name is required' })
        return
      }
      const team = await controlApiRequest<{ id: string; name: string }>(
        'PUT',
        `/external/teams/${req.params.teamId}/name`,
        { body: { name }, userSessionToken: extractAuthToken(req) }
      )
      res.status(200).json({ team: { id: team.id, name: team.name } })
    })
  )

  router.patch(
    '/teams/:teamId/members/:userId/role',
    requireAuth,
    requireTeamId,
    requireTargetId,
    handle(async (req, res) => {
      const { teamId, userId } = req.params
      const role = String(req.body?.role || '').trim()
      if (!isTeamRole(role)) {
        res.status(400).json({ error: 'Target user and valid role are required' })
        return
      }
      if (userId === req.auth!.userId) {
        res
          .status(400)
          .json({ error: 'Use dedicated self-role flow; self role change disabled here' })
        return
      }
      const membership = await controlApiRequest(
        'PATCH',
        `/external/teams/${teamId}/members/${userId}/role`,
        { body: { role }, userSessionToken: extractAuthToken(req) }
      )
      res.status(200).json(membership)
    })
  )

  router.post(
    '/teams/:teamId/members/invite',
    requireAuth,
    requireTeamId,
    handle(async (req, res) => {
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase()
      const role = String(req.body?.role || 'member')
      if (!email || !isTeamRole(role)) {
        res.status(400).json({ error: 'email and valid role are required' })
        return
      }
      const invited = await controlApiRequest(
        'POST',
        `/external/teams/${req.params.teamId}/invitations`,
        { body: { email, role }, userSessionToken: extractAuthToken(req) }
      )
      res.status(201).json(invited)
    })
  )

  router.delete(
    '/teams/:teamId/members/:userId',
    requireAuth,
    requireTeamId,
    requireTargetId,
    handle(async (req, res) => {
      const { teamId, userId } = req.params
      if (userId === req.auth!.userId) {
        res.status(400).json({ error: 'Cannot delete yourself from this endpoint' })
        return
      }
      const deleted = await controlApiRequest(
        'DELETE',
        `/external/teams/${teamId}/members/${userId}`,
        { userSessionToken: extractAuthToken(req) }
      )
      res.status(200).json(deleted)
    })
  )

  router.get(
    '/teams/:teamId/directory/search',
    requireAuth,
    requireTeamId,
    handle(async (req, res) => {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
      if (!q) {
        res.status(400).json({ error: 'invalid_query' })
        return
      }
      const found = await controlApiRequest('GET', '/external/directory/search', {
        query: { teamId: req.params.teamId, q },
        userSessionToken: extractAuthToken(req),
      })
      res.status(200).json(found)
    })
  )

  return router
}
